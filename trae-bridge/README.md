# ZenTao Bridge（Trae CN 扩展）

这是给 `@zhoutao0519/dsh-zentao-panel` 用的**本地 Trae 桥接扩展**。

## 为什么需要它

Trae CN 的官方 `trae-cn chat` CLI 调用 VS Code 内置的
`workbench.action.chat.open`，但该命令在 Trae CN 的窗口里没有注册：
renderer 日志里是 `command 'workbench.action.chat.open' not found`。
表现就是：Trae 窗口被打开，但没有新对话、也没有禅道内容。

Trae 自己的 AI 面板命令是 `workbench.action.chat.icube.open`。
这个扩展运行在 Trae 的扩展宿主里，监听 `127.0.0.1` 上的一个小 HTTP
端口，收到 DSH 插件 POST 的任务后调用 Trae 的命令把任务发进 AI 面板。

## Trae 3.4.28（VS Code 1.107.1）之后的会话创建变化

2026-11-30 的 Trae 3.4.28 起，AI 会话变成**懒创建**：

- `workbench.action.chat.icube.open` 带 `{ newChat: true, query }` 时，
  内部先 `createNewSession` 再立即发送；此时 `getCurrentSessionId` 还是空的，
  第一次 `sendMessage` 会被会话初始化取消：
  `sendMessage error ... error: Message dispatch was cancelled`；
- 但这次「被取消的发送」会把会话真正建出来（随后 `getCurrentSessionId`
  出现新 id）。原实现只发一次，所以表现就是 Trae 面板停在新会话首页、
  禅道任务根本没出现。

本扩展（2026-12-07 起）改成显式分步：

1. `workbench.action.chat.icube.open`（不带 query）打开/聚焦 AI 面板；
2. `workbench.action.icube.aiChatSidebar.createNewSession` 建新会话，
   轮询 `icube.chat.getCurrentSessionId`——**id 变成空也算成功**（会话已暂存）；
3. 用不带 `newChat` 的 `icube.open` 发送；计划模式带
   `slashCommand: { command: 'plan', source: 'builtin' }`；
4. 第一次若报 `Message dispatch was cancelled`，等新会话 id 出现后
   **重试发送**（重试前用 `icube.chat.getSessionRunningStatus` 确认不是
   Running，避免重复投递）；
5. 旧版 Trae（没有上面两个会话命令）自动回退到原来的
   `{ newChat: true }` 一次性路径。

实测（2026-12-07，Trae 3.4.28）：普通下发约 1.7s、计划模式约 1.5s 成功，
消息落在各自的新会话里。

## 计划模式与自定义 agent（2026-12-07）

Trae 3.4.28 的**原生计划模式**只对内置 `Agent`（solo_agent）、`SOLO Coder`（solo_coder）、
`UI Builder`（ui_builder）生效；自定义 agent（如「AngularJS大师」，type=custom）被请求构建器里的
agent-type 门禁排除（`is_in_plan_mode` 不会置位），`/plan` 斜杠命令只会显示一个 Plan 标签，
agent 照样直接写代码。

因此本扩展在 `planMode` 下发时会于任务背景末尾追加「计划模式要求」：
先输出完整实施计划、等确认后再改代码、本轮只做只读分析。这样：

- 自定义 agent：会先出文字计划（实测不创建/修改业务文件）；
- 内置 `Agent`：原生计划模式照常生成计划文档 + 「是的，执行此方案 / 修改方案 / 暂不执行」批准按钮。

想要原生计划文档/批准按钮的体验，把 Trae 的 agent 切到内置「Agent」即可；桥接侧不做 agent 切换，
避免覆盖你选的自定义 agent。

## 安装

把 `trae-bridge/` 目录复制到 Trae CN 的用户扩展目录：

```text
C:\Users\<你>\.trae-cn\extensions\local.zentao-bridge-0.0.1\
  package.json
  extension.js
```

然后在 Trae 中执行 **Developer: Reload Window**（或重启 Trae），让扩展宿主
加载它。**每次更新 extension.js 后都必须重载窗口/重启 Trae**，扩展宿主不会热更。

加载成功后每个打开的 Trae 窗口会写一个注册文件：

```text
~/.trae-cn/zentao-bridge/registry/<workspace-hash>-<pid>.json
```

同一工作区可以同时开多个窗口，每个窗口一个文件、互不覆盖；窗口关闭时只删
自己的文件，启动时还会清理同工作区里 pid 已退出的旧文件。DSH 插件读取这些
文件，带 Bearer token POST 到对应端口。

> 旧版扩展写的是 `<workspace-hash>.json`（没有 pid 后缀）。升级后第一次启动
> 会留下旧的单文件，不影响使用，可以手动删掉。

## 接口

- `GET /ping` → `{ ok, workspace, pid }`（无需鉴权）
- `GET /diag`（需要 `Authorization: Bearer <token>`）
  → 命令可用性、当前会话 id、会话状态；排查「Trae 更新后又发不进去」时先看它
- `POST /dispatch`（需要 Bearer token）
  ```json
  {
    "workspace": "D:\\project\\dsh-zentao-panel",
    "query": "请处理……",
    "images": ["D:\\...\\1.png"],
    "planMode": false
  }
  ```
  `planMode: true` 会通过 Trae 自己的 `/plan` 斜杠命令（`slashCommand`）发送，
  Trae 会先探索并给出方案，等用户批准后再动手；不会把 `/plan` 当普通文本塞进输入框。
  `images` 会被复制到工作区 `.trae/zentao/bridge-<时间>/images/`，并把
  相对路径追加到 query 末尾，方便 Trae 里的 agent 直接读取。
- `POST /exec`（需要 Bearer token，且**只有** Trae 以
  `ZENTAO_BRIDGE_DEV=1` 启动时才存在）——调试用命令执行器：
  `{ "command": "icube.chat.getCurrentSessionId", "args": [] }`。

## 安全

- 只绑定 `127.0.0.1`。
- 每次激活生成随机 token，写入 0600 的注册文件。
- 正常使用只执行固定命令，不接受任意命令；`/exec` 仅调试模式下注册。
- 不读取、不保存任何 Trae token 或禅道凭据。

## 日志

`~/.trae-cn/zentao-bridge/bridge.log`（同时输出到 Trae 的「ZenTao Bridge」
Output Channel）。关键行：

- `dispatch start ... staged=true` 开始下发；
- `create session start before=...` / `new session staged ... now=(lazy)` 新会话已暂存；
- `send failed attempt=1: Message dispatch was cancelled` 首次预期失败；
- `after failed send current=... status=WaitingInput` 会话已就绪；
- `send ok attempt=2 outcome=done` / `dispatch ok ... result=done attempts=2` 成功。
