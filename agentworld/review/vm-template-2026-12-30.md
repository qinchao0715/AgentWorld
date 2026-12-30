# VM 模板 / 克隆 / 销毁 / 快照 链路 —— 只读审查报告

> 归档说明：本报告按《决策记录》§0.1 的规矩存放（`agentworld/review/<主题>-<日期>.md`）。
> 原文件为 `agentworld/runtime/vm-template/REVIEW.md`，2026-12-30 07:58 迁至此路径；内容未改。
> 条目编号（P0-1…P3-16）在《决策记录》§20 中被引用，编号保持不变。

- **审查时间**：2026-12-30
- **审查对象**：`agentworld/runtime/vm-template/`（当前为未提交状态，无对应 commit，故按工作区完整文件内容审查）
- **审查方式**：只读静态审查。未修改任何文件，未执行 git 写操作，未运行动摇环境的 libvirt 命令。
- **基线对照**：`agentworld/runtime/libvirt/agentworld-guest.xml`、`决策记录.md`（17.1–17.4）、`完工文档.md`（批次 H）
- **约定**：每条标注 **判定明确**（可从代码/仓库内证据直接推出）或 **推测**（依赖 libvirt/环境行为，需实测确认）。

## 严重度说明

| 级别 | 含义 |
| --- | --- |
| P0 | 会导致数据损坏或整个环境不可用 |
| P1 | 会导致数据丢失、任务隔离失效，或让克隆链路在异常路径上不可恢复 |
| P2 | 会让故障被掩盖、误导排查，或留下隐性损坏面 |
| P3 | 健壮性、可维护性、可移植性问题 |

## 文件清单

| 文件 | 作用 |
| --- | --- |
| `lib.sh` | 路径/身份常量、ssh、关机等待、IP 与 MAC 分配 |
| `make-golden.sh` | 一次性把主 guest 盘改为只读模板 + 主 guest 换 overlay |
| `clone-vm.sh` | 从模板克隆任务 VM（overlay + 独立身份 + 静态 IP） |
| `destroy-vm.sh` | 销毁克隆（destroy + undefine + 删盘与种子） |
| `snapshot.sh` | qcow2 内部快照的 create/list/revert/delete |
| `selftest.sh` | 模板/克隆链路自检 |
| `domain-template.xml` | 克隆域定义模板 |

---

# P0

## 1. `destroy-vm.sh` 不校验目标身份，可以直接销毁主 guest

- **文件**：`destroy-vm.sh` L8–L18
- **判定**：明确
- **问题**：脚本只做「名称正则合法」+「`virsh dominfo` 存在」两条检查，随后无条件 `virsh destroy` → `undefine --nvram`。它不检查目标是否为自己创建的克隆（没有比对磁盘/种子路径是否等于 `aw-task-$NAME` / `aw-seed-$NAME`），也没有排除 `$MAIN_DOMAIN`（`lib.sh` 里定义了该常量却未使用）。
- **触发条件**：`sudo bash destroy-vm.sh agentworld-guest`（误输入，或按 `virsh list --all` 批量清理时把非克隆域一并带上）。
- **影响**：主 guest 被硬关机并 `undefine --nvram`，`agentworld-guest` 域定义与 NVRAM 立即消失 → 整个执行环境不可用；`aw-guest.qcow2` 仅因 `rm -f aw-task-agentworld-guest.qcow2` 未命中而侥幸保留（可重建域，但 NVRAM/UEFI 变量已丢）。同样地，任何别的域（如将来导入的 OSWorld 域）都会被销毁。
- **建议修法**：加白名单护栏：
  1. `[ "$NAME" = "$MAIN_DOMAIN" ] && die`；
  2. 用 `virsh domblklist "$NAME" --details` 断言磁盘必须命中 `$IMGDIR/aw-task-$NAME.qcow2`，否则拒绝销毁；
  3. 增加 `--dry-run` 与显式确认参数（如 `--yes`）。

