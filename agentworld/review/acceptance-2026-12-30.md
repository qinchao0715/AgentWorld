# AgentWorld 全模块验收记录（2026-12-30 17:41–18:15）

> 触发：你 2026-12-30 17:41 的指令「继续做 M01 的剩余能力（批量/大文件传到 guest，带大小与路径校验、写入方向走审批）+ 传输进度回传界面；然后做一次全模块通检（M01–M07 各一条主链路实跑），把结果整理成一份验收记录」。
> 口径：只记录**本轮真实跑过**的东西；命令、耗时、返回原文来自 `agentworld/logs/`（已 gitignore）与终端输出；不在本轮重跑的历史结论会明确标「沿用」。
> 环境：宿主 Windows + WSL2 Ubuntu；主 guest `agentworld-guest` 192.168.122.50；Electron 客户端为本轮新构建（`npm run build` → `built in 1m 13s`）。

---

## 一、结论表（M01–M07 各一条主链路）

| 模块 | 本轮实跑的主链路 | 结果 | 证据 |
| --- | --- | --- | --- |
| **M01 远程连接** | **新增**：`fs_upload` / `fs_download`（rsync 通道，批量 + 大文件 + 进度回传 + 双向审批门） | **PASS** | MCP 级 12 项断言全绿；selftest 6 条传输用例全绿；界面实测 32 MB 上传「审批 → 进度 0→100% → 已完成」1.5s |
| **M02 内置浏览器** | `browser_*`：开标签 → 导航 → 取文 → 输入/点击（走审批）→ 断言文案 → 截图 → 关标签 | **PASS** | selftest：navigate 152ms、`clicked:hello agent` 断言 true、截图 3428×1953 / 63 276 B、非 http(s) 与不存在选择器均被拒 |
| **M03 Diff 展示** | 客户端「Diff」页签：读改动列表 → 单文件 Monaco diff → 增删高亮与行数统计 | **PASS** | CDP：8 个改动文件、`monaco-diff-editor` ×1、`.line-insert/.line-delete` 6 处、总计 `+564/−11` |
| **M04 开源选型** | 协议清单核对（**无运行链路，属文档层**）：QEMU/libvirt 依赖链、noVNC、websockify、Tailscale、LiteLLM 的许可证标注与「open-core 例外」是否写明 | **PASS（文档口径）** | 《环境与开源选型评估报告》+《决策记录》§6/§11 已逐项标注；两处与规范的硬冲突（非全 MIT/Apache、LiteLLM open-core）已在 §11.1 M04 行写明，等你一句「已知偏离并接受」 |
| **M05 虚拟机沙箱** | `vm_create`（克隆）→ `vm_list` → `vm_screenshot` → `vm_stop` → `vm_start` → `vm_snapshot create/list` → `vm_destroy`（归档）→ 主 guest 三连拒绝 → 并发两台不撞 IP/MAC | **PASS** | selftest 全绿：创建 148.8s、截图 328ms、优雅关机 4.7s、快照 363ms、销毁归档（agent 关机 4.9s / ACPI 超时降级 125.1s）、并发 IP .101/.102 且 MAC 不撞 |
| **M06 工作台整合** | 五页签 + 网关状态 + 面板联动（会话路径 → Diff 选中）+ 传输进度条 | **PASS** | CDP：五个页签、徽标「模型网关 已连接」；本轮 M06 联动的**具体测量**沿用 17:38 那轮（点路径 → Diff 选中 + 1 个 diff 编辑器），本轮新构建下复核了 Diff 页与页签切换无回归 |
| **M07 测试评测** | `run.js --mode reference --only hello-file`：克隆干净 VM → setup → 参考解 → check → 销毁 | **PASS** | `hello-file PASS (152.5s)`，汇总 `1/1`，结果文件 `agentworld/eval/results/run-2026-12-30T10-05-17.jsonl`；跑完 `vm_list` 只剩主 guest |

补充：`selftest.js` 的审批三级策略（`rm` 未批准只回 NEED_APPROVAL、批准后执行、`mkfs` 带批准也拒绝）与 `repo_write` 写后校验（语法坏 → 拒绝且内容不变）本轮同样跑过，全部符合预期。

---

## 二、M01 传输能力详测（本轮新增）

### 2.1 实现口径

- 工具：`fs_upload`（宿主工作区 → guest）、`fs_download`（guest → 宿主工作区），都支持**单次批量**（≤50 个文件）。
- 通道：宿主文件经 `/mnt/c/...` 暴露给 WSL，WSL 内 `rsync -a --info=progress2 --no-human-readable` 用与 `runOnGuest` 同一把 SSH 密钥推到 guest；脚本走 `bash -s` 的 stdin，避免 `wsl.exe` 对 argv 的引号二次解析。
- 校验（三道）：
  1. 宿主路径必须落在仓库根内且不含 `.git` / `node_modules` / `.env`（复用 `resolveRepoPath`）；
  2. guest 路径必须绝对、无 `..`、且落在 `/home/<user>` 或 `/tmp` 下；
  3. 大小：单文件 ≤128 MB、单次总量 ≤256 MB、文件数 ≤50（`AW_TRANSFER_*` 可调）；上传前用 `df` 检查 guest 余量（要 ≥ 总量 ×1.05），传完**两侧都用 `stat -c%s` 复核字节数**，不一致直接判失败。
