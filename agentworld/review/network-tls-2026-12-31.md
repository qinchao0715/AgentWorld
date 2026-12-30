# 本机 TLS 中间拦截与 HuggingFace 可达性诊断（2026-12-31）

> 结论先行：**这台机器当前没有活跃的 TLS 中间拦截**。`huggingface.co` 打不开是**网络层（TCP 443 超时）**问题，不是证书问题；证书库里那个 `CN=qinchao` 是**某个本地加速工具留下的残留根证书**（高置信度是 SteamTools/Watt Toolkit 这类「网络加速」功能生成，卸载后残留），**不要**为了 HF 去信任它。最省事的正确做法是走镜像 `HF_ENDPOINT=https://hf-mirror.com`（实测 200），或在需要时走代理。
>
> 诊断时间：2026-12-31 05:40–06:00（Asia/Shanghai）。全部为只读探测 + HEAD/1KB Range 请求，没有下载大文件。

---

## 1. 证据链（先排除，再定位）

### 1.1 系统代理：没有

```powershell
netsh winhttp show proxy            # Direct access (no proxy server).
Get-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings" |
  Select ProxyEnable, ProxyServer, AutoConfigURL     # ProxyEnable=0，ProxyServer/AutoConfigURL 为空
Get-ChildItem Env: | ? Name -match 'PROXY'           # 只有 PREVIEW_PROXY_ENABLED=false（与网络无关）
```

- `WinHttpAutoProxySvc` 在跑（系统默认行为），但没有 PAC 地址。
- 结论：**不是「配了 HTTP 代理」导致的**。

### 1.2 hosts：没有劫持

```powershell
Get-Content "$env:SystemRoot\System32\drivers\etc\hosts" | ? { $_ -and $_ -notmatch '^\s*#' }
```

- 输出为空（除注释外无任何条目）。

### 1.3 本地是否有 TLS 拦截器：没有

```powershell
Get-NetTCPConnection -State Listen | ? LocalPort -in 80,443,8080,8443,3128,8888   # 无结果
netsh interface portproxy show all                                                # 无规则
Get-Process | ? ProcessName -match 'zscaler|netskope|fortinet|forcepoint|kaspersky|huorong|360|clash|mihomo|v2ray|sing-box|mitm|fiddler|charles|proxifier|sangfor|atrust'
# 无结果
Get-CimInstance Win32_SystemDriver | ? Name -match 'wintun|tap|proxifier|wfp'       # 只有系统自带 wfplwfs / wintun（Tailscale 用）
Get-NetAdapter                                                                     # WLAN / WSL / Hyper-V / Tailscale，无 TUN 代理网卡
```

- 唯一「网络类」工具是 **Tailscale**（1.106.6，隧道网卡 Up）。Tailscale 是点对点 VPN，**不会**为普通 HTTPS 换发证书，也没有本地 443 监听。
- 结论：**没有本地 MITM 代理在跑**（没有进程、没有监听、没有 portproxy、没有 WFP 过滤驱动）。

### 1.4 证书库：有两个「不该在」的自签根证书

```powershell
Get-ChildItem Cert:\LocalMachine\Root, Cert:\CurrentUser\Root |
  ? { $_.Subject -notmatch 'Microsoft|DigiCert|GlobalSign|...' } |
  Select Subject, Issuer, NotBefore, Thumbprint
```

命中两条（LocalMachine 与 CurrentUser 都有，即同一证书装了两处）：

| Subject | NotBefore | NotAfter | 说明 |
| --- | --- | --- | --- |
| `CN=qinchao` | 2026-12-15 19:30 | **3026-04-17**（1000 年） | 自签根，**主题=当前 Windows 用户名** |
| `C=CN, O=BeyondDimension, OU=Technical Department, CN=SteamTools Certificate` | 2026-10-28 | — | SteamTools（BeyondDimension）自签根 |

`CN=qinchao` 的细节（`certutil -store Root <thumbprint>`）：