## 2. `wait_domain_off` 把「域不存在」当成「已关机」，导致 make-golden 可以动运行中的盘

- **文件**：`lib.sh` L28–L38，配合 `make-golden.sh` L11–L21
- **判定**：明确
- **问题**：`st=$(virsh domstate ... 2>/dev/null)` 对不存在的域输出为空，L32 的 `[ -z "$st" ] && st="shut off"` 直接返回成功。而 `virsh shutdown` 的失败在 `make-golden.sh` L12 被 `|| true` 吞掉。两者叠加 = **在完全没有确认关机的情况下打印「已关机」并继续 `mv`**。
- **触发条件**：`MAIN_DOMAIN` 与真实域名字不一致（改名、拼写错、`LIBVIRT_DEFAULT_URI` 指向别的连接），而仍有 QEMU 进程持有 `aw-guest.qcow2`；或 virsh 因权限/连接问题整体失败（`require_root` 只查 `id -u`，不查 virsh 可用性）。
- **影响**：对一个正被 QEMU 写入的 qcow2 执行 `mv` + `chmod 444`，随后建 overlay、`virsh start` 失败。运行中的 QEMU 继续往被改名的 inode 写入，模板盘内容与内存状态错位，`aw-golden.qcow2` 可能已是半写入/损坏状态 → 后续所有克隆都基于坏模板。这是最难恢复的一类损坏。
- **建议修法**：
  1. `wait_domain_off` 严格区分「查不到域」与「shut off」：查不到就 `die`，而不是当成关机；
  2. `make-golden.sh` 在 `mv` 前用 `virsh domblklist "$MAIN_DOMAIN" --details` 断言该域确实以 `$IMGDIR/aw-guest.qcow2` 为唯一可写磁盘；
  3. 用 `lsof`/`fuser` 或 `qemu-img info`（不带 `-U`）确认无进程占用后再改名。

---

# P1

## 3. `make-golden.sh` 的 `mv` 之后没有回滚路径，失败即主 guest 变砖

- **文件**：`make-golden.sh` L20–L28
- **判定**：明确
- **问题**：L21 `mv` 之后、L26 `qemu-img create` 成功之前，任何失败（`qemu-img` 报错、`chown` 因组不存在失败、磁盘满、Ctrl-C）都会让 `aw-guest.qcow2` 从域定义路径上消失，脚本 `set -e` 直接退出且不回滚 `mv`。
- **触发条件**：`libvirt-qemu:kvm` 组名不匹配（见第 16 条）、`$IMGDIR` 空间不足、中途中断。
- **影响**：主 guest 定义指向不存在的盘 → 无法启动；唯一完整数据在 `aw-golden.qcow2`（已被赋予模板语义、444）。手工恢复需把文件 `mv` 回来，但只要此时有人跑过 `clone-vm.sh` 建立 overlay，链就断了。表现为「环境不可用 + 需要人工判断」。
- **建议修法**：`trap` 记录阶段变量，失败时反向 `mv`；或改成两阶段：先复制出 golden 并校验（`qemu-img check` / `compare`）通过后再删原位（make-golden 只跑一次，一次性全量拷贝可接受）。

## 4. 静态 IP 段与 libvirt DHCP 池重叠，且 `pick_ip` 用 ICMP 判空 → IP 冲突

