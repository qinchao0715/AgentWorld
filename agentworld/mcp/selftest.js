// MCP Server 自测：以真实 stdio 客户端身份连接 server.js，逐个调用工具并打印结果。
// 用法：node selftest.js
import { dirname, join } from 'node:path'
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