- 序列号 `3630475a…`，指纹 `B167E55E99455DA3ADED342CECD5348C8E646D4B`；
- 私钥容器 `5e6f954a-…`，Key Storage Provider = Microsoft Software KSP，但 certutil 报**找不到关联私钥**（导入后私钥被删/不可用）；
- 没有任何 EKU / BasicConstraints / KeyUsage 扩展（典型「工具一键生成的简易根证书」）。

**归属判断（证据 + 行业特征，属高置信推断而非铁证）**：

- 有效期 1000 年、`CN=<Windows 用户名>`、装进 Root——这正是 **SteamTools / Watt Toolkit 的「网络加速」功能**生成根证书的做法（它的加速靠本地 SNI 代理 + 自签证书实现）；
- 机器上同时残留 `SteamTools Certificate`（同厂商），时间线一致；
- 当前卸载列表与安装目录里**已找不到 SteamTools/Watt Toolkit**（`Get-ItemProperty Uninstall\*` 与 `Get-ChildItem $env:LOCALAPPDATA,$env:APPDATA | ? Name -match 'Steam|Watt'` 均为空）→ **软件卸载了，证书留了下来**。

### 1.5 现在还有没有「换证」？没有

用真实 TLS 连接看服务器证书链（Node `tls.connect` + `getPeerCertificate(true)`，不校验证书，只看谁签的）：

| 目标 | leaf issuer | 判读 |
| --- | --- | --- |
| `hf-mirror.com` | `Let's Encrypt YE2` → `ISRG Root X2/X1` | 真链，未被换证 |
| `www.baidu.com` | `GlobalSign RSA OV SSL CA 2018` → `GlobalSign Root CA - R3` | 真链，未被换证 |
| `huggingface.co` | — | TCP 超时，连不上，无 TLS 可言 |
| `cdn-lfs.huggingface.co` | — | TCP 超时 |

→ **当前没有中间人**。你之前看到的 `UNABLE_TO_VERIFY_LEAF_SIGNATURE` / `CRYPT_E_NO_REVOCATION_CHECK`，是**加速器启用期间**被换证的表现：

- 换证后 leaf 由 `CN=qinchao` 签发，而 **curl 自带 CA bundle 里没有它** → `UNABLE_TO_VERIFY_LEAF_SIGNATURE`；
- Windows schannel 栈还要求吊销检查，自签根没有 CRL/OCSP → `CRYPT_E_NO_REVOCATION_CHECK`，加 `--ssl-no-revoke` 就能过（这也解释了为什么当时加参数能 200）。

### 1.6 现在真正的障碍：TCP 被封 + DNS 被污染

```powershell
Resolve-DnsName huggingface.co -Type A
# 104.16.251.55（Cloudflare，正常）
# 同时返回 IPv6: 2a03:2880:f127:283:face:b00c:0:25de  ← 属于 Facebook 网段，明显是 DNS 污染
Test-NetConnection huggingface.co -Port 443 -InformationLevel Quiet   # False
curl.exe -sv --max-time 60 https://huggingface.co/api/models
# connect to 104.16.251.55 port 443 ... failed: Timed out（IPv6 同样 Timed out）
```

→ 与证书无关，是**网络层阻断**：TCP 443 直接超时（还伴随 DNS 返回异常 IPv6）。

---

## 2. 三条技术栈实测（同一目标）

测试目标：
- 接口：`https://hf-mirror.com/api/models?limit=1`（HF 镜像；`huggingface.co` 直连不可达，只作对照）
- 真实文件 HEAD：`https://hf-mirror.com/gpt2/resolve/main/config.json`（665 B）

