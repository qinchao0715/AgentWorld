// MCP Server 自测：以真实 stdio 客户端身份连接 server.js，逐个调用工具并打印结果。
// 用法：node selftest.js
import { existsSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const HERE = dirname(fileURLToPath(import.meta.url))

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(HERE, 'server.js')],
  stderr: 'inherit'
})

const client = new Client({ name: 'agentworld-selftest', version: '0.1.0' })

function textOf(res) {
  return (res.content ?? [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('\n')
}

function show(label, res) {
  console.log(`\n=== ${label} ===${res.isError ? ' [isError]' : ''}\n${textOf(res)}`)
}

await client.connect(transport)
console.log('connected')

const tools = await client.listTools()
console.log('tools:', tools.tools.map((t) => t.name).join(', '))

show('shell_exec: 环境标识', await client.callTool({
  name: 'shell_exec',
  arguments: { command: 'hostname; whoami; cat /etc/os-release | head -n 2; uname -r' }
}))

show('shell_exec: 拒绝提权', await client.callTool({
  name: 'shell_exec',
  arguments: { command: 'sudo rm -rf /' }
}))

const target = '/home/agent/aw-mcp-selftest.txt'
show('fs_write', await client.callTool({
  name: 'fs_write',
  arguments: { path: target, content: `hello agentworld\n中文与特殊字符 ' " \\ $HOME\n` }
}))

show('fs_read', await client.callTool({
  name: 'fs_read',
  arguments: { path: target }
}))

show('fs_read: 不存在', await client.callTool({
  name: 'fs_read',
  arguments: { path: '/home/agent/__not_exist__.txt' }
}))

show('shell_exec: 白名单外命令', await client.callTool({
  name: 'shell_exec',
  arguments: { command: 'nmap 127.0.0.1' }
}))

// ---- 浏览器工具（宿主侧只读抓取） ----
show('web_fetch: 公网页面', await client.callTool({
  name: 'web_fetch',
  arguments: { url: 'https://example.com/', maxChars: 800, links: true }
}))

show('web_fetch: 拒绝内网', await client.callTool({
  name: 'web_fetch',
  arguments: { url: 'http://192.168.122.50/' }
}))

// ---- 工作区写入：写后校验 + 回滚（O-10）----
const tmpRel = 'agentworld/mcp/__selftest_tmp.js'
const goodSrc = "export const awAdd = (x) => x + 1\n"
show('repo_write: 合法 JS', await client.callTool({
  name: 'repo_write',
  arguments: { path: tmpRel, content: goodSrc }
}))
show('repo_read: 合法 JS 已落盘', await client.callTool({
  name: 'repo_read',
  arguments: { path: tmpRel }
}))
show('repo_write: 语法错误/截断应被拒绝', await client.callTool({
  name: 'repo_write',
  arguments: { path: tmpRel, content: 'export const awAdd = (x) => {\n' }
}))
show('repo_read: 拒绝后内容保持不变', await client.callTool({
  name: 'repo_read',
  arguments: { path: tmpRel }
}))
show('repo_write: 越界路径应被拒绝', await client.callTool({
  name: 'repo_write',
  arguments: { path: '../outside.js', content: 'x\n' }
}))
// selftest 跑在宿主，收尾可直接删临时文件
rmSync(resolve(HERE, '..', '..', tmpRel), { force: true })
console.log(`\ncleanup: ${tmpRel} removed`)

// ---- 审批（硬约束 4）三级策略 ----
const approvalTarget = '/home/agent/aw-approval-test'
show('准备审批测试素材', await client.callTool({
  name: 'fs_write',
  arguments: { path: `${approvalTarget}/keep.txt`, content: 'approval test\n' }
}))

show('shell_exec: 需要审批（未批准，应拒绝执行）', await client.callTool({
  name: 'shell_exec',
  arguments: { command: `rm -rf ${approvalTarget}` }
}))

show('确认目录仍在', await client.callTool({
  name: 'shell_exec',
  arguments: { command: `ls ${approvalTarget}` }
}))

show('shell_exec: 用户批准后执行', await client.callTool({
  name: 'shell_exec',
  arguments: { command: `rm -rf ${approvalTarget}`, approved: true }
}))

show('确认目录已删除', await client.callTool({
  name: 'shell_exec',
  arguments: { command: `ls ${approvalTarget}` }
}))

show('shell_exec: 绝对禁止（带批准也不行）', await client.callTool({
  name: 'shell_exec',
  arguments: { command: 'mkfs.ext4 /dev/sda1', approved: true }
}))

/** 长任务（克隆/快照/销毁）走单独的超时，避免客户端 60s 默认值误判 */
const call = (name, args, opts = { timeout: 600000 }) =>
  client.callTool({ name, arguments: args }, undefined, opts)

// ---- 虚拟机工具（M05）：创建 → 列表 → 截图 → 关机/开机 → 快照 → 销毁（归档） ----
const vmName = `aw-st-${Date.now().toString(36)}`
show('vm_list: 基线', await call('vm_list', {}))

const tCreate = Date.now()
const created = await call('vm_create', { name: vmName, memoryMiB: 2048 })
show(`vm_create: ${vmName}`, created)
const createdText = textOf(created)
const vmIp = (createdText.match(/^IP: (\S+)$/m) ?? [])[1]
const vmMac = (createdText.match(/^MAC: (\S+)$/m) ?? [])[1]
console.log(`create 耗时 ${Date.now() - tCreate}ms ip=${vmIp ?? '?'} mac=${vmMac ?? '?'}`)

show('vm_list: 能看到新克隆', await call('vm_list', {}))

const shot = await call('vm_screenshot', { name: vmName })
show(`vm_screenshot: ${vmName}`, shot)
const shotFile = (textOf(shot).match(/^FILE: (.+)$/m) ?? [])[1]
console.log(`截图文件存在=${shotFile ? existsSync(shotFile.trim()) : false} ${shotFile ?? ''}`)

show('vm_stop', await call('vm_stop', { name: vmName, timeoutSec: 90 }))
show('vm_start', await call('vm_start', { name: vmName }))

const snap = `snap-${Date.now().toString(36)}`
show('vm_snapshot: create', await call('vm_snapshot', { name: vmName, action: 'create', snapshot: snap }))
show('vm_snapshot: list', await call('vm_snapshot', { name: vmName, action: 'list' }))

// 销毁：未批准必须拒绝；批准后默认归档
show('vm_destroy: 未批准应拒绝', await call('vm_destroy', { name: vmName }))
show('vm_destroy: 批准后归档', await call('vm_destroy', { name: vmName, approved: true }))
show('vm_list: 销毁后已消失', await call('vm_list', {}))

const archiveCheck = spawnSync(
  'wsl.exe',
  ['-d', process.env.AW_WSL_DISTRO ?? 'Ubuntu', '--', 'bash', '-lc',
    `ls -d /var/lib/libvirt/images/agentworld/archive/${vmName}-* 2>/dev/null | tail -1; ` +
    `ls /var/lib/libvirt/images/agentworld/aw-task-${vmName}.qcow2 2>&1 | tail -1`],
  { encoding: 'utf8' }
)
console.log(`归档目录与覆盖盘检查:\n${(archiveCheck.stdout ?? '').trim()}`)

show('vm_destroy: 主 guest 必须被拒', await call('vm_destroy', { name: 'agentworld-guest', approved: true }))
show('vm_start: 主 guest 必须被拒', await call('vm_start', { name: 'agentworld-guest' }))
show('vm_screenshot: 主 guest 必须被拒', await call('vm_screenshot', { name: 'agentworld-guest' }))

// 并发创建：IP/MAC 不许撞
const ts = Date.now().toString(36)
const pair = [`aw-cc-${ts}-a`, `aw-cc-${ts}-b`]
const both = await Promise.all(pair.map((n) => call('vm_create', { name: n, memoryMiB: 1024 })))
both.forEach((r, i) => show(`vm_create 并发 #${i + 1}: ${pair[i]}`, r))
const ips = both.map((r) => (textOf(r).match(/^IP: (\S+)$/m) ?? [])[1])
const macs = both.map((r) => (textOf(r).match(/^MAC: (\S+)$/m) ?? [])[1])
console.log(`并发 IP=${ips.join(' / ')} MAC=${macs.join(' / ')} 撞车=${ips[0] === ips[1] || macs[0] === macs[1]}`)
for (const n of pair) show(`vm_destroy: ${n}`, await call('vm_destroy', { name: n, approved: true }))

await client.close()
console.log('\nselftest done')
