// MCP Server 自测：以真实 stdio 客户端身份连接 server.js，逐个调用工具并打印结果。
// 用法：node selftest.js
import { rmSync } from 'node:fs'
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

function show(label, res) {
  const text = (res.content ?? [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('\n')
  console.log(`\n=== ${label} ===${res.isError ? ' [isError]' : ''}\n${text}`)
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

await client.close()
console.log('\nselftest done')