| 栈 | 配置 | 结果 | 原因 |
| --- | --- | --- | --- |
| **curl** | 默认（Windows 自带 curl 8.x，schannel/OpenSSL 混合行为） | **200**（0.68 s） | 镜像链是 Let's Encrypt，系统根里有 ISRG |
| curl | `--ssl-no-revoke` | **200** | 关闭吊销检查；当前无自签换证，加不加都一样 |
| curl | `--cacert local-mitm-root-qinchao.pem` | **失败 exit 60**（certificate problem） | **`--cacert` 是「替换」不是「追加」**：只信任这一张自签根，自然验不过 Let's Encrypt —— 这条正好证明「补信任」不能乱用 |
| curl | 直连 `huggingface.co` | **exit 28 超时** | TCP 443 被封 |
| **Python 3.12** | `urllib` 默认 + `User-Agent: aw-diag/1.0` | **200**（858 B） | 不加 UA 会被镜像返回 **403**（这是镜像的 UA 过滤，不是证书问题，容易误判） |
| Python | `SSL_CERT_FILE=<残留根>.pem` | **仍 200**（未报证书错） | Windows 版 CPython 的 `ssl.create_default_context()` 走 **Windows 证书库**（`enum_certificates`），`SSL_CERT_FILE` 只体现在 `get_default_verify_paths()` 里，对这个路径**不生效** |
| Python | 直连 `huggingface.co` | **timed out** | 同 curl |
| **Node 22+** | 默认 `fetch` | **200** | Node 用自带 CA bundle |
| Node | `NODE_EXTRA_CA_CERTS=<残留根>.pem` | **仍 200** | **`NODE_EXTRA_CA_CERTS` 是「追加」**，不影响原有信任链 |
| Node | 直连 `huggingface.co` | **UND_ERR_CONNECT_TIMEOUT** | 同 curl |

补充（Python 侧证据）：

```text
# 不带 SSL_CERT_FILE
DefaultVerifyPaths(cafile=None, capath=None, openssl_cafile='C:\\Program Files\\Common Files\\SSL\\cert.pem', ...)
# 带 SSL_CERT_FILE=<pem>
DefaultVerifyPaths(cafile='...\\local-mitm-root-qinchao.pem', ...)   # 只是被记录，不改变 Windows 证书库行为
```

> 说明：本机 Python 没装 `requests` / `huggingface_hub`（`ModuleNotFoundError`），所以用标准库 `urllib` 做了等价验证。`requests` 的语义是：`REQUESTS_CA_BUNDLE` **替换** certifi 的 bundle（同样只能放合并后的完整 bundle），`huggingface_hub` 走 `requests`/`httpx`，规则一致；`HF_ENDPOINT` 环境变量对它们都生效。

---

## 3. 该怎么设置（最省事且正确）

### 3.1 结论：不要补信任那个残留根证书

- 它现在**没有被使用**（链是真链），补信任它不会让 HF 变通，只会**降低整机安全性**（任何拿到该私钥的人都能伪造任意站点）。
- 它甚至没有可用私钥（certutil 报找不到），补进各栈 bundle 只会制造「以为修好了」的假象。

### 3.2 让 HuggingFace 能用：走镜像（推荐）

```powershell
# 当前会话
$env:HF_ENDPOINT = "https://hf-mirror.com"

# 永久（用户级）
setx HF_ENDPOINT "https://hf-mirror.com"
```

- `huggingface_hub` / `transformers` / `datasets` 都认这个变量，`snapshot_download`、`from_pretrained` 全部改走镜像；
- 实测：`/api/models` 200（0.68 s）、`gpt2/resolve/main/config.json` HEAD 200（665 B）、11 GB 级文件支持 Range/206；
- 注意：**带 UA** 访问（Python 默认 UA 会被镜像 403），脚本里加上 `User-Agent` 或直接用 `huggingface_hub`（它自带 UA）。

### 3.3 如果确实需要「直连 + 换证」（例如重新启用加速器/公司网关）

那时才需要让三栈信任那张中间根，规则按「替换 vs 追加」区分：

