# agent-core 现状盘点与 LangGraph 迁移可行性（2026-12-30 只读盘点）

> 触发：2026-12-30 19:45 你的问题——「现在的 agent 能力开发到什么程度，是否足以支撑改用 LangGraph 做编排」。
> 口径：**只读盘点，本轮没有改任何代码、没有启动新的开发任务、没有跑新的验收**；运行环境保持原状（Electron 客户端与主 guest 仍在运行）。
> 数据来源：`Get-Content | Measure-Object -Line` 的行数统计、源码逐行阅读（`agent-core/*.js`、`mcp/server.js`、`app/src/main/index.ts`）、历史实测记录（《完工文档》《决策记录》§16–§33、《全模块验收记录》）。
> **凡标「估算」的数字都是工程判断，未经实测**。

---

## 一、agent-core 的实测家底

### 1.1 文件清单与行数（不含 `package-lock.json` 的 1257 行）

| 文件 | 行数 | 职责 |
| --- | --- | --- |
| `agentworld/agent-core/index.js` | **267** | `runAgent()`：连 MCP → 拿工具 → 工具调用循环（含去重、审批两段式、审计、传输通知旁路） |
| `agentworld/agent-core/host.js` | **69** | 宿主进程：JSON Lines 走 stdin/stdout，把 `run` 转成 `runAgent` 调用，把审批请求/决定双向转发 |
| `agentworld/agent-core/cli.js` | **22** | 命令行入口（`node cli.js "指令"`），把事件打到终端 |
| `agentworld/agent-core/audit.js` | **21** | JSONL 审计（`agentworld/logs/audit.log`）+ 文本截断 `clip()` |
| `agentworld/agent-core/package.json` | 14 | 唯一运行依赖 `@modelcontextprotocol/sdk@1.32.3`；`"type": "module"` |
| **合计（代码 + 包描述）** | **393 行** | 其中真正的「Agent 逻辑」集中在 `index.js` 的 267 行 |

旁证规模：工具执行体 `agentworld/mcp/server.js` **1380 行**（21 个工具 + 校验/审批/日志），自测 `agentworld/mcp/selftest.js` 290 行；宿主 Node **v26.13.0**（`AW_NODE` 可覆盖，见 `main/index.ts` L23）。

### 1.2 对外接口

**上游（Electron 主进程 ↔ 内核宿主，`host.js`）**

| 方向 | 消息 |
| --- | --- |
| 入（stdin） | `{"id":"r1","type":"run","message":"…","model":"…"}`<br>`{"type":"approval_response","requestId":"…","approved":true,"reason":"…"}` |
| 出（stdout） | `{"id":"r1","type":"event","event":{…}}`<br>`{"id":"r1","type":"approval_request","requestId":"…","tool":"…","args":{…},"reason":"…"}`<br>`{"id":"r1","type":"done","result":{"answer":"…","toolCalls":[…],"model":"…"}}`<br>`{"id":"r1","type":"error","message":"…"}` |

主进程侧（`app/src/main/index.ts`）：`spawn(node, [host.js])` 逐行解析 → `aw:agent-event` 推给渲染层；`aw:agent-run` 一把 `busy` 互斥；`aw:approval-respond` 把决定写回 stdin。**主进程只转发，不执行**。

**事件类型（`event.type`，共 **9** 种；宿主级另有 3 种终态/审批消息）**

`mcp_connected`｜`tools_listed`（工具名数组）｜`tool_call`（name/args）｜`tool_result`（name/output）｜`tool_skipped`（去重命中）｜`assistant`（最终文本）｜`approval_pending`（tool/args/reason）｜`approval_decided`（approved）｜`transfer_progress`（id/direction/phase/file/index/files/sent/totalBytes/pct）；宿主级另有 `approval_request`、`done`、`error`。

**下游（内核 → MCP）**：MCP stdio，21 个工具；额外一条自定义通知 `notifications/aw-transfer`（传输进度，内核用 `transport.onmessage` 旁路接收）。

### 1.3 能力边界（逐项有/没有）

