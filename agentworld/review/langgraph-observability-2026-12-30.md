# LangGraph（Node/JS）可观测与可操作入口调研（2026-12-30）

> 触发：2026-12-30 你的问题——「给 Electron 内嵌 Node 内核（图跑在子进程、已有 interrupt/resume + 文件 checkpointer）选一条可观测落地路径」。
> 口径：**只读调研**。本轮没有安装任何依赖、没有启动任何服务（含 Docker 容器）、没有改一行项目代码；只做了文档抓取、本机只读命令（版本、网络探测、checkpoint 文件结构解析）和 `node_modules` 源码核对。
> **凡标「估算」的是工程判断，未实测**；凡标「存疑」的见第 7 节，请不要当结论用。
> 事实以本轮抓到的官方文档原文 + 本机实测为准，不凭印象。日期口径：2026-12-30。

---

## 0. 结论先行

| 方案 | 能给你什么 | 代价 | 红线 | 本机当下可用性 | 建议优先级 |
| --- | --- | --- | --- | --- | --- |
| **自研节点级轨迹面板**（基于现有 checkpointer + `getStateHistory` / `updateState` / 流式 updates） | 节点级轨迹、状态回看、审批与工具原文、可做「改 state 重跑」 | 数据层 0.5 人日 + 面板 1–2 人日（估算）；要补「节点名」这一处缺口 | **无**（数据不出本机、无新常驻服务） | 全部 API 已在装好的 `@langchain/langgraph@1.8.2` 里 | **P0** |
| **LangSmith Studio**（`langgraph dev` + 浏览器打开 smith.langchain.com） | 官方图形化：断点、thread 历史、Edit node state / Fork、Re-run from here | 需要 `langgraph.json` + CLI + 适配文件；需要联网加载 UI；多一个 2024 端口常驻进程 | UI 页面来自 `smith.langchain.com`（**不可离线**）；登录态下会收集使用分析 | 网络可达（实测 3.2–7.8s），但**不能进产品** | **P1：只作开发期临时工具** |
| **LangSmith Cloud 追踪**（`LANGSMITH_TRACING=true`） | 一次运行内的 prompt / tool args / token / 延迟全链路 | 免费 5k traces/月；数据上传第三方云；trace 含 prompt 与工具参数 | **数据出网**；自托管/BYOC 只在 Enterprise | 可达但不稳，不可作为产品依赖 | **P2：可选开关，默认关** |
| **Langfuse 自托管** | 团队/多机共享的 trace 平台、评估、prompt 管理 | 7 个容器（含 ClickHouse/MinIO/Redis/Postgres），≥4 核 16 GiB；镜像约 980 MB | 额外常驻服务；docker.io 在本机被墙（需走镜像加速）；OSS 版有聚合遥测 | Docker 已装（29.10.2），但拉镜像要绕 | **P3：只有「多机/团队共享」才值得** |

**一句话**：**产品内要的「节点级轨迹面板」只能自研**（唯一同时满足「不出网 + 无额外常驻服务 + 离线可用」）；**Studio 是开发期外挂工具**，别写进用户侧依赖；**LangSmith Cloud 是可选开关**；**Langfuse 只在需要多人共享证据链时再评估**。

---

## 1. LangGraph Studio（现名 LangSmith Studio）

### 1.1 是否支持 JS/TS 图

**支持，且是官方一等公民**。官方 JS 文档给的接入样例就是 `langgraph.json` 里把 `graphs` 指向 TS 模块导出：

```json
{
  "dependencies": ["."],
  "graphs": { "agent": "./src/agent.ts:agent" },
  "env": ".env"
}
```

CLI 侧 JS 用 `npx @langchain/langgraph-cli <command>`（全局装则是 `langgraphjs`）。npm 现网最新 `@langchain/langgraph-cli@1.10.3`，`engines` 为 `^18.19.0 || >=20.16.0`——**本机 Node v26.13.0 满足 engines**。

### 1.2 接入到底需要什么