- 审批（硬约束 4）：两个方向都改变一方文件系统，因此都要批准——第一次调用只回 `NEED_APPROVAL: …（N 个文件 / 共 X MB / 目标路径）`，用户在客户端点「批准并执行」后，内核带 `approved=true` 重试。
- 进度：MCP 侧用自定义通知 `notifications/aw-transfer`（`id/direction/phase/file/index/files/sent/totalBytes/pct`），内核在 `transport.onmessage` 上旁路接收 → `transfer_progress` 事件 → 渲染层会话页底部进度条。

### 2.2 数据层断言（MCP 脚本，12 项）

| 用例 | 结果 |
| --- | --- |
| 工具列表含 `fs_upload`/`fs_download` | PASS（共 **21** 个工具） |
| 未批准上传只回 NEED_APPROVAL | PASS（`上传 1 个文件（共 8.0 MB）到 guest → /home/agent/aw-m01/big.bin`） |
| 8 MB 大文件上传 + 进度三态 | PASS（0.7–0.9s；通知 `start,progress×3,done`，pct `0→99→100` 单调） |
| 120 MB 单文件进度粒度（诊断） | PASS（1.5s，6 条通知，由 rsync 实际输出解析） |
| guest 侧字节数与宿主一致 | PASS（8 388 608 = 8 388 608） |
| 批量上传 3 个文件（单次调用） | PASS（`files=3`，末态 `index=3`） |
| 越界源 `../outside.txt` | PASS（`路径越界`） |
| guest 目标 `/etc/aw-x` | PASS（`只允许在 /home/agent 或 /tmp 下`） |
| 目标含 `..` | PASS（`不允许包含 ..`） |
| 超单文件上限（1 KB 上限注入） | PASS（`文件过大`） |
| 下载审批门 / 下载回写 / sha256 回环一致 | PASS（8 MB 回写后 sha256 与源相同） |
| guest 生成 1 MB 随机文件下载 | PASS（宿主侧 1 048 576 B） |
| 收尾 | guest 目录 0 残留、宿主临时目录已删 |

> 注：`sha256sum` 不在 `shell_exec` 白名单内，guest 侧哈希改为「上传后再下载回宿主用 node 算 sha256 对比」的方式验证内容一致性。

### 2.3 界面实测（真实客户端 + 脚本化模型）

用 7B 本地模型时它把工具调用写成了普通文本（见「短板」），因此界面这一段改用**本地脚本化模型**（127.0.0.1:4010 的 stub 网关，只回一条 `fs_upload` 工具调用 + 一条收尾文案）驱动同一条产品链路（主进程 → 内核 → MCP → guest），链路与真实模型完全一致，只是「决策」被固定：

1. 会话发「把仓库里的 agentworld/app/aw-m01-ui.bin 传到虚拟机 /home/agent/aw-ui/uplift.bin」；
2. 审批弹窗文案：`上传 1 个文件（共 32 MB）到 guest → /home/agent/aw-ui/uplift.bin`；
3. 点「批准并执行」→ 进度条出现：`上传到 guest /home/agent/aw-ui/uplift.bin 0% · 0 B / 32 MB 第 1/1 个文件 · 上传中`；
4. 1.5s 后：`100% · 32 MB / 32 MB · 已完成`，工具卡片 `已上传 1 个文件，共 32 MB，用时 1.5s：- /home/agent/aw-ui/uplift.bin（32 MB）`；
5. guest 侧 `ls -l` 复核：`33554432` 字节（验完已删除）。

### 2.4 顺带修掉的审批缺口

核查中发现：审批标记 `approved` 原本是**模型可自填**的工具参数——模型可以直接传 `approved: true` 绕过弹窗（对 `shell_exec`/`browser_*`/`vm_destroy` 同样成立）。本轮把边界收到可信侧：`agent-core` 在调用工具前**丢弃模型自带的 `approved`**，只有用户点了「批准」才在重试时补上，并写一条 `approval_stripped` 审计记录。

---

## 三、已知短板（本轮未闭环）

1. **7B 本地模型对 `fs_upload` 的参数结构不给面子**：两次实测都把调用写成了普通文本（`{"fs_upload": {...}}`），而 `fs_read` 这类扁平参数的工具能正常走原生 tool_call。结论：这是模型能力问题，不是工具/服务端问题（脚本化模型的同链路验证已通过）。缓解方向：给传输工具补一个「扁平单文件」入口，或在提示里给更小的示例。
2. `shell_exec` 白名单没有 `sha256sum`/`md5sum`，guest 侧校验只能绕道（本轮用回环对比代替）。
3. 传输是**串行逐文件** rsync；批量 50 个文件时会慢一些（无并发）。
4. 进度粒度取决于 rsync 的上报节奏：本机回环下 120 MB 也只有 0→99→100 三跳（真机跨网会细一些）；没有做「按已写字节数」的自采样式进度。
5. `resume`（断点续传）和带宽限制未做；传输失败时不会自动重试。