| 栈 | 变量/参数 | 语义 | 正确做法 |
| --- | --- | --- | --- |
| curl | `--cacert` | **替换** | 生成合并 bundle：`cat 系统ca.pem 中间根.pem > combined.pem`，再 `--cacert combined.pem` |
| curl | `--ssl-no-revoke` | 关闭吊销检查 | 自签根没有 CRL 时可用；**只影响当前命令** |
| Python requests | `REQUESTS_CA_BUNDLE` | **替换** certifi | 指向**合并后**的 bundle；或 `--cert`/`verify=<bundle>` |
| Python（Windows urllib/ssl） | 无 | 用 Windows 证书库 | 把根证书装进「受信任的根证书颁发机构」即可（系统级），不要指望 `SSL_CERT_FILE` |
| Node | `NODE_EXTRA_CA_CERTS` | **追加** | 直接指向中间根即可，最省事 |

### 3.4 想清理残留证书（可选，需确认没有工具依赖）

```powershell
# 先确认没有需要它的软件，再删；删错了可以重新安装对应软件恢复
certutil -delstore Root B167E55E99455DA3ADED342CECD5348C8E646D4B   # CN=qinchao
certutil -delstore Root 91C78427702F1B5CACEE3EF6723391A9CF11E12E   # SteamTools Certificate
```

本轮**未执行删除**（不属于诊断必需动作，且可能与某些 Steam 相关工具联动）。

### 3.5 已导出到项目内（不入库）

| 文件 | 内容 |
| --- | --- |
| `agentworld/runtime/certs/local-mitm-root-qinchao.pem` | `CN=qinchao` 自签根（本次可疑对象） |
| `agentworld/runtime/certs/steamtools-root.pem` | `SteamTools Certificate` 自签根（同厂商线索） |

`agentworld/.gitignore` 已加 `runtime/certs/`，**这两个文件不会进仓库**（证书属于本机敏感物）。

---

## 4. OSWorld 需要的那批镜像：实测 HEAD / 体积 / 断点续传

法：`hf-mirror.com` 代理 HF 数据集 `xlangai/ubuntu_osworld`（官方 README 指定的 VM 快照来源），只做 HEAD 与 1 KB Range，不下载。

### 4.1 文件清单（`/api/datasets/xlangai/ubuntu_osworld`）

`Ubuntu-x86.zip`、`Ubuntu-arm.zip`、`Ubuntu.qcow2.zip`、`Ubuntu_claude.qcow2`、`Ubuntu_claude2.qcow2`、`aliyun_config.sh`、`README.md`

> 之前那次「镜像站 404」是因为用了不存在的文件名 `Ubuntu-22.04.zip`（404 内容只有 15 B），**不是镜像站不支持**。

### 4.2 体积与续传能力

| 文件 | 大小（字节） | 折合 | Accept-Ranges | Range 实测 |
| --- | --- | --- | --- | --- |
| `Ubuntu-x86.zip`（VMware/VirtualBox x86 快照） | 12,126,194,516 | 11.29 GiB | `bytes` | `206`，`Content-Range: bytes 0-1023/12126194516` |
| `Ubuntu.qcow2.zip`（qcow2，适合本机 libvirt 路线） | 12,273,896,463 | 11.43 GiB | `bytes` | 同（HEAD 已确认） |
| `Ubuntu-arm.zip` | 12,287,865,453 | 11.44 GiB | `bytes` | 同（HEAD 已确认） |
| `Ubuntu_claude.qcow2` | 23,733,469,184 | 22.10 GiB | `bytes` | 同（HEAD 已确认） |

**断点续传：支持**（服务器返回 `Accept-Ranges: bytes`，小文件与大文件都能 `206 Partial Content`）。

### 4.3 真要下载时的命令（本轮不执行）

```powershell
# 推荐：先只下 qcow2 版（与 libvirt 路线一致，11.4 GiB）
$env:HF_ENDPOINT = "https://hf-mirror.com"
curl.exe -L -C - --retry 5 --retry-delay 3 `
  -o "$env:USERPROFILE\Downloads\Ubuntu.qcow2.zip" `
  "https://hf-mirror.com/datasets/xlangai/ubuntu_osworld/resolve/main/Ubuntu.qcow2.zip"
```