| 要素 | 是否必须 | 说明 |
| --- | --- | --- |
| `langgraph.json` | **必须** | `graphs` 指向「可被 import 的模块 + 导出的 compiled graph」；JS 侧可选 `node_version`（文档给的取值 `20`/`22`/`24`） |
| `@langchain/langgraph-cli` | **必须** | `npx @langchain/langgraph-cli dev` 起本地 Agent Server，默认 `http://127.0.0.1:2024` |
| `.env`（含 `LANGSMITH_API_KEY`） | Studio 页面要求 | 官方 Studio 页原话：「Studio requires a LangSmith API key to connect your local agent」 |
| Docker | **`dev` 不需要，`up` 需要** | 文档明确：`langgraph dev`「lightweight local dev server (**no Docker required**)」；`langgraph up`「Requires Docker running; LangSmith API key for local dev; license for production」 |
| 一个「导出的 compiled graph」 | **必须** | 见 1.3 —— 这是本项目最大的适配点 |

### 1.3 对「内存中运行的图」能不能接入

**不能。** 这一条是本次调研里对架构影响最大的结论：

- Studio 连的是**本地 Agent Server**，而 Agent Server 是**自己去 import 你 `langgraph.json` 里指定的模块**并重新构建图，然后用自己的持久化层（`dev` 写在当前目录的 `.langgraph_api`，`up` 写 PostgreSQL）保存 checkpoint。
- 所以「已经在子进程里跑着的那个图实例」**没有挂载入口**——不存在「attach 到某个运行中的 Pregel 实例」这种 API。你能做的只是**让同一份图代码被 Agent Server 再实例化一次**。
- 对本项目的直接后果：`graph/index.js` 现在是「import 时就 `new FileSaver(...)` 并 `compile({checkpointer})`」，且节点从 `configurable.onEvent` 取回调。要给 Studio 用，需要额外加一个**适配入口文件**（导出不带 checkpointer 的 compiled graph），否则 Agent Server 会和我们自己的 FileSaver 抢持久化。

### 1.4 interrupt / resume、时间旅行、改 state

**三项都支持**，且是 Studio 的主打功能（官方 `use-studio` 页逐条有操作说明）：

| 能力 | Studio 里的操作 | 对应后端能力 |
| --- | --- | --- |
| 断点式 interrupt | `Interrupt` → 选节点 + 选「节点前/后」暂停 → 在 thread log 里 `Continue` 恢复 | 即 interrupt/resume，与我们现在 `interrupt()` + `Command({resume})` 同源 |
| 时间旅行 | thread 历史滑杆逐 checkpoint 回看 → `Re-run from here`（从该 checkpoint 分叉重跑） | checkpoint 历史 + fork |
| 修改 state | `Edit node state` → 改节点输出 → `Fork`（生成新分叉） | 等价于 `updateState` + 重跑 |

注意：这三条是**Agent Server 的 API 能力**，文档没有逐条区分 Python/JS 实现差异（见第 7 节「存疑」）。

### 1.5 是否要求 LangSmith 账号、数据是否上传

官方两处文档**口径不完全一致**，这里如实并列：

| 出处 | 原文要点 |
| --- | --- |
| `/oss/javascript/langgraph/studio` | Prerequisites 里明确要求 **LangSmith 账号 + API key**；同时给出「不想被 trace 就设 `LANGSMITH_TRACING=false`，关掉后**没有数据离开你的本地服务**」 |
| `/langsmith/telemetry-and-local-data` | Studio「**不持久化任何私有数据**（你发给本地服务的数据不会发到 LangSmith）」；UI 虽由 `smith.langchain.com` 提供，但在你浏览器里运行、直连本地 Agent Server；**未登录匿名使用不需要账号、也不收集使用分析**；登录后会收集页面访问/点击/浏览器类型/分辨率等分析（「no application data or code」） |

**可操作的结论**：
- **业务数据（state / prompt / 工具参数）不会被 Studio 上传**——前提是 `LANGSMITH_TRACING=false`（默认即关）。
- 但**必须能访问 `smith.langchain.com` 才能加载 UI 页面本身**，这是硬依赖。
- 另有 CLI 遥测：默认每条命令发一条分析事件（OS/版本/命令名/flag 布尔），文档给的关闭方式是 **`LANGGRAPH_CLI_NO_ANALYTICS=1`**。