- **文件**：`lib.sh` L75–L85、`clone-vm.sh` L18–L20、`clone-vm.sh` L59–L70
- **判定**：机制明确；DHCP 池范围部分为推测（高可信）
- **问题**：
  1. **（推测，高可信）** 克隆写死 `192.168.122.101-199`，而 `决策记录.md` L182 记载 `.50` 是靠 `virsh net-update default add ip-dhcp-host` 做**租约保留**拿到的——说明 default 网络的 DHCP 池覆盖了 `.50`；libvirt default 模板的池为 `192.168.122.2–254`，即 `.101–199` 也在池内。克隆的 netplan 生效前（首次引导早期、或回滚到 cloud-init 之前的状态）会先发 DHCP 请求，dnsmasq 完全可能把 `.101` 租给某台机器，与另一台克隆的静态地址撞车。
  2. **（明确）** `pick_ip` 只靠 `ping -c1` 判「空」。**关机的 VM 不回 ICMP**，其地址被视作空闲。两个现实时序必然出问题：`snapshot.sh revert` 的离线回滚窗口（实测关机 4 秒 + 启动到 SSH 就绪 50 秒，见 `完工文档.md` L152），以及第 6 条遗留的「已定义但未运行/启动失败」的克隆，都会被新克隆抢走 IP。
- **触发条件**：并发或串行克隆时序重叠；或对一台正在回滚的克隆再起新克隆。
- **影响**：两台 VM 同 IP → ARP 争抢、SSH 随机连到错误机器、agent 把命令执行到**别人的沙箱**里（在「任务隔离」语义下是最严重的污染形式）；`.50` 之外的地址没有 MAC 保留，重启不会自愈。
- **建议修法**：
  1. 把 default 网络的 DHCP 池收缩到 `.60-.99`（`virsh net-update default delete ip-dhcp-range` + `add`），把 `.101-.199` 真正划为静态区；
  2. `pick_ip` 改为三重判定：`virsh net-dhcp-leases` + 遍历 `virsh list --all` 中所有域的静态地址 + `$IMGDIR/alloc/<ip>` 占位文件，而不是 ping。

## 5. 并发克隆没有任何锁或分配表，命名/MAC/IP 都可能撞

- **文件**：`lib.sh` L75–L89、`clone-vm.sh` L13–L25
- **判定**：明确
- **问题**：`pick_ip` 是「ping 不到 → 用」的 TOCTOU：两台并发克隆在对方还没启动时都会认为 `.101` 空闲；`rand_mac` 纯随机、不与已定义域比对、无重试；同名检查 `virsh dominfo` 与后续 `virsh define` 之间存在窗口（两个同名任务同时进入时，一个 `define` 失败并留下垃圾，见第 6 条）。
- **触发条件**：两个 agent 任务同时申请克隆（正是「秒级克隆」要支撑的场景）。
- **影响**：重复 MAC 在同一 virbr0 上引起 MAC 学习震荡/流量黑洞；重复 IP 见第 4 条；同名竞态留下半成品。
- **建议修法**：用 `flock -n $IMGDIR/clone.lock` 包住「选 IP → 建盘 → define」整段；MAC 改为确定性派生（如 `52:54:00:` + `sha1(NAME)` 后 3 字节）并检查冲突，天然幂等且可复算。

## 6. `clone-vm.sh` 失败后没有清理，也不幂等 → 孤儿盘/孤儿域，且其 IP 会被再次分配

- **文件**：`clone-vm.sh` L27–L33、`clone-vm.sh` L88–L100
- **判定**：明确
- **问题**：L28 建盘、L71 生成 seed 之后，直到 L89 `define` / L91 `start` / L93 `wait_ssh`，任何一步失败都只是 `die`，既不 `undefine` 已定义的域，也不删盘与 ISO。而 L24–L25 的存在性检查让**重跑直接失败**，只能人工清理。
- **触发条件**：虚拟机启动失败；cloud-init 配置问题导致 420 秒 SSH 超时（L99）；`$SSH_KEY.pub` 缺失（L33 `cat` 失败，前置只校验了私钥）；宿主磁盘满。
- **影响**：
  1. 每次失败泄漏一个 16 MB–4.4 GB 的盘 + 一个 seed ISO；
  2. 更麻烦的是留下一个**已定义、可能仍在运行**的域，它占着 `.101`，而 `pick_ip` 可能认为该地址空闲（尚未起网 / ICMP 被挡）→ 新克隆再次拿到 `.101`，直接进入第 4 条的冲突；
  3. 人工清理容易 `rm` 错盘。