| 能力 | 有没有 | 现状细节（源码位置） |
| --- | --- | --- |
| 工具调用循环 | **有** | `index.js` L169：`for (step < MAX_STEPS)`，每步 `chat()` → 无 `tool_calls` 即收敛 |
| 步数上限 | **有** | `AW_MAX_STEPS`，默认 **6**；超限直接给固定文案「已达到工具调用步数上限，任务未完成」 |
| 重复调用去重 | **有** | `name + JSON(args)` 作 key（L201–210）；整轮全是重复时强制「不带工具再问一次」收尾（L281–291） |
| 并发 | **没有** | ①主进程 `busy` 闸（一次一条 run）；②同一条 assistant 里的多个 `tool_call` 也是 `for…await` **串行**；③MCP 生命周期绑定单次 run（每次 run 新建 transport，`finally` 里 `client.close()`） |
| 流式（token 级） | **没有** | `chat()` 是一次性 `fetch` + `AbortSignal.timeout(180s)`，没有 `stream: true`；事件只发生在工具边界与最终答案 |
| 记忆（跨轮） | **没有** | 每次 `runAgent` 的 `messages` 都是 `[system, user]` 全新数组（L161–164），上一轮的结论不会带进来 |
| 多会话 | **没有** | 单进程单会话；渲染层只有一条时间线，没有 thread 概念、没有会话列表 |
| 中断 / 恢复 | **只有「审批阻塞」，没有「断点续跑」** | 审批是循环内的 `await requestApproval()`（L235），宿主 120s 无响应按**拒绝**处理（`host.js` L17/L29–33）；进程重启即丢失全部状态，没有 checkpoint |
| 错误重试 / 降级 | **没有** | 网关报错直接抛；没有重试、没有备用模型切换 |
| 成本/用量 | **部分** | `usage` 只进 `audit.log`（`model_response` 事件），没有累计/预算闸 |
| 审计 | **有** | `audit.log` JSONL：`run_start / model_response / approval_stripped / approval_request / approval_decision / tool_result / run_end` |
| 审批边界 | **有（且已收紧）** | 模型自带的 `approved` 一律丢弃（L217–221），只有用户批准后由内核补 `approved: true` |
| 计划 / 反思 / 子任务 | **没有** | 单循环、无 planner、无子 Agent、无反思节点 |

**一句话家底**：这是一个**约 270 行、能力等价于「单 Agent + 顺序工具循环 + 人工审批 + 审计」的最小内核**，没有状态机、没有持久化、没有流式、没有多 Agent；工具层（MCP 21 个）反而相当厚实。

---

## 二、MCP 21 个工具的可复用性

结论先说：**21 个工具全部可以原样复用，一行不用改**。它们与「循环」的耦合只体现在两个**协议约定**上，而不是代码依赖：

1. **审批约定**：第一次调用返回 `isError + "NEED_APPROVAL: …"` 文本，调用方弹窗确认后带 `approved: true` 重试（**6 个工具**如此：`shell_exec`、`browser_click`、`browser_type`、`fs_upload`、`fs_download`、`vm_destroy`）；
2. **进度约定**：`fs_upload` / `fs_download` 额外发 `notifications/aw-transfer` 通知（谁接入谁负责监听）。

| 工具 | 类别 | 换编排框架后 | 说明 |
| --- | --- | --- | --- |
| `fs_read` `fs_write` `shell_exec` | guest 执行 | **原样复用**（`shell_exec` 需实现审批两段式） | 纯 request/response，SSH 通道由 `server.js` 内部自理 |
| `fs_upload` `fs_download` | 传输 | **原样复用**（需审批 + 需接 `aw-transfer` 通知） | 通知是「多一条 stream 通道」的事，与循环无关 |
| `repo_read` `repo_write` | 工作区 | **原样复用** | 有路径护栏与写后语法校验 |
| `web_fetch` | 宿主读网页 | **原样复用** | |
| `browser_list` `browser_navigate` `browser_text` `browser_screenshot` | 浏览器（读） | **原样复用** | 依赖 Electron CDP（9222），与内核无关 |
| `browser_click` `browser_type` | 浏览器（写） | **原样复用**（需审批两段式） | |
| `vm_list` `vm_create` `vm_start` `vm_stop` `vm_snapshot` `vm_screenshot` | VM 生命周期 | **原样复用** | 纯 `virsh` 封装 + 身份护栏 |
| `vm_destroy` | VM 销毁 | **原样复用**（需审批两段式） | 主 guest 与非法名一律 deny |