- `-C -` 即断点续传（中断后重跑同一条命令即可接着下）；
- 磁盘要求：≥ 12 GiB 余量 + 解压后再 ~12 GiB；与「主 guest 5 GiB + 评测克隆」并存时建议串行；
- 校验：先 `curl.exe -sIL <url> | findstr /i content-length` 核对字节数，再决定是否下。

### 4.4 Docker 侧（`happysixd/osworld-docker`）

- `registry-1.docker.io` TCP 443：**不通**（与 HF 直连同类问题）；
- `~/.docker/daemon.json` 已配 3 个镜像站（`docker.m.daocloud.io`、`docker.1panel.live`、`docker.nju.edu.cn`）；
- 实测镜像站主机可达：`docker.m.daocloud.io` ✅、`docker.1ms.run` ✅；`dockerproxy.com` ❌、`hub-mirror.c.163.com` ❌；
- **Docker Desktop 当前未启动**（`docker version` 报找不到 `dockerDesktopLinuxEngine` 管道），所以「本地 359 MB 的 osworld 镜像还在不在」本轮无法核对，留待启动后再看；
- 直连 registry 的 manifest 探测通过镜像站会返回 `401`（需要 token 流程），属正常的镜像站鉴权，不代表不可用。

---

## 5. 可直接复现的命令清单

```powershell
# 1) 环境：代理/hosts
netsh winhttp show proxy
Get-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings" | Select ProxyEnable, ProxyServer, AutoConfigURL
Get-Content "$env:SystemRoot\System32\drivers\etc\hosts" | ? { $_ -and $_ -notmatch '^\s*#' }

# 2) 非主流根证书
Get-ChildItem Cert:\LocalMachine\Root | ? { $_.Subject -notmatch 'Microsoft|DigiCert|GlobalSign' } | Select Subject, NotBefore, NotAfter, Thumbprint

# 3) 真实证书链（Node，一眼看是不是被换证）
node -e "const t=require('node:tls').connect({host:'hf-mirror.com',port:443,servername:'hf-mirror.com',rejectUnauthorized:false},()=>{const c=t.getPeerCertificate();console.log(c.issuer);t.end()})"

# 4) 三栈连通性
curl.exe -s -o NUL -w "curl %{http_code}`n" https://hf-mirror.com/api/models?limit=1
python -c "import urllib.request as u;r=u.urlopen(u.Request('https://hf-mirror.com/api/models?limit=1',headers={'User-Agent':'diag/1'}),timeout=25);print('python',r.status)"
node -e "fetch('https://hf-mirror.com/api/models?limit=1').then(r=>console.log('node',r.status)).catch(e=>console.log('node ERR',e.cause?.code))"

# 5) 镜像体积与续传（HEAD + 1KB Range，不下载）
curl.exe -sIL --http1.1 https://hf-mirror.com/datasets/xlangai/ubuntu_osworld/resolve/main/Ubuntu.qcow2.zip | findstr /i "HTTP/ content-length accept-ranges x-linked-size"
curl.exe -sL -r 0-1023 -o NUL -D - https://hf-mirror.com/datasets/xlangai/ubuntu_osworld/resolve/main/Ubuntu.qcow2.zip | findstr /i "HTTP/ content-range"
```

---

## 6. 未决与限制

1. `CN=qinchao` 的**具体生成程序**没有安装日志直接佐证（软件已卸载）；结论基于「1000 年有效期 + CN=用户名 + 同厂商 SteamTools 证书并存」的高置信推断。
2. 本机 Python 未装 `requests`/`huggingface_hub`，Python 栈用 `urllib` 做等价验证；`requests` 的 `REQUESTS_CA_BUNDLE` 语义按官方行为说明，未在本机实测。
3. Docker Desktop 未启动，`happysixd/osworld-docker` 的本地镜像与拉取链路未复核（直连 registry 确实不通，镜像站配置存在且主机可达）。
4. `huggingface.co` 与 `cdn-lfs.huggingface.co` 的 TCP 封锁属于网络环境问题，本机层面**无法靠证书或代理设置修复**，只能走镜像或代理。