- **建议修法**：`trap 'cleanup' EXIT` 统一回收（未成功的克隆：`undefine --nvram` + 删盘与 ISO + 释放 IP）；提供 `--force`/`--reuse` 让脚本能接管既有残留；`die` 时打印明确的清理命令。

## 7. 销毁是硬关机 + 直接删盘，没有任何确认或导出机会

- **文件**：`destroy-vm.sh` L13–L18
- **判定**：明确
- **问题**：`virsh destroy`（不是 `shutdown`）立即断电，随后 `rm -f` 覆盖盘。既无「先优雅关机、超时再降级」的路径，也无「任务产物是否已导出」的前置检查，删盘不是可选项。
- **触发条件**：克隆里仍有未落盘的写（桌面应用、数据库、编辑器缓存）时执行销毁；或 agent 任务进行中被上层清理逻辑调用。
- **影响**：guest 内未 `fsync` 的数据直接丢失；ext4 可能出现日志恢复不完整；覆盖盘一删，任务现场（截图、中间产物）不可恢复。这是整条链路上**唯一的不可逆数据丢失点**。
- **建议修法**：先 `virsh shutdown` + `wait_domain_off`（复用 `lib.sh`，但要先修第 2 条），超时才 `destroy`；销毁前默认把任务目录 `rsync` 到宿主归档目录，或要求显式 `--purge` 才删盘；无 `--purge` 时只 `undefine` 并打印盘路径。

---

# P2

## 8. `snapshot.sh revert`：快照名写错会先把 VM 关机，再失败退出

- **文件**：`snapshot.sh` L29–L47
- **判定**：明确
- **问题**：L32 `virsh snapshot-info ... 2>/dev/null` 失败时 `snap_state` 为空 → L34 的 `[ "" != "disk-snapshot" ]` 为真 → 尝试 `--running` 回滚（失败）→ 落入 `else` 分支 → L38 **优雅关机** → L43 `snapshot-revert` 因快照不存在失败 → `set -e` 退出，**VM 停在关机状态且无任何恢复动作**。
- **触发条件**：`snapshot.sh task-a revert snpa1`（拼写错），或快照已被 delete。
- **影响**：用户虚拟机被莫名关掉；自动化流程后续步骤全部超时，日志里只看到「离线回滚：优雅关机 / 快照状态：unknown」。
- **建议修法**：`case` 之前先 `virsh snapshot-info "$DOM" "$SNAP" >/dev/null || die "快照不存在"`；`else` 分支失败时把域重新 `start` 回去。

## 9. `snapshot.sh revert` 没有安全快照与事后可用性校验

- **文件**：`snapshot.sh` L29–L47
- **判定**：明确（结合 `决策记录.md` L490 的实测结论）
- **问题**：
  1. 回滚会**不可逆地**丢弃当前磁盘状态，脚本既不提示也不先打一个 `pre-revert-<时间戳>` 快照；
  2. 回滚成功后只打印 `virsh domstate`，**不等 SSH**。项目自己实测过「`--running` 回滚返回成功但 `No route to host`」（批次 H-7）。现在虽靠 `disk-snapshot` 判定把这类情况导去离线分支，但离线分支 `virsh start` 之后同样不等网络，实测要 50 秒才 SSH 就绪，调用方按「回滚完成」立刻执行必然失败。
- **触发条件**：任何 revert；以及自动化在 revert 返回后立即发 SSH 命令。
- **影响**：任务现场被误回滚后无法找回；上层把「回滚成功」当成「环境可用」，后续命令全部失败，或落到旧状态上产生矛盾副作用。
- **建议修法**：revert 前默认创建 `pre-revert-*` 快照（提供 `--no-backup` 关闭）；revert 结束后 `wait_ssh`（超时即 `die` 并非 0 退出），或至少返回明确的「需要等待 SSH」状态码。

