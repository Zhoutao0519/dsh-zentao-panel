// local.zentao-bridge — installed into Trae CN's user extensions.
//
// Why: Trae CN's official `trae-cn chat` CLI calls the VS Code built-in
// `workbench.action.chat.open`, which this Trae build does not register
// (`command not found`). Trae's own AI panel exposes the command
// `workbench.action.chat.icube.open` with `{ query, newChat: true }`, which
// creates a new AI chat and sends the prompt. This extension runs inside the
// Trae window and exposes a tiny loopback HTTP bridge so the DSH plugin can
// invoke that command with the ZenTao task text.
//
// Trae 1.107.1 (build 2026-11-30) changed the side-chat session lifecycle:
// `workbench.action.chat.icube.open` with `{newChat:true,query}` creates the
// session and immediately dispatches into it while the chat view is still
// initializing that session. The initialization resets the session scope and
// the in-flight submission is aborted with "Message dispatch was cancelled",
// so the task silently never reaches the agent. We therefore stage the
// dispatch ourselves:
//   1. open/focus the AI chat view (`icube.open` with no query);
//   2. create the session explicitly (createNewSession) and wait until it is
//      the current session;
//   3. let the view finish initializing it (settle delay);
//   4. send the prompt with `icube.open` WITHOUT `newChat`;
//   5. if the submission is still cancelled, check the session status and
//      retry the send (never retry once the agent is already running).
// Older Trae builds without the session commands keep the legacy one-shot
// `{newChat:true}` behavior.
//
// Plan mode: Trae 3.4.28 only enables its native plan mode for the built-in
// `Agent` (solo_agent), `SOLO Coder` (solo_coder) and `UI Builder` (ui_builder)
// agents — custom agents (e.g. "AngularJS大师") are excluded by an agent-type
// gate in the chat request builder, so a `/plan` slash command alone still
// makes the agent write code. We therefore append an explicit
// "plan first, do not modify files" instruction to every plan-mode prompt as a
// fallback. It is harmless for the built-in agents (native plan mode still
// applies) and makes custom agents produce a plan instead of code.
//
// Security: binds 127.0.0.1 only, bearer token generated per window, fixed
// commands, no arbitrary command execution.

const vscode = require('vscode');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const CHAT_COMMAND = 'workbench.action.chat.icube.open';
const NEW_SESSION_COMMAND = 'workbench.action.icube.aiChatSidebar.createNewSession';
const CURRENT_SESSION_COMMAND = 'icube.chat.getCurrentSessionId';
const SESSION_STATUS_COMMAND = 'icube.chat.getSessionRunningStatus';
const REGISTRY_DIR = path.join(os.homedir(), '.trae-cn', 'zentao-bridge', 'registry');
const LOG_FILE = path.join(os.homedir(), '.trae-cn', 'zentao-bridge', 'bridge.log');
const MAX_BODY = 8 * 1024 * 1024;
// Debug-only command runner (`POST /exec`), enabled when Trae is launched with
// ZENTAO_BRIDGE_DEV=1. Never enabled in normal use.
const DEV_EXEC = process.env.ZENTAO_BRIDGE_DEV === '1';

// Appended to plan-mode prompts. See the plan-mode note at the top of the file:
// native plan mode is unavailable for custom Trae agents, so the prompt itself
// must enforce "plan first, no writes".
const PLAN_MODE_INSTRUCTION = [
  '## 计划模式要求（必须遵守，优先于上面的执行要求）',
  '1. 先只输出完整实施计划：目标、步骤、涉及文件、风险、验证方式。',
  '2. 在我明确回复「确认 / 开始」之前，不要创建、修改、删除任何文件，也不要执行会改变工作区的命令。',
  '3. 本轮只做只读分析（读文件、搜索）；等我确认后再执行。',
].join('\n');

// Session staging budget. Keep the whole request comfortably below the DSH
// host's 15s bridge timeout (typical run is ~2s).
const SESSION_CREATE_ATTEMPTS = 2;
const SESSION_CREATE_TIMEOUT_MS = 1600;
const SESSION_POLL_MS = 120;
const SESSION_SETTLE_MS = 300;
const SESSION_READY_TIMEOUT_MS = 2500;
const SEND_ATTEMPTS = 3;
const SEND_RETRY_DELAY_MS = 400;
const SEND_TIMEOUT_MS = 3500;
const SEND_TIMEOUT_PLAN_MS = 2500;

