// 任务虚拟机（libvirt 域）宿主侧操作：MCP 的 vm_* 工具与 Electron 的虚拟机页签共用这一份实现。
// 设计要点：
// 1) 工具面只做参数校验，镜像/IP/MAC/归档等真正护栏全部留在 runtime/vm-template/*.sh；
// 2) 所有脚本经 stdin 传入 WSL（wsl.exe 会再解析一次命令行，拼 argv 会吃掉引号与 $）；
// 3) 身份护栏：只允许操作「唯一磁盘落在 aw-task-<名称>.*」的域，主 guest 与模板盘一律拒绝。
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))

export const MAIN_DOMAIN = 'agentworld-guest'
export const VM_NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/
export const VM_IMG_DIR = '/var/lib/libvirt/images/agentworld'
export const SHOT_DIR = join(HERE, '..', 'logs', 'vm-shots')

const WSL_DISTRO = process.env.AW_WSL_DISTRO ?? 'Ubuntu'
const SUDO_PW = process.env.AW_SUDO_PW ?? '1234'
const REPO_ROOT = process.env.AW_REPO_ROOT ?? join(HERE, '..', '..')

/** Windows 绝对路径 → WSL 路径（/mnt/c/...），非盘符路径原样转正斜杠 */
export function toWslPath(p) {
  const abs = resolve(p)
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(abs)
  return m ? `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}` : abs.replace(/\\/g, '/')
}

export const VM_TPL_WSL = process.env.AW_VM_TEMPLATE_DIR ?? toWslPath(join(REPO_ROOT, 'agentworld', 'runtime', 'vm-template'))

/** guest/宿主脚本里的 POSIX 单引号转义 */
function q(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/** 在 WSL 宿主内执行 bash 脚本（stdin 传入），返回 {code, stdout, stderr, timedOut} */
export function runOnHost(script, timeoutMs = 60000) {
  return new Promise((done) => {
    const child = spawn('wsl.exe', ['-d', WSL_DISTRO, '--', 'bash', '-l', '-s'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false

    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)

    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8')
    })
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8')
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      done({ code: -1, stdout, stderr: `${stderr}\nspawn 失败: ${err.message}`, timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      done({ code, stdout, stderr, timedOut })
    })

    child.stdin.end(script, 'utf8')
  })
}

/** 以 root 执行脚本：口令与脚本一起经 stdin 交给 sudo -S，不出现在进程参数里 */
export function runOnHostRoot(script, timeoutMs) {
  const mark = `AW_ROOT_${process.pid}_${Date.now()}`
  const wrapper = [`{ printf '%s\\n' ${q(SUDO_PW)}; cat <<'${mark}'`, script, mark, "} | sudo -S -p '' bash -s"].join('\n')
  return runOnHost(wrapper, timeoutMs)
}

export function assertVmName(name) {
  if (name === MAIN_DOMAIN) throw new Error(`拒绝操作主 guest（${MAIN_DOMAIN}）`)
  if (!VM_NAME_RE.test(String(name))) throw new Error(`非法名称 "${name}"：只允许小写字母/数字/连字符，1-31 位`)
}

/** 身份护栏（与 destroy-vm.sh 同口径）：域存在，且唯一磁盘属于本工具命名空间 */
export function vmGuardPrelude(name) {
  return [
    `NAME=${q(name)}`,
    `if [ "$NAME" = ${q(MAIN_DOMAIN)} ]; then echo "__AW_DENY_MAIN__"; exit 40; fi`,
    `virsh dominfo "$NAME" >/dev/null 2>&1 || { echo "__AW_NO_DOMAIN__"; exit 41; }`,
    `DISK=$(virsh domblklist "$NAME" --details 2>/dev/null | awk 'NR>2 && $2=="disk" && $4!="-" {print $4}' | grep -v '\\.iso$' | head -1)`,
    `case "$DISK" in ${VM_IMG_DIR}/aw-task-"$NAME".*) : ;; *) echo "__AW_NOT_MANAGED__ $DISK"; exit 42 ;; esac`
  ].join('\n')
}