## 10. `snapshot.sh create` 吞掉真实错误；`disk-snapshot` 语义与「运行态回滚」分支误导

- **文件**：`snapshot.sh` L15–L25
- **判定**：明确
- **问题**：L17 把 stderr 全部丢弃，只按成功/失败二分，日志固定说「含内存创建失败」。但本机是 UEFI(pflash)，libvirt 对 pflash 域**必然**拒绝含内存快照（H-6 实测），所以该路径是常态，日志会稳定地把「设计使然」报成「失败」。同时 L34 的 `snap_state != "disk-snapshot"` 分支对这批 VM 基本是死代码——一旦将来去掉 pflash，它会真的走到「`--running` 回滚」这个已被实测证明会让网络失联的分支。
- **触发条件**：每次 create。
- **影响**：误导排查方向；未来固件/Secure Boot 配置变化后静默退回已知有缺陷的回滚方式。
- **建议修法**：显式探测（`virsh capabilities` 判断 pflash）并区分错误文本；create 时把「本快照仅磁盘、回滚必须离线」写进快照 description，revert 时读描述决定路径，而不是靠 State 猜。

## 11. 销毁在「有快照元数据」时会半途失败；nvram 兜底路径留下残留

- **文件**：`destroy-vm.sh` L15–L17、`domain-template.xml` L13
- **判定**：问题一推测（中高可信，未实测）；问题二明确
- **问题**：
  1. **（推测）** libvirt 对带 snapshot 元数据的域执行 `undefine` 会要求 `--snapshots-metadata`，否则报错。脚本两次 `undefine` 都不带该参数 → 拍过快照的克隆会连续失败两次并 `die`，此时域仍在、盘还在。
  2. **（明确）** `--nvram` 失败时回退到不带 `--nvram` 的 `undefine`，若这次成功，`/var/lib/libvirt/qemu/nvram/@NAME@_VARS.fd` 会**残留**。nvram 路径由名字派生，之后用同名再克隆会复用旧 NVRAM（启动项、Secure Boot 状态都属于上一个实例），可能出现「新克隆启动到旧启动项」或直接引导失败。
- **触发条件**：先 `snapshot.sh create` 再 `destroy-vm.sh`；或 libvirt 版本不支持 `--nvram`。
- **影响**：销毁流程部分失败留下垃圾；同名复用时隐性继承旧固件状态。
- **建议修法**：改用 `undefine --nvram --snapshots-metadata`（不支持则先探测 `virsh undefine --help` 的关键字再降级）；两条路径都执行后检查并删除 `nvram/@NAME@_VARS.fd`，失败即 `die` 而非静默继续。

## 12. 模板的「误写保护」只有 mode 444，且自检不判定内容变化

- **文件**：`make-golden.sh` L22–L23、`selftest.sh` L39–L48
- **判定**：明确
- **问题**：`chown root:root` + `chmod 444` 只能挡住非 root 的普通写入；root 写入、`qemu-img -U` 强制写、误 `qemu-img convert ... aw-golden.qcow2` 自覆盖都能改写模板。而 `selftest.sh` 只 `stat` mode 并**打印** mtime/size，没有任何 `bad()` 断言，也没有基准校验和。模板被改坏后，自检照样输出 `SELFTEST: PASS`。
- **触发条件**：任何以 root 运行的工具误操作指向 `$GOLDEN`。
- **影响**：模板是所有克隆的唯一上游。一旦被静默篡改或损坏，故障会在**后续**所有克隆上以「随机启动失败 / 文件系统错误」的形式出现，且很难回溯到模板。这是本链路影响面最大的隐性损坏。
- **建议修法**：`chattr +i`（或在 AppArmor/SELinux 层做只读约束）；制作时记录 `sha256` 到 `$IMGDIR/aw-golden.sha256`；`selftest.sh` 改为比对校验和并 `bad()`；`clone-vm.sh` 建 overlay 前可选做一次校验。