let server = null;
let registryFile = '';
let token = '';
let output = null;
let disposed = false;

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, line + '\n', { mode: 0o600 });
  } catch { /* ignore */ }
  try { output?.appendLine(line); } catch { /* ignore */ }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errText(err) {
  return String(err && err.message ? err.message : err);
}

function workspacePath() {
  const folders = vscode.workspace.workspaceFolders || [];
  return folders[0]?.uri?.fsPath || '';
}

function normPath(p) {
  return String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function workspaceHash(workspace) {
  return crypto.createHash('sha1').update(normPath(workspace)).digest('hex').slice(0, 10);
}

function makeToken() {
  return crypto.randomBytes(32).toString('hex');
}

function isProcessAlive(pid) {
  if (!pid || pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

/**
 * Drop registry files left behind by windows of the same workspace whose
 * extension host is gone. Files use `<workspace-hash>-<pid>.json`, so two
 * windows on the same workspace no longer overwrite each other's registration
 * (a closed window used to delete the shared file and orphan the other one).
 * Legacy `<hash>.json` files are left alone so older bridge builds keep working.
 */
function pruneRegistries(hash) {
  try {
    for (const name of fs.readdirSync(REGISTRY_DIR)) {
      if (!name.startsWith(hash + '-') || !name.endsWith('.json')) continue;
      const file = path.join(REGISTRY_DIR, name);
      if (file === registryFile) continue;
      let pid = 0;
      try {
        pid = Number(JSON.parse(fs.readFileSync(file, 'utf8'))?.pid) || 0;
      } catch {
        pid = 0;
      }
      if (isProcessAlive(pid)) continue;
      try { fs.unlinkSync(file); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function writeRegistry(port) {
  const workspace = workspacePath();
  const hash = workspace ? workspaceHash(workspace) : 'no-workspace';
  registryFile = path.join(REGISTRY_DIR, `${hash}-${process.pid}.json`);
  const payload = {
    version: 1,
    workspace,
    port,
    token,
    pid: process.pid,
    updatedAt: Date.now(),
  };
  fs.mkdirSync(REGISTRY_DIR, { recursive: true });
  fs.writeFileSync(registryFile, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
  pruneRegistries(hash);
  log(`registry ${registryFile} port=${port}`);
}

function removeRegistry() {
  try { if (registryFile) fs.unlinkSync(registryFile); } catch { /* ignore */ }
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, authorization, x-zentao-token',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function authOk(req) {
  const auth = String(req.headers.authorization || '');
  const header = String(req.headers['x-zentao-token'] || '');
  const got = auth.startsWith('Bearer ') ? auth.slice(7) : header;
  if (!got || got.length !== token.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(token));
  } catch {
    return false;
  }
}

function copyImages(workspace, images) {
  const list = Array.isArray(images) ? images.slice(0, 20) : [];
  if (!list.length || !workspace) return [];
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(workspace, '.trae', 'zentao', 'bridge-' + stamp, 'images');
  fs.mkdirSync(dir, { recursive: true });
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const src = String(list[i] || '');
    if (!src || !fs.existsSync(src)) continue;
    const base = path.basename(src).replace(/[^\w.\-\u4e00-\u9fa5]+/g, '_') || `image-${i + 1}.png`;
    const dst = path.join(dir, `${i + 1}-${base}`);
    try {
      fs.copyFileSync(src, dst);
      out.push(path.relative(workspace, dst).replace(/\//g, '\\'));
    } catch (err) {
      log(`image copy failed ${src}: ${err.message}`);
    }
  }
  return out;
}

function buildQuery(body) {
  let query = String(body.query || '').trim();
  const workspace = workspacePath();
  const relImages = copyImages(workspace, body.images);
  if (relImages.length) {
    query += '\n\n## 截图（工作区内，可直接读取）\n\n' + relImages.map((p) => '- ' + p).join('\n');
  }
  return query;
}

function withPlanInstruction(query) {
  return String(query).replace(/\s+$/, '') + '\n\n' + PLAN_MODE_INSTRUCTION + '\n';
}

// ───────────────────────── Trae chat staging ─────────────────────────

async function commandSet() {
  try {
    const names = await vscode.commands.getCommands(true);
    return new Set(Array.isArray(names) ? names : []);
  } catch {
    return new Set();
  }
}

async function currentSessionId() {
  try {
    const value = await vscode.commands.executeCommand(CURRENT_SESSION_COMMAND);
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

async function sessionStatus(sessionId) {
  if (!sessionId) return '';
  try {
    const value = await vscode.commands.executeCommand(SESSION_STATUS_COMMAND, { sessionId });
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

/** Open (or focus) the Trae AI chat view without sending anything. */
async function openChatPanel() {
  await vscode.commands.executeCommand(CHAT_COMMAND, { keepOpen: true });
  // The command returns before the view has focus/active state; the
  // new-session action only runs in the active view.
  await sleep(250);
}

/**
 * Create a new chat session and wait until the current session changes.
 *
 * Trae 1.107.1 (3.4.28) creates the chat session lazily: right after
 * createNewSession the current session id becomes empty, and the first send
 * attempt is aborted while Trae materialises the session ("Message dispatch
 * was cancelled"). A retry then lands in the new session (verified on
 * 2026-12-07). So an empty id after the command is a success signal, not an
 * error; sendPrompt() handles the retry.
 *
 * The new-session command silently no-ops when the chat view is not active or
 * when the user has unconfirmed diffs. We must never send into the previous
 * conversation, so when there was a previous session we require the id to
 * change before sending.
 */
async function createNewSession() {
  const before = await currentSessionId();
  log(`create session start before=${before || '(none)'}`);
  for (let attempt = 1; attempt <= SESSION_CREATE_ATTEMPTS; attempt += 1) {
    await vscode.commands.executeCommand(NEW_SESSION_COMMAND);
    log(`create session command sent attempt=${attempt}`);
    const deadline = Date.now() + SESSION_CREATE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const id = await currentSessionId();
      if (id !== before) {
        log(`new session staged before=${before || '(none)'} now=${id || '(lazy)'} attempt=${attempt}`);
        await sleep(SESSION_SETTLE_MS);
        return { before, sessionId: id };
      }
      await sleep(SESSION_POLL_MS);
    }
    const now = await currentSessionId();
    log(`create session attempt=${attempt} did not switch (current=${now || '(none)'}; inactive view or pending diffs)`);
    // Already on the "new chat" home screen: there is no previous conversation
    // that a send could pollute, so let the send materialise a session lazily.
    if (!before) {
      await sleep(SESSION_SETTLE_MS);
      return { before, sessionId: now };
    }
    await sleep(250);
  }
  const err = new Error(
    'Trae 没有切换到新会话（AI 面板未激活，或 Trae 有未确认的 diff）；已取消发送，避免写进旧对话',
  );
  err.status = 409;
  throw err;
}

function isRetryableSendError(message) {
  return /cancelled|not waiting input|not ready|initializ|no longer available|no longer exists/i.test(message);
}

/** Wait until Trae reports a non-empty current session id. */
async function waitForCurrentSession(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let id = await currentSessionId();
  while (!id && Date.now() < deadline) {
    await sleep(150);
    id = await currentSessionId();
  }
  return id;
}

/**
 * Send the prompt into the staged new session.
 * Returns {outcome:'done'|'pending', attempts, warning?}.
 *
 * The first attempt against a lazily created session is expected to be
 * cancelled; the failed attempt is what makes the session current, so we wait
 * for the id and retry. We never retry once the agent reports a running
 * status (the first attempt was accepted and is already executing).
 */
async function sendPrompt(query, planMode) {
  const options = { query, keepOpen: true };
  if (planMode) options.slashCommand = { command: 'plan', source: 'builtin' };
  // Plan mode goes through Trae's blocking `sendToAgent` (waits for the whole
  // run), so we only wait for it to start; plain sends resolve quickly.
  const budget = planMode ? SEND_TIMEOUT_PLAN_MS : SEND_TIMEOUT_MS;
  let lastError = '';
  for (let attempt = 1; attempt <= SEND_ATTEMPTS; attempt += 1) {
    try {
      const commandPromise = vscode.commands.executeCommand(CHAT_COMMAND, options);
      commandPromise.catch((err) => log(`send late error attempt=${attempt}: ${errText(err)}`));
      const outcome = await Promise.race([
        commandPromise.then(() => 'done'),
        sleep(budget).then(() => 'pending'),
      ]);
      log(`send ok attempt=${attempt} outcome=${outcome}`);
      return { outcome, attempts: attempt };
    } catch (err) {
      lastError = errText(err);
      log(`send failed attempt=${attempt}: ${lastError}`);
      if (!isRetryableSendError(lastError)) throw err;
      if (attempt === SEND_ATTEMPTS) break;
      const sessionId = await waitForCurrentSession(SESSION_READY_TIMEOUT_MS);
      const status = sessionId ? await sessionStatus(sessionId) : '';
      log(`after failed send current=${sessionId || '(none)'} status=${status || '(unknown)'}`);
      if (status && status !== 'WaitingInput') {
        log('agent already running after failed attempt; treating as delivered');
        return { outcome: 'pending', attempts: attempt, warning: lastError };
      }
      await sleep(SEND_RETRY_DELAY_MS);
    }
  }
  const err = new Error(lastError || 'Trae 发送失败');
  err.status = 502;
  throw err;
}

/** Legacy one-shot path for older Trae builds (pre-1.107.1). */
async function sendLegacy(query, planMode) {
  const options = { query, newChat: true, keepOpen: true };
  if (planMode) options.slashCommand = { command: 'plan', source: 'builtin' };
  const commandPromise = vscode.commands.executeCommand(CHAT_COMMAND, options);
  commandPromise.catch((err) => log(`legacy late error: ${errText(err)}`));
  const outcome = await Promise.race([
    commandPromise.then(() => 'done'),
    sleep(2000).then(() => 'pending'),
  ]);
  return { outcome, attempts: 1 };
}

async function dispatch(body) {
  if (!body || typeof body.query !== 'string' || !body.query.trim()) {
    const err = new Error('query is required');
    err.status = 400;
    throw err;
  }
  const current = workspacePath();
  if (body.workspace && current && normPath(body.workspace) !== normPath(current)) {
    const err = new Error(`workspace mismatch: current=${current} requested=${body.workspace}`);
    err.status = 409;
    err.currentWorkspace = current;
    throw err;
  }
  // Ensure the custom chat command is available in this Trae window.
  const commands = await commandSet();
  if (!commands.has(CHAT_COMMAND)) {
    const err = new Error(`command not found: ${CHAT_COMMAND}`);
    err.status = 501;
    throw err;
  }
  // The command sends `query` directly when no editor selection exists.
  // Clear a selection so it does not fall back to "add to chat".
  const editor = vscode.window.activeTextEditor;
  if (editor) {
    try { editor.selection = new vscode.Selection(editor.selection.active, editor.selection.active); } catch { /* ignore */ }
  }
  const rawQuery = buildQuery(body);
  // Plan mode: send Trae's real slash command (`/ Plan`) as a slash-command
  // message, not as text in the prompt. A text-prefixed `/plan` gets split by
  // the chat UI into the input box and never reaches the agent as a command.
  // The host may also prefix the query (older hosts do); strip it here.
  const planMode = body.planMode === true || /^\/plan(?:\s|$)/i.test(rawQuery);
  let query = planMode ? rawQuery.replace(/^\/plan(?:\s+|$)/i, '') : rawQuery;
  if (planMode) {
    query = withPlanInstruction(query);
    log('plan mode: appended plan-first instruction fallback (custom agents cannot use native plan mode)');
  }

  const staged = commands.has(NEW_SESSION_COMMAND) && commands.has(CURRENT_SESSION_COMMAND);
  log(`dispatch start workspace=${current} queryChars=${query.length} planMode=${planMode} staged=${staged}`);

  let sent = { outcome: 'done', attempts: 1 };
  if (staged) {
    await openChatPanel();
    await createNewSession();
    sent = await sendPrompt(query, planMode);
  } else {
    sent = await sendLegacy(query, planMode);
  }

  log(`dispatch ok workspace=${current} queryChars=${query.length} planMode=${planMode} staged=${staged} result=${sent.outcome} attempts=${sent.attempts}`);
  const result = {
    ok: true,
    workspace: current,
    planMode,
    pending: sent.outcome === 'pending',
    at: Date.now(),
  };
  if (sent.warning) {
    result.delivered = 'unknown';
    result.warning = sent.warning;
  }
  return result;
}

function createServer(port) {
  return new Promise((resolve, reject) => {
    const s = http.createServer(async (req, res) => {
      try {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'access-control-allow-origin': '*',
            'access-control-allow-headers': 'content-type, authorization, x-zentao-token',
            'access-control-allow-methods': 'GET, POST, OPTIONS',
          });
          res.end();
          return;
        }
        if (req.method === 'GET' && req.url === '/ping') {
          json(res, 200, { ok: true, workspace: workspacePath(), pid: process.pid });
          return;
        }
        if (req.method === 'GET' && req.url === '/diag' && authOk(req)) {
          const commands = await commandSet();
          const sessionId = commands.has(CURRENT_SESSION_COMMAND) ? await currentSessionId() : '';
          json(res, 200, {
            ok: true,
            workspace: workspacePath(),
            commands: {
              chat: commands.has(CHAT_COMMAND),
              newSession: commands.has(NEW_SESSION_COMMAND),
              currentSession: commands.has(CURRENT_SESSION_COMMAND),
              sessionStatus: commands.has(SESSION_STATUS_COMMAND),
            },
            sessionId,
            status: sessionId ? await sessionStatus(sessionId) : '',
            dev: DEV_EXEC,
          });
          return;
        }
        if (req.method === 'POST' && req.url === '/exec') {
          if (!DEV_EXEC) {
            json(res, 404, { ok: false, error: 'not found' });
            return;
          }
          if (!authOk(req)) {
            json(res, 401, { ok: false, error: 'unauthorized' });
            return;
          }
          let body;
          try { body = JSON.parse(await readBody(req)); } catch {
            json(res, 400, { ok: false, error: 'invalid json' });
            return;
          }
          const commandId = String(body?.command || '');
          if (!commandId) {
            json(res, 400, { ok: false, error: 'command is required' });
            return;
          }
          const args = Array.isArray(body?.args) ? body.args : (body?.args === undefined ? [] : [body.args]);
          try {
            const value = await vscode.commands.executeCommand(commandId, ...args);
            json(res, 200, { ok: true, command: commandId, value: value === undefined ? null : value });
          } catch (err) {
            json(res, 500, { ok: false, command: commandId, error: errText(err) });
          }
          return;
        }
        if (req.method === 'POST' && req.url === '/dispatch') {
          if (!authOk(req)) {
            json(res, 401, { ok: false, error: 'unauthorized' });
            return;
          }
          let body;
          try { body = JSON.parse(await readBody(req)); } catch {
            json(res, 400, { ok: false, error: 'invalid json' });
            return;
          }
          try {
            const result = await dispatch(body);
            json(res, 200, result);
          } catch (err) {
            json(res, err.status || 500, {
              ok: false,
              error: errText(err),
              currentWorkspace: err.currentWorkspace,
            });
          }
          return;
        }
        json(res, 404, { ok: false, error: 'not found' });
      } catch (err) {
        log(`request failed: ${err && err.stack ? err.stack : err}`);
        try { json(res, 500, { ok: false, error: String((err && err.message) || err) }); } catch { /* ignore */ }
      }
    });
    s.on('error', reject);
    s.listen(port, '127.0.0.1', () => resolve(s));
  });
}

async function start() {
  const base = 38200;
  const workspace = workspacePath();
  const hash = workspace ? workspaceHash(workspace) : 'no-workspace';
  const seed = parseInt(hash.slice(0, 4), 16) || 1;
  token = makeToken();
  for (let i = 0; i < 30; i++) {
    const port = base + ((seed + i) % 600);
    try {
      server = await createServer(port);
      writeRegistry(port);
      log(`bridge listening 127.0.0.1:${port} workspace=${workspace}`);
      return;
    } catch (err) {
      if (err && err.code !== 'EADDRINUSE') log(`listen ${port} failed: ${err.message}`);
    }
  }
  log('bridge failed: no free port');
}

function stop() {
  if (disposed) return;
  disposed = true;
  removeRegistry();
  try { server?.close(); } catch { /* ignore */ }
  server = null;
  log('bridge stopped');
}

function activate(context) {
  output = vscode.window.createOutputChannel('ZenTao Bridge');
  log('activating');
  context.subscriptions.push(output);
  context.subscriptions.push(vscode.commands.registerCommand('zentaoBridge.ping', () => {
    return { ok: true, workspace: workspacePath(), pid: process.pid };
  }));
  context.subscriptions.push({ dispose: stop });
  start().catch((err) => log(`start failed: ${err && err.stack ? err.stack : err}`));
  log('activated');
}

function deactivate() {
  stop();
}

module.exports = { activate, deactivate };