/** 把护栏退出码翻译成拒绝原因；不是护栏错误时返回 null */
export function vmGuardError(r) {
  if (r.code === 40) return `拒绝操作主 guest（${MAIN_DOMAIN}）`
  if (r.code === 41) return '任务 VM 不存在'
  if (r.code === 42) {
    const disk = (r.stdout.match(/__AW_NOT_MANAGED__ (\S*)/) ?? [])[1] ?? '未知'
    return `该域的唯一磁盘是 ${disk}，不属于 aw-task-* 命名空间，拒绝操作`
  }
  return null
}

// ---- PPM(P6) → PNG：libvirt 新版本直接给 PNG，老版本给 PPM；在宿主转码，不依赖 imagemagick ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

/** @returns {Buffer|null} 不是 P6 或 maxval≠255 时返回 null */
export function ppmToPng(buf) {
  let pos = 0
  const tokens = []
  while (tokens.length < 4 && pos < buf.length) {
    const ch = buf[pos]
    if (ch === 0x23) {
      while (pos < buf.length && buf[pos] !== 0x0a) pos++
      continue
    }
    if (ch === 0x20 || ch === 0x0a || ch === 0x0d || ch === 0x09) {
      pos++
      continue
    }
    const start = pos
    while (pos < buf.length && ![0x20, 0x0a, 0x0d, 0x09].includes(buf[pos])) pos++
    tokens.push(buf.toString('ascii', start, pos))
  }
  pos++ // 头部与像素数据之间恰好一个空白

  const [magic, w, h, maxv] = [tokens[0], Number(tokens[1]), Number(tokens[2]), Number(tokens[3])]
  if (magic !== 'P6' || !w || !h || maxv !== 255) return null
  if (buf.length - pos < w * h * 3) return null

  const stride = w * 3
  const raw = Buffer.alloc((stride + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0 // filter: none
    buf.copy(raw, y * (stride + 1) + 1, pos + y * stride, pos + (y + 1) * stride)
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type: truecolor
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

/** PNG 尺寸（IHDR 固定位置）；不是 PNG 时返回 null */
export function pngSize(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

const tailLines = (text, n = 8) =>
  text
    .trim()
    .split('\n')
    .slice(-n)
    .join('\n')

// ---- 具体动作（供 MCP 工具与 Electron IPC 调用）----

export async function listVms() {
  const script = [
    'for d in $(virsh list --all --name 2>/dev/null | sed "/^$/d"); do',
    '  st=$(virsh domstate "$d" 2>/dev/null | head -1)',
    '  [ -z "$st" ] && st=unknown',
    '  ip=$(virsh domifaddr "$d" --source agent 2>/dev/null | awk \'/ipv4/{split($4,a,"/"); if (a[1] !~ /^127\\./) print a[1]}\' | head -1)',
    '  [ -z "$ip" ] && ip=$(virsh domifaddr "$d" --source lease 2>/dev/null | awk \'/ipv4/{split($4,a,"/"); if (a[1] !~ /^127\\./) print a[1]}\' | head -1)',
    '  disk=$(virsh domblklist "$d" --details 2>/dev/null | awk \'NR>2 && $2=="disk" && $4!="-" {print $4}\' | grep -v "\\.iso$" | head -1)',
    '  managed=no',
    `  case "$disk" in ${VM_IMG_DIR}/aw-task-"$d".*) managed=yes ;; esac`,
    '  printf "%s|%s|%s|%s|%s\\n" "$d" "$st" "$ip" "$managed" "$disk"',
    'done'
  ].join('\n')

  const r = await runOnHost(script, 60000)
  if (r.code !== 0) throw new Error(`列出失败(code=${r.code}): ${r.stderr.trim() || '无输出'}`)

  const rows = r.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.split('|'))
    .filter((c) => c.length === 5)
    .map(([name, state, ip, managed, disk]) => ({
      name,
      state,
      ip,
      managed: managed === 'yes',
      main: name === MAIN_DOMAIN,
      disk
    }))
  return rows
}

export async function createVm({ name, ip, memoryMiB = 2048 }) {
  const vmName = name || `aw-${Date.now().toString(36)}`
  assertVmName(vmName)
  if (ip && !/^192\.168\.122\.(10[1-9]|1[1-9]\d)$/.test(ip)) throw new Error(`IP 必须落在静态段 192.168.122.101-199：${ip}`)

  const started = Date.now()
  // 脚本是位置参数：<名称> [IP] [内存MiB]，省略 IP 必须显式传空串，否则内存会被当成 IP
  const args = [q(`${VM_TPL_WSL}/clone-vm.sh`), q(vmName), q(ip ?? ''), String(memoryMiB)]
  const r = await runOnHostRoot(`bash ${args.join(' ')}`, 480000)
  const ms = Date.now() - started
  const m = r.stdout.match(/CLONE_OK name=(\S+) ip=(\S+) mac=(\S+) vnc=(\S*) disk=(\S+)/)
  if (!m) {
    throw new Error(
      `克隆失败（${ms}ms，code=${r.code}${r.timedOut ? '，超时' : ''}）：\n${tailLines(r.stdout + r.stderr, 6) || '无输出'}`
    )
  }
  return { name: m[1], ip: m[2], mac: m[3], vnc: m[4], disk: m[5], ms }
}

export async function startVm(name) {
  assertVmName(name)
  const script = [
    vmGuardPrelude(name),
    'st=$(virsh domstate "$NAME" 2>/dev/null | head -1)',
    '[ "$st" = "running" ] && { echo "__AW_ALREADY_ON__"; exit 0; }',
    'virsh start "$NAME" >/dev/null || { echo "__AW_START_FAIL__"; exit 43; }',
    'echo "__AW_STARTED__"'
  ].join('\n')

  const r = await runOnHost(script, 120000)
  const guardErr = vmGuardError(r)
  if (guardErr) throw new Error(guardErr)
  if (r.code !== 0) throw new Error(`启动失败(code=${r.code}): ${r.stderr.trim() || r.stdout.trim() || '无输出'}`)
  return { already: r.stdout.includes('__AW_ALREADY_ON__') }
}

export async function stopVm(name, timeoutSec = 60) {
  assertVmName(name)
  const script = [
    vmGuardPrelude(name),
    'st=$(virsh domstate "$NAME" 2>/dev/null | head -1)',
    '[ "$st" = "shut off" ] && { echo "__AW_ALREADY_OFF__"; exit 0; }',
    'if virsh qemu-agent-command "$NAME" \'{"execute":"guest-ping"}\' >/dev/null 2>&1; then',
    '  echo "mode=agent"; virsh shutdown "$NAME" --mode agent >/dev/null 2>&1 || virsh shutdown "$NAME" >/dev/null 2>&1 || true',
    'else',
    '  echo "mode=acpi"; virsh shutdown "$NAME" >/dev/null 2>&1 || true',
    'fi',
    `i=0; while [ "$i" -lt ${timeoutSec} ]; do`,
    '  [ "$(virsh domstate "$NAME" 2>/dev/null | head -1)" = "shut off" ] && { echo "__AW_STOPPED__"; exit 0; }',
    '  i=$((i+1)); sleep 1',
    'done',
    'echo "__AW_STOP_TIMEOUT__"; exit 44'
  ].join('\n')

  const started = Date.now()
  const r = await runOnHost(script, (timeoutSec + 30) * 1000)
  const guardErr = vmGuardError(r)
  if (guardErr) throw new Error(guardErr)
  if (r.stdout.includes('__AW_ALREADY_OFF__')) return { already: true, mode: 'off', ms: Date.now() - started }
  if (r.code === 44) throw new Error(`${name} 在 ${timeoutSec}s 内未完成关机（仍在运行）；可加大 timeoutSec 或用销毁`)
  if (r.code !== 0) throw new Error(`关闭失败(code=${r.code}): ${r.stderr.trim() || '无输出'}`)
  return { already: false, mode: (r.stdout.match(/mode=(\w+)/) ?? [])[1] ?? 'unknown', ms: Date.now() - started }
}

export async function snapshotVm({ name, action, snapshot, backup = true }) {
  assertVmName(name)
  if ((action === 'revert' || action === 'delete') && !snapshot) throw new Error(`${action} 需要快照名`)
  if (snapshot !== undefined && !VM_NAME_RE.test(String(snapshot))) throw new Error(`非法快照名 "${snapshot}"`)

  const cmd = [`bash ${q(`${VM_TPL_WSL}/snapshot.sh`)}`, q(name), q(action)]
  if (snapshot) cmd.push(q(snapshot))
  if (action === 'revert' && !backup) cmd.push(q('--no-backup'))

  const budget = action === 'list' || action === 'delete' ? 60000 : 400000
  const started = Date.now()
  const r = await runOnHostRoot(cmd.join(' '), budget)
  const out = (r.stdout + r.stderr).trim()
  if (r.code !== 0) throw new Error(`快照 ${action} 失败（code=${r.code}${r.timedOut ? '，超时' : ''}）：\n${tailLines(out) || '无输出'}`)
  return { ms: Date.now() - started, out: tailLines(out, 12) }
}

export async function destroyVm(name, purge = false) {
  assertVmName(name)
  const args = [`bash ${q(`${VM_TPL_WSL}/destroy-vm.sh`)}`, q(name)]
  if (purge) args.push(q('--purge'), q('--yes'))

  const started = Date.now()
  const r = await runOnHostRoot(args.join(' '), 300000)
  const out = (r.stdout + r.stderr).trim()
  if (r.code !== 0) throw new Error(`销毁失败（code=${r.code}${r.timedOut ? '，超时' : ''}）：\n${tailLines(out) || '无输出'}`)
  return { ms: Date.now() - started, purge, archive: (out.match(/归档到 (\S+)/) ?? [])[1] ?? null, out: tailLines(out, 6) }
}

export async function screenshotVm(name) {
  assertVmName(name)
  const script = [
    vmGuardPrelude(name),
    'st=$(virsh domstate "$NAME" 2>/dev/null | head -1)',
    '[ "$st" = "running" ] || { echo "__AW_NOT_RUNNING__"; exit 45; }',
    'tmp=/tmp/aw-shot-$NAME-$$.ppm',
    'virsh screenshot "$NAME" "$tmp" >/dev/null 2>&1 || { echo "__AW_SHOT_FAIL__"; exit 46; }',
    'base64 -w0 "$tmp"; echo',
    'rm -f "$tmp"'
  ].join('\n')

  const r = await runOnHost(script, 60000)
  const guardErr = vmGuardError(r)
  if (guardErr) throw new Error(guardErr)
  if (r.code === 45) throw new Error(`${name} 未在运行，无法截图`)
  if (r.code !== 0) throw new Error(`截图失败(code=${r.code}): ${r.stderr.trim() || '无输出'}`)

  const b64 = r.stdout.replace(/\s+/g, '')
  if (!b64) throw new Error('截图失败：virsh 没有输出图像数据')

  let img = Buffer.from(b64, 'base64')
  if (img.length < 32) throw new Error('截图失败：图像数据为空')
  if (img.readUInt32BE(0) !== 0x89504e47) {
    const png = ppmToPng(img)
    if (!png) throw new Error('截图失败：virsh 输出的既不是 PNG 也不是 P6 PPM')
    img = png
  }

  mkdirSync(SHOT_DIR, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const file = join(SHOT_DIR, `${name}-${stamp}.png`)
  writeFileSync(file, img)
  return { file, bytes: img.length, size: pngSize(img) }
}