**真正耦合当前循环的东西只有三处，都在 `index.js` 里**：①去重用的 `seen` Map；②审批弹窗的 `await requestApproval()`（把 promise 挂在循环里等宿主回写）；③`transfer_progress` 的旁路转发。换框架时这三处都要在新框架里重写，但**MCP 侧不需要动**。

---

## 三、对着 LangGraph 的硬要求逐条比对

| LangGraph 要求 | 我们现在有什么 | 差距 | 改造量（估算） |
| --- | --- | --- | --- |
| **状态图（StateGraph）** | 无图概念，只有一个 `for` 循环 + 局部 `messages` 数组 | 需要定义 State（messages / step / approvals / transfer / final）、`agent` 节点、`tools` 节点、条件边（有 tool_calls → tools，无 → END） | 小（把 L169–292 的结构翻译成 2–3 个节点） |
| **检查点与恢复（checkpointer）** | 无。只有事后审计（`audit.log`）能看「发生过什么」，不能「从某步继续」 | 需要引入 `MemorySaver`（进程内）/`SqliteSaver`（落 `agentworld/logs/langgraph.sqlite`）；`thread_id` 要贯穿 IPC | 中（要改 IPC 与 host 协议，加 `thread_id`） |
| **人工介入中断（interrupt）** | **有等价物**：`NEED_APPROVAL` 文本 + 弹窗 + 宿主 `approval_request/approval_response` + 120s 超时按拒绝 | 语义可映射为 LangGraph `interrupt()` + `Command({ resume: … })`；但「超时按拒绝」这条要在图里显式实现（不能靠阻塞 promise） | 中（审批从「阻塞等待」变成「暂停 + 恢复」，UI 要区分「暂停中」与「执行中」） |
| **多 Agent 协作** | **完全没有**（无 handoff、无子图、无共享 state） | 需要 planner/supervisor + 子图或 `Send` 并行；现在连「一个 Agent 内并行调工具」都没有 | 大（新增一层，不只是迁移） |
| **流式事件** | **部分**：工具边界事件有（`tool_call`/`tool_result`/`approval_*`/`transfer_progress`），token 级没有 | LangGraph `astreamEvents`/`streamMode` 可直接替代；但模型侧要开 `stream: true`，否则 still 无 token 流 | 小～中（新框架负责分发；LiteLLM 侧改造另算） |
| **持久化会话** | **没有**：每一轮重建 `messages`，没有 thread/session 概念，UI 也只有一条时间线 | 需要 thread 列表 + 从 checkpointer 读历史；渲染层要加「会话切换」 | 中～大（跨内核、IPC、渲染层三层） |

**补充硬指标**：Node **v26.13.0**、ESM、依赖极少（仅 MCP SDK），对 LangGraph JS（Node ≥18）**没有兼容性障碍**；内核是纯 Node 进程、不依赖 Electron，**天然适合被新框架的 runner 替换**。

---

## 四、结论与迁移方案

### 4.1 一句话结论

**当前代码可以「作为工具层直接嵌入」，但编排层（`index.js` 里那 267 行中的循环/去重/审批三段）需要按 LangGraph 的图重写，不能原地复用。** 换句话说：**MCP（21 工具 + 校验 + 审批 + 审计）零改动可用；内核 393 行里大约 150–180 行要被图/节点/checkpointer 取代。**

### 4.2 要动的文件（估算，非实测）