### 1.6 离线可用性

**不可离线。** 依据：

1. Studio 的 UI 是 `https://smith.langchain.com/studio/?baseUrl=http://127.0.0.1:2024`，页面资源来自公网；
2. 曾经的 **Studio 桌面版已废弃**（原仓库 README：MacOS 桌面版「has now been deprecated」，且仅 macOS + 依赖 Docker Desktop/Orbstack）——所以「下载个本地 Studio」这条路已经没有了；
3. `dev` server 本身可以在断网下跑（`.langgraph_api` 落本地盘，只要 `LANGSMITH_TRACING=false` 就「no data leaves the machine」），**但你就失去了 UI**。

**唯一的本地形态**：跑 `langgraph dev`，然后**不用 Studio 的 UI，自己调它的 HTTP API**（`/threads`、`/runs`、state 读写）——这条路等价于「自己写面板」，见第 4 节。

### 1.7 接到本项目上的具体摩擦（按重要性排）

| # | 摩擦 | 处理量 |
| --- | --- | --- |
| 1 | 图没导出：`graph/index.js` 只有 `startRun/resumeRun/getCheckpointer`，没有导出 compiled graph | 新增一个适配入口（约 20–40 行） |
| 2 | checkpointer 冲突：模块加载即用 `FileSaver`；Agent Server 要自己管持久化（`langgraph.json` 支持 `checkpointer.backend: "custom"` + `path`） | 适配入口里不带 checkpointer；或按 custom backend 接 `FileSaver` |
| 3 | 事件旁路：节点从 `configurable.onEvent` 取回调，Studio 不会传这个字段（[nodes.js](file:///c:/workspace/trae/AgentWorld/agentworld/agent-core/graph/nodes.js) L205 已做 `typeof c.onEvent === 'function' ? … : () => {}` 兜底，不会崩，但**事件在 Studio 里看不到**） | 无需改，只是少一类事件 |
| 4 | 每 run 一个 MCP stdio：Studio 每次提交 run 都会走我们节点的 `getClient()`（新 transport + `listTools`） | 行为不变，但调试时握手延迟会叠加 |
| 5 | 多一个常驻进程 + 2024 端口 | 产品化不可接受；开发期可接受 |

---

## 2. LangSmith

### 2.1 免费额度（官方定价页，2026-12-30 抓取）

| 档位 | 价格 | 包含 | 备注 |
| --- | --- | --- | --- |
| **Developer** | **$0 / seat / 月**，之后按量 | **5,000 base traces / 月**，1 seat，社区支持 | 页面上另有「Free for new users until 12/31」的活动标注 |
| Plus | $39 / seat / 月 | 10,000 base traces / 月，可不限席位，含 Agent Server/Engine | 超额 0.005 LSU / trace，**$1.00 / LSU** |
| Enterprise | 定制 | 自托管 / 混合部署、SSO/ABAC/RBAC、SLA | **自托管与 BYOC 只在 Enterprise** |

**数据保留期**（`usage-and-billing` 页表格）：Cloud 为 **base 14 天 / extended 180 天**（extended 的 SaaS 上限自 2026-09-14 起由 400 天改为 180 天）；BYOC 与自托管默认 14 / 400 天。→ **免费档别指望长期留存**。

### 2.2 是否必须云

**对免费与 Plus 而言：是。** 自托管/BYOC 属 Enterprise 能力。所以「免费的、纯本地的 LangSmith」不存在。

### 2.3 trace 内容会不会含 prompt 与工具参数

**会。** 官方 Studio 页原话：可检查「prompts sent to the model, tool calls and their results」，以及「token/latency metrics」。即上传内容天然包含 prompt 与工具入参/出参。

可用的收敛手段（本机已装 `langsmith@0.16.3` 源码核对）：

| 手段 | 证据 |
| --- | --- |
| 全关 | `LANGSMITH_TRACING=false`（官方 quick reference 表：默认即 Tracing disabled） |
| 只藏输入/输出 | `LANGSMITH_HIDE_INPUTS=true` / `LANGSMITH_HIDE_OUTPUTS=true`（`langsmith/lib/client.js` L1087–1088 读取） |
| 自定义脱敏 | `anonymizer` / `hideInputs` 可为函数（`client.js` L1003–1004、L1419–1420） |
| 采样 | `LANGSMITH_TRACING_SAMPLING_RATE`（`client.js` L111） |

### 2.4 国内网络可达性（本机实测，2026-12-30）

探测方式：`curl.exe -sS -o NUL -m 8 -w "%{http_code} %{time_total}"`（Windows curl 走 schannel）+ `Test-NetConnection -Port 443` + Node `fetch`。

| 目标 | TCP 443 | HTTP 结果 | 判读 |
| --- | --- | --- | --- |
| `api.smith.langchain.com/ok` | 通 | **200 / 0.66 s**（Node fetch 头部 4.38 s） | **可达，较快** |
| `smith.langchain.com` | 通 | **200 / 3.24 s**（根域首包 7.8 s） | **可达，首包慢** |
| `cloud.langfuse.com` | 通 | 200 / 0.58 s（Node） | 可达 |
| `huggingface.co` | 通 | curl 报 `CRYPT_E_NO_REVOCATION_CHECK`；加 `--ssl-no-revoke` 后 **200 / 5.3 s**；Node fetch 报 **`UNABLE_TO_VERIFY_LEAF_SIGNATURE`** | **不是 IP 封锁，是 TLS 证书链被中间替换/不可验**（对照 `bitbucket.org` 正常 200） |
| `github.com` | 通 | 同上，`--ssl-no-revoke` 下 200 但 10 s 未完（363 KB） | 同上是 TLS/性能问题 |
| `registry-1.docker.io` | **不通** | `curl: (28) Connection timed out` | **真·被墙**（这就是 Docker Hub 不通的原因） |
| `registry.npmjs.org` | 通 | 200 / 3.5 s | npm 装包可行 |

**结论（对你给的参照做一点修正）**：本机「huggingface 不通」的**直接原因是 TLS 证书链不可验证**（Node/curl 拒绝），而不是 IP 不可达；真正硬不通的是 **Docker Hub registry**。而 **LangSmith 与 Langfuse Cloud 这两个域名在本机是干净可达的**（HTTP 200、证书正常），只是首包 3–8 秒偏慢。

**建议**：可达 ≠ 可依赖。作为产品依赖仍应视为「不可用」（用户在别的网络下可能完全不通），但**作为你个人的开发期工具，技术上跑得通**。

---

## 3. Langfuse 自托管

### 3.1 许可协议

| 项 | 结论（官方 self-host 文档） |
| --- | --- |
| OSS 版许可 | **MIT License**，定价页 Open Source 档：「Self-host all core Langfuse features for free without any limitations」 |
| 是否要 license key | **核心功能不需要**：「All core Langfuse features and APIs are available in the open-source edition without a license key」 |
| 需要 key 的（EE/Government） | 项目级 RBAC、受保护 prompt 标签、**数据保留策略**、**服务端数据脱敏**、审计日志（含读访问）、UI 定制、组织管理 API/SCIM、外部媒体存储与 S3 IAM 角色等；Government 另加 FIPS 且**不发遥测** |
| 遥测 | 自托管会向 **PostHog Cloud（`eu.posthog.com`）** 发一条聚合部署指标；官方明确「**不发送** raw traces、prompts、observations、scores、dataset 内容」，只有版本/许可证/聚合用量等 |

→ **许可上可商用、可离线，代价是 EE 功能（保留策略、服务端脱敏、审计）要买 key**。这两项恰好是「合规留证」场景最常用的，需提前预期。

### 3.2 Docker 部署成本（官方 docker-compose 页）

| 项 | 数值 |
| --- | --- |
| 服务数 | **7 个**：web、worker、AI Gateway、ClickHouse、MinIO、Redis、Postgres |
| 镜像体积 | 约 **980 MB**（压缩）：web 235 / worker 173 / AI Gateway 28 / ClickHouse 267 / MinIO 64 / Redis 44 / Postgres 167 |
| 官方建议 VM | **≥4 核、16 GiB 内存、100 GiB 磁盘** |
| 宿主端口 | 3000（web）、9090（MinIO）、3031（AI Gateway） |
| 定位 | 单机、无 HA、无横向扩展，**备份自理** |
| 前置 | git + POSIX shell（Windows 需 WSL/Git Bash）+ docker/compose；初始化要 `openssl rand` 生成 `.env` |

**本机前置实测**：`docker 29.10.2`、`docker compose 5.8.1` **已安装**；`docker info` 显示配了三个 registry 镜像（`docker.m.daocloud.io`、`docker.1panel.live`、`docker.nju.edu.cn`），本地已有 16 个镜像。但 `registry-1.docker.io:443` 实测不通 → **能不能拉到 langfuse 那 7 个镜像取决于镜像站，属未验证项**（本轮按要求没做 pull）。

### 3.3 是否支持 LangGraph 回调

**支持，但对我们这套代码只有一个「壳」**：

- 现成包：`@langfuse/langchain@6.3.0` 提供 `CallbackHandler`（配 `@langfuse/otel` 的 `LangfuseSpanProcessor`）。官方 LangChain 集成页明确「**Instrumenting LangGraph follows the same pattern**」，把 handler 传给图调用即可。
- **关键限制**：我们的 `think` 节点是**裸 `fetch`** 调 LiteLLM 网关（[nodes.js](file:///c:/workspace/trae/AgentWorld/agentworld/agent-core/graph/nodes.js) L62 `fetch(\`${GATEWAY}/v1/chat/completions\`)`），**不是 LangChain 的 model 对象**。回调式追踪只能抓到「图/链」这一层，**LLM 的 prompt、token、工具参数都不会被自动采集**。要拿到第 2 节那种明细，必须二选一：
  - 把 `think` 换成 `@langchain/openai`（走同一 LiteLLM 端点）——会引入 LangChain 消息类，和现在「OpenAI 原生 message + 可 JSON 序列化」的设计冲突；
  - 或在节点内用 `@langfuse/tracing` 的 `observe()` / `startObservation()` **手工打点**（改动小，但要自己记 token/usage）。
- 另外 Langfuse 支持 **OTLP/HTTP** 接入（`/api/public/otel` 一类端点），可用 OTel SDK 自铺 span——同样要手工打点。

### 3.4 是否可完全本地

**可以。** self-host 概览原话：「Langfuse can be deployed within a VPC or on-premises in high-security environments. **Internet access is optional.**」唯一默认外联是上面那条 PostHog 聚合遥测（可关；Government 版默认不发）。LLM 依赖（playground / 评估）也是「bring your own」，可指向你自己的 LiteLLM。

---

## 4. 自研方案：基于现有 checkpoints 的节点级轨迹面板

### 4.1 现有落盘里到底有什么（实测）

本机 `agentworld/logs/checkpoints.json`：**303,155 字节，10 个 thread**（含 `task-test-approve` / `task-test-deny` / `task-test-timeout` / `task-test-dedupe` 等）。结构由 [file-saver.js](file:///c:/workspace/trae/AgentWorld/agentworld/agent-core/graph/file-saver.js) 决定（`MemorySaver` 的 `storage` / `writes` 两张表，二进制转 base64 落 JSON）：

```
storage[threadId][namespace][checkpointId] = [ {__u8: base64} … ]
    解出来 = { v, id, ts, channel_values{…}, channel_versions, versions_seen }
    channel_values 的键（实测）：
      agent, model, runId, messages, step, cursor, executedThisRound,
      skipCall, seen, toolCalls, answer, status, __pregel_tasks
writes[threadId][namespace][checkpointId][taskId,index] = [ {__u8: base64} … ]
```

也就是说：**每个 checkpoint 天然带一份完整状态快照**（含 `messages` 的 OpenAI 原生格式、`toolCalls`、`answer`、`status`），`ts` 是时间戳，`threadId + checkpointId` 就是天然的主键——面板要的「时间轴 + 每步状态」**已经全在盘上**，[state.js](file:///c:/workspace/trae/AgentWorld/agentworld/agent-core/graph/state.js) 的 13 个字段就是面板要渲染的字段表。

### 4.2 缺口（这是自研的主要工作量）

| 缺口 | 实测依据 | 补法 |
| --- | --- | --- |
| **checkpoint 里没有「节点名」** | 解出来的 checkpoint 只有 `v/id/ts/channel_values/channel_versions/versions_seen`，无 node 字段 | 跑图时用 `stream(..., { streamMode: 'updates' \| 'debug' })` 采节点名+时间；或在每个节点入口写一条 trace 事件（最小改动） |
| **`__pregel_tasks` 全空** | 扫遍 10 个 thread 的**所有** checkpoint：`channel_values.__pregel_tasks` 非空的记录数 = **0**（线程都已收敛/结束） | 不能依赖它反推节点名 |
| 无耗时/耗时归因 | 只有 checkpoint `ts`，无节点级起止 | trace 事件里带 `t0/t1` |
| 无 token 级明细 | `usage` 只进 `audit.log` 的 `model_response`，未进 state | 上报时把 `usage` 一并写入 trace |
| 审批链路只有事件、没进快照 | 审批是 `interrupt({kind:'approval',tool,args,reason})`，存在 interrupt 值里，未落 state | resume 时把 `decision` 写进 state（或写 trace） |

### 4.3 可用的现成 API（本机枚举 `@langchain/langgraph@1.8.2` 验证，非文档推测）

```
CompiledStateGraph 上存在：
  invoke, stream, streamEvents, streamLog, batch
  getState, getStateHistory, updateState, bulkUpdateState
  getGraph, getSubgraphs, isInterrupted, withConfig, withRetry …
导出的 `interrupt` / `Command` / `isInterrupted` / `MemorySaver` 也都在
```

→ **「轨迹列表（getStateHistory）/ 回看某步 / 改 state 再跑（updateState + invoke）/ 断点」这套，不需要任何外部服务就能实现**。

### 4.4 面板需要的字段（建议的最小数据模型）

| 字段 | 来源 | 是否已有 |
| --- | --- | --- |
| `threadId` / `agentId` | 事件 envelope / checkpoint namespace | 有 |
| `node`（think/prepare/execute/converge） | **新增** trace 事件（或 stream updates） | **缺** |
| `seq` / `t0` / `t1` | 新增 trace（checkpoint `ts` 只能给「步」粒度） | **缺** |
| 状态 diff（本次写入哪些 channel） | `writes[...][taskId,index]` | 有（但无节点名对照） |
| `messages` 增量 | `channel_values.messages` 前后差 | 有 |
| 工具名 / 入参 / 出参原文 | 事件 `tool_call` / `tool_result`（已存在但只走 IPC，未落盘） | 有（补落盘） |
| 审批：`tool/args/reason` + 决定 | `interrupt` 值 + 事件 `approval_pending/approval_decided` | 有 |
| `usage` / 延迟 | `audit.log` 的 `model_response` | 有（补进 trace） |

### 4.5 工作量粗估（**估算，非实测**）

| 块 | 内容 | 估时 |
| --- | --- | --- |
| 数据层 | 节点入口 trace 事件（name/t0/t1/in-out 摘要）+ 落 `logs/trace.jsonl`；把事件流按 thread 归档 | **0.5 人日** |
| 读取层 | 解 `checkpoints.json`（base64→JSON）→ 归一成「checkpoint 列表 + writes」；与 trace 合并成时间线 | 0.5 人日 |
| 面板 UI | 时间线 + 节点卡片（入参/出参/messages diff）+ 审批卡片 + 失败高亮 | 1–2 人日 |
| 可操作 | 「改 state 重跑 / 从这里 fork」（`updateState` + `invoke`）与二次确认 | 0.5–1 人日 |
| 合计 | 不含美化 | **2–3.5 人日** |

### 4.6 建议的最小实现路径

1. **只加一行级埋点**：`think/prepare/execute/converge` 四个节点入口各发 `{type:'node', node, phase:'start'|'end', t, patch摘要}`，复用现有 `onEvent` 通道，同时 `appendFileSync` 到 `logs/trace.jsonl`；
2. **面板数据源双读**：`trace.jsonl`（节点顺序与耗时）+ `checkpoints.json`（每步完整状态）；
3. **可操作**：先只做「查看 + 回看」，`updateState` 重跑放第二期（它会把「审批暂停」语义再放大一次，参考迁移盘点里那条风险）。

---

## 5. 推荐顺序、代价与红线

### 5.1 推荐顺序

| 顺序 | 方案 | 代价 | 何时用 |
| --- | --- | --- | --- |
| **P0** | **自研节点级轨迹面板**（第 4 节） | 2–3.5 人日（估算）；要补「节点名」埋点 | **现在就做**：唯一满足离线、不出网、无新常驻服务，且 API 已就位 |
| **P1** | **LangSmith Studio**（`langgraph dev`） | 开发机装 CLI、加 `langgraph.json` + 适配入口；占 2024 端口；UI 需联网 | **只在开发期**临时看官方视图（断点/时间旅行/改 state 的「标准答案长什么样」），用来校准 P0 面板的设计 |
| **P2** | **LangSmith Cloud trace** | 免费 5k traces/月、14 天基础保留；数据出网 | **可选开关**，默认关；只对你自己的机器开，且先设 `LANGSMITH_HIDE_INPUTS/OUTPUTS` 或 `anonymizer` |
| **P3** | **Langfuse 自托管** | 7 容器、16 GiB、镜像 980 MB、docker.io 被墙；EE 功能要 key | **只在出现「多人共享 / 需要证据链留档 / 要跑评估」时**再评估 |

**为什么不把 Studio 排在前面**：它**不能进产品**（UI 在公网、要额外进程与端口、图必须可被重新 import），而你要的是「桌面应用里的面板」。Studio 的价值是**告诉你面板该长什么样**，不是最终形态。

### 5.2 红线表

| 红线 | Studio | LangSmith Cloud | Langfuse 自托管 | 自研 |
| --- | --- | --- | --- | --- |
| **数据出网** | UI 页面来自 `smith.langchain.com`；业务数据不外发（`LANGSMITH_TRACING=false` 时）；**登录态会收使用分析** | **prompt + 工具入参/出参 + 结果全上传**（可用 HIDE_* / anonymizer 收敛） | 默认只发聚合部署指标到 PostHog，**不含 trace 原文**；Government 版不发 | **零出网** |
| **许可** | 免费（需账号口径，见 1.5） | 免费档够用但限 5k traces/月；**自托管仅 Enterprise** | **OSS = MIT，可商用**；EE（保留策略/服务端脱敏/审计）需 key | 无第三方许可 |
| **额外常驻服务** | 多 1 个进程 + 2024 端口 + 一个外部浏览器 | 无（只出网） | **7 个容器**（ClickHouse/MinIO/Redis/Postgres/…） | **无**（复用现有内核进程） |
| **离线** | **不可** | 不可 | **可**（internet optional） | **可** |

### 5.3 建议的落地节奏

- **第一步（P0 最小版）**：节点埋点 + trace.jsonl + 只读时间线面板（1 人日级），先把「看得见」解决；
- **第二步（P0 增强）**：接 `getStateHistory` 做逐步回看、`updateState` 做「改 state 重跑」（0.5–1 人日）；
- **并行（可选）**：开发机上用 P1 校准交互；**不要**把 P1/P2 写进「运行必需依赖」。

---

## 6. 核实方法与证据

### 6.1 本机实测命令与结果

| 目的 | 命令（只读） | 结果 |
| --- | --- | --- |
| 已装版本 | `node -e "require(...package.json).version"` | `@langchain/langgraph **1.8.2**`、`@langchain/core **1.5.7**`、`langsmith **0.16.3**`、`@langchain/langgraph-checkpoint **1.2.3**` |
| CLI 元数据 | `npm view @langchain/langgraph-cli version engines` | `1.10.3`，`engines: ^18.19.0 \|\| >=20.16.0` |
| Langfuse 回调包 | `npm view @langfuse/langchain version` | `6.3.0` |
| 运行时 | `node -v` / `npm -v` / `docker --version` / `docker compose version` | `v26.13.0` / `12.2.1` / `29.10.2` / `v5.8.1` |
| 图 API 是否存在 | 遍历 `CompiledStateGraph` 原型链取函数属性 | `getState / getStateHistory / updateState / bulkUpdateState / stream / streamEvents` **均存在** |
| 网络可达性 | `curl -o NUL -w "%{http_code} %{time_total}"`、`Test-NetConnection -Port 443`、Node `fetch` | 见 2.4 表 |
| checkpoint 结构 | 解析 `agentworld/logs/checkpoints.json`（base64 → JSON，只读打印键名） | 见 4.1 / 4.2 |

### 6.2 官方文档来源（本轮实际抓取）

| 主题 | 链接 |
| --- | --- |
| LangSmith Studio（JS 接入、前置、`langgraph.json`、`.env`） | https://docs.langchain.com/oss/javascript/langgraph/studio |
| Studio 操作（断点、thread 历史、Edit node state / Fork / Re-run from here） | https://docs.langchain.com/langsmith/use-studio |
| Telemetry and local data（CLI 遥测、`.langgraph_api`、Studio 不上传业务数据、匿名可用） | https://docs.langchain.com/langsmith/telemetry-and-local-data |
| LangGraph CLI（`dev` 无需 Docker、`up` 需 Docker、`node_version`、checkpointer backend） | https://docs.langchain.com/langsmith/cli |
| 定价（Developer $0 / 5k traces、Plus $39 / 10k、0.005 LSU） | https://www.langchain.com/pricing |
| 数据保留（Cloud 14 天 / 180 天；BYOC、自托管 400 天） | https://docs.langchain.com/langsmith/usage-and-billing |
| Langfuse 自托管概览（MIT、可选公网、架构） | https://langfuse.com/self-hosting |
| Langfuse Docker Compose（7 服务、980 MB、4 核 16 GiB、端口） | https://langfuse.com/self-hosting/deployment/docker-compose |
| Langfuse license key（核心免费、EE 清单） | https://langfuse.com/self-hosting/license-key |
| Langfuse 遥测（PostHog、不含原文） | https://langfuse.com/self-hosting/security/telemetry |
| Langfuse 自托管定价（OSS=MIT） | https://langfuse.com/pricing-self-host |
| Langfuse × LangChain/LangGraph（CallbackHandler 用法） | https://langfuse.com/integrations/frameworks/langchain |

---

## 7. 存疑 / 需实测（请不要当结论引用）

1. **JS 的 `dev` server 与 Python 版功能是否完全对齐**：Studio 的三项操作（断点、时间旅行、改 state）在文档里是「Agent Server 能力」，没有逐条标 JS/Python。真要用 P1，建议先用一个 10 行 demo 图验证「Fork / Re-run from here」在 JS 下确实可用。
2. **`node_version` 取值 `20/22/24` vs 本机 Node 26**：文档给的取值不含 26；`dev` 是否会强制换运行时未验证（对 P1 才有影响）。
3. **Studio 到底要不要账号**：`studio` 页要 API key，`telemetry-and-local-data` 页说匿名可用、不收集分析。两处口径不一致，只能实测。
4. **Langfuse OSS 遥测的关闭开关具体变量名**：`security/telemetry` 页说明了「发什么、发到哪」，本轮没抓到明确的关闭变量（不要臆断成 `TELEMETRY_ENABLED`）。
5. **LangGraph JS 节点级 span 的自动上报粒度**：若走 LangSmith/Langfuse，节点是否是独立 span、是否带节点名，需要一次真实 trace 观察；**确定的一点**是：我们节点内是裸 `fetch`，LLM 的 prompt/token 不会被回调式追踪自动采集。
6. **docker.io 镜像加速是否真能拉到 Langfuse 的 7 个镜像**：本轮按要求没有 pull，仅确认 daemon 配了 3 个镜像站与本地已有 16 个镜像。