## 13. make-golden 会强制 destroy，把脏文件系统固化成模板

- **文件**：`make-golden.sh` L11–L23
- **判定**：明确
- **问题**：优雅关机超时（120 s）后直接 `virsh destroy`，随后立刻 `mv` 成模板。没有任何「关机是否干净」的判据（guest 内 systemd 状态、`fsck -n`、`qemu-img check`）。
- **触发条件**：guest 内有卡住的进程（GNOME 会话很常见）、弹窗等待确认关机、guest agent 无响应。
- **影响**：模板盘内可能是未 clean-unmount 的 ext4；此后每台克隆首次启动都要走日志恢复，运气差会出现目录损坏——而现场已被销毁（`aw-guest.qcow2` 已改名），无从对比。
- **建议修法**：destroy 前先尝试 `virsh domfsfreeze`；强制关机后明确警告并要求 `--force`；`mv` 之前对镜像跑 `qemu-img check`。

## 14. 每台克隆都带明文口令 + `ssh_pwauth: true` + NOPASSWD，seed ISO 常驻

- **文件**：`clone-vm.sh` L38–L58、`clone-vm.sh` L71–L73
- **判定**：明确
- **问题**：`plain_text_passwd: "agentworld"` 写进 user-data，`ssh_pwauth: true`，`sudo: ALL=(ALL) NOPASSWD:ALL`；seed ISO 以 `660 root:libvirt-qemu` 常驻 `$IMGDIR` 直到销毁。golden 本身还继承了主 guest 的 `/home/agent`、authorized_keys、GNOME 配置。
- **触发条件**：任意克隆在任务期间被访问；或镜像目录被同组进程/备份带走。
- **影响**：口令与内网拓扑在每台任务 VM 里复制一份；一旦 agent 任务具备「读取并外发文件」的能力，这些就是现成的横向移动材料。与仓库既定的「密钥仅存本地」原则不一致。
- **建议修法**：克隆默认只放公钥、`ssh_pwauth: false`（确需口令时由参数显式开启并随机生成）；用后 `cloud-init clean` 并 `virsh change-media --eject` 卸载 seed；sudo 权限按任务收紧。

---

# P3

## 15. `selftest.sh` 硬编码假设，健康环境下也会报 FAIL

- **文件**：`selftest.sh` L10–L12、`selftest.sh` L33–L37
- **判定**：明确
- **问题**：写死 `task-a=.101` / `task-b=.102`，但 IP 由 `pick_ip` 动态分配、克隆用完即销毁。按 `完工文档.md` L149 的流程销毁后，自检必然在「域 running」和身份段全线 FAIL。此外它在 guest 里 `touch` 探针文件却不清理（并非只读自检），且对「身份唯一性」只**打印**不比较，唯一真正的断言是隔离与 `mode=444`。
- **触发条件**：按标准流程跑完一轮克隆→销毁后再执行 selftest。
- **影响**：自检结果不可信——真故障与「测试前提不成立」混在一起；探针文件残留污染下一轮隔离判断（同名文件已存在时 `touch` 仍返回 0，会假 PASS）。
- **建议修法**：从 `virsh list --all` + `virsh domifaddr`/`net-dhcp-leases` 动态发现克隆；探针用随机文件名并在 `trap` 中删除；machine-id/hostname 做集合去重判定，重复才 `bad`。

## 16. 参数与前置条件缺校验（低危，但都以「脏退出」收场）