| 层 | 文件 | 动作 |
| --- | --- | --- |
| 保留 | `agentworld/mcp/server.js`、`selftest.js` | **不动**（21 工具 + 审批两段式 + 进度通知都继续用） |
| 新增 | `agentworld/agent-core/graph/state.js` | State 定义（messages、approvals、transfer、stepCount、final） |
| 新增 | `agentworld/agent-core/graph/nodes.js` | `agent`（调 LiteLLM）、`tools`（调 MCP，含去重与审批中断）、`finalize` |
| 新增 | `agentworld/agent-core/graph/index.js` | `StateGraph` 组装 + checkpointer（`SqliteSaver` → `agentworld/logs/`） |
| 改写 | `agentworld/agent-core/host.js`（69 行） | `run` 增加 `thread_id`；新增 `resume` 消息；审批从「同步等回写」改成「`interrupt` + `Command(resume)`」；事件转发改流式 |
| 保留/小改 | `agentworld/agent-core/index.js` | 变成薄封装（`runAgent()` 内部转图调用），CLI 与既有调用方不破 |
| 小改 | `agentworld/agent-core/audit.js`、`cli.js` | 审计补 `thread_id`/`interrupt` 事件；CLI 支持 `--thread` |
| 小改 | `agentworld/app/src/main/index.ts`（IPC 段） | `aw:agent-run` 传 `thread_id`；新增 `aw:agent-resume`；事件透传不变 |
| 小改 | `agentworld/app/src/renderer/src/App.tsx`、`panels/SessionPanel.tsx` | 会话页区分「运行中 / 等待审批 / 已暂停」；可选：thread 列表 |
| 不用动 | `browser-cdp.js`、`vm-cli.js`、`git-diff.ts` | 与编排无关 |

### 4.3 工作量级别（**估算，非实测**）

| 范围 | 估算工时 | 说明 |
| --- | --- | --- |
| **最小可用迁移**（两节点图 + 内存/ SQLite checkpointer + 审批改 `interrupt` + IPC 带 `thread_id`，不做多 Agent、不做 token 流式、不做会话列表） | **1.5–3 人日** | 风险主要在「审批从阻塞等待改成暂停/恢复」的语义对齐，以及图节点里复刻去重逻辑 |
| **含持久化会话列表 + token 级流式** | **+1.5–2 人日** | 渲染层要加会话切换与流式渲染；LiteLLM 侧要开 `stream: true` 并处理增量拼接 |
| **含多 Agent（planner/supervisor + 子图/并行）** | **再 +2–4 人日** | 这是**新增能力**，不是迁移成本；且 7B 本地模型的多 Agent 表现未验证，可能需要换模型 |
| **回归成本** | +0.5–1 人日 | 现有验收口径（`selftest.js` 290 行 + 32 个评测场景 + 本仓库的验收记录）可以复用，但「审批暂停/恢复」这条主链路要补新用例 |

### 4.4 迁移的四个真风险（建议在动手前定）

1. **审批语义变化**：现在是「循环里阻塞等 120s，超时按拒绝」；改成 `interrupt` 后是「无限期暂停，等 `resume`」。要在产品层面定：暂停多久算失效、切页签/关窗后怎么办。
2. **去重逻辑搬家**：现在的 `name+args` 去重是「防小模型死循环」的兜底，属于提示工程而非编排能力；迁到图里要保证仍是「命中即跳过、整轮全命中就强制收尾」，否则小模型会重新打转。
3. **单次 run 一个 MCP 进程**：现在每次 run 新建 stdio transport，换来的是「工具环境干净」；LangGraph 的多步/多 Agent 会放大这个开销（每次 run 都握手 + `listTools`）。要决定是否改成「长连 + 多 thread」。
4. **没有 token 流式的前提**：LiteLLM 目前按一次性返回调用，光换编排框架拿不到打字机效果，需要同时改 `chat()`。

---

## 五、给决策的一句话

**工具层已经够用（21 个工具、审批与审计都在），编排层是「可以换、且值得换」的薄薄一层（267 行）**；如果目标只是「把现在的能力稳住」，继续用现有循环成本最低；如果目标是**多 Agent、可恢复会话、流式体验**，那么按 4.3 的 **1.5–3 人日**做最小迁移是合理起点，且不需要重写任何工具。