- **文件**：`clone-vm.sh` L11、`clone-vm.sh` L77–L86、`lib.sh` L5、`domain-template.xml` L36–L40
- **判定**：明确
- **问题清单**：
  1. `MEM` 无数字校验：`clone-vm.sh x 1.1.1.1 abc` 会在 `$((MEM * 1024))` 处算术报错退出，而此前盘与 ISO 已建（触发第 6 条）；`MEM`/`AW_CLONE_VCPUS` 被 `sed` 直接拼进 XML（仅 root 可触发，属注入面而非现实威胁）。
  2. 只校验 `$SSH_KEY` 存在，未校验 `$SSH_KEY.pub`（L33 `cat` 失败 → 脏退出）。
  3. `$IMGDIR` 从未 `mkdir -p`，也不校验权限/属组；`libvirt-qemu:kvm`（L27、L29）是 Debian/Ubuntu 专有命名，RHEL 系为 `qemu:qemu`，届时 `chown` 失败会触发第 3 条链路。
  4. `NET=default`（`lib.sh` L9）定义了未使用；`SSH_OPTS` 无 `ServerAliveInterval/ServerAliveCountMax`，`ssh_retry` 里的 `cloud-init status --wait` 可无限期挂住（只有连接超时，没有会话超时）→ 克隆流程卡死。
  5. `pick_ip` 在无空闲地址时要跑满 99 次 1 秒 ping 才返回失败（最坏 99 s 阻塞），且依赖宿主机安装 `ping`。
  6. `domain-template.xml` 磁盘 driver 没有 `discard='unmap'`：guest 内删文件不会回缩 overlay，克隆盘只增不减，长期运行会耗尽宿主空间（直接影响「秒级克隆」的经济性）。
  7. 与主 guest 域定义相比，模板缺 `<resource><partition>/machine</partition>`（主域用 `machine.slice`）。**推测**：若后续对 `machine.slice` 施加 CPU/内存限额，克隆会落在默认 slice 中**逃逸**这些限制。
- **建议修法**：`require_root` 同时校验 `virsh` 可用与 URI；所有入参做正则/数值校验；`mkdir -p` + `chown` 容错；`SSH_OPTS` 加 `-o ServerAliveInterval=15 -o ServerAliveCountMax=4`，并给 `cloud-init status --wait` 套 `timeout`；磁盘 driver 加 `discard='unmap'`。

---

# 确认没问题的点（避免误判）

| 检查项 | 结论 | 依据 |
| --- | --- | --- |
| sed 模板替换注入 | 无风险 | `NAME` 被 `^[a-z0-9][a-z0-9-]{0,30}$` 限死，`DISK/SEED` 由其派生，`MAC` 为十六进制，`\|` 作分隔符（`clone-vm.sh` L13） |
| VNC 端口冲突 | 无风险 | 模板用 `port='-1' autoport='yes'`，主域固定 5901（`agentworld-guest.xml` L205） |
| backing 链方向 | 正确 | `-F qcow2` 显式声明 backing 格式；只读 backing 符合 overlay 语义；`qemu-img info -U` 在域运行时避免抢锁，用法正确 |
| `<os firmware='efi'>` 与显式 `<loader>/<nvram>` 并存 | 不是缺陷 | 模板与主域定义写法**完全一致**，而主域在真机上是跑起来的（批次 H 实测），本机 libvirt 12.0 下成立 |
| `pc-q35-10.2` 硬编码机器类型 | 环境耦合，非缺陷 | 与 qemu `1:10.2.1` 匹配；但宿主 QEMU 版本一旦漂移，`virsh define` 会直接失败，需锁定版本 |

---

# 修复优先级

1. **第 1、2 条**（销毁护栏 + 关机判定）——「一次性毁掉环境」的两个入口，改动量都在 10 行以内。
2. **第 7 条**（销毁改优雅关机 + 默认归档）——唯一的不可逆数据丢失点。
3. **第 4、5 条**（IP 规划 + `flock`）——决定「并发克隆」这个卖点能否真正使用。
4. **第 3、6 条**（失败回滚与清理）——把「脏退出」变成可自动恢复。
5. **第 8–14 条**（快照安全网、模板完整性、凭据收敛）——按 P2 顺序。
6. **第 15、16 条**（自检可信度、参数校验、盘回收）——随迭代顺手修。
