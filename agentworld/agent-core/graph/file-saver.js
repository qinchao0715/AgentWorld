// 落盘 checkpointer：在 MemorySaver 之上加「每次写入后原子落一个 JSON 文件」，重启时读回。
//
// 为什么不是 SqliteSaver：官方的 `@langchain/langgraph-checkpoint-sqlite` 依赖 `better-sqlite3`，
// 那是原生模块（要 node-gyp / prebuild）。本项目内核由系统 node（v26）spawn，Node 26 尚无稳定预编译，
// 装它等于给「换台机器就能跑」加一道编译前置；而我们的状态本身就是纯 JSON（messages/toolCalls 都是
// OpenAI 原生对象），文件存储完全够用。取舍：没有跨进程并发写、没有 SQL 查询，只能单进程串行写。
//
// 实现要点：MemorySaver 内部两张表（storage/writes）里放的都是 serde 已序列化好的字符串，
// 所以直接 JSON.stringify 就能落盘；写入用「临时文件 + rename」保证不会读到半个文件。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { MemorySaver } from '@langchain/langgraph'

// serde 产出的可能不是字符串而是 Uint8Array（msgpack 通道），JSON 直接序列化会变成 {"0":..}）。
// 所以落盘前把二进制转成 base64 标记，读回时还原。
function encode(value) {
  if (value instanceof Uint8Array) return { __u8: Buffer.from(value).toString('base64') }
  if (Array.isArray(value)) return value.map(encode)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = encode(v)
    return out
  }
  return value
}

function decode(value) {
  if (value && typeof value === 'object') {
    if (typeof value.__u8 === 'string') return new Uint8Array(Buffer.from(value.__u8, 'base64'))
    if (Array.isArray(value)) return value.map(decode)
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = decode(v)
    return out
  }
  return value
}

export class FileSaver extends MemorySaver {
  constructor(file) {
    super()
    this.file = file
    this._load()
  }

  _load() {
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8'))
      this.storage = decode(data.storage ?? {})
      this.writes = decode(data.writes ?? {})
    } catch {
      // 首次运行 / 文件损坏：从空状态开始（坏文件不覆盖，留给人工排查）
      this.storage = Object.create(null)
      this.writes = Object.create(null)
    }
  }

  _flush() {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp`
      writeFileSync(tmp, JSON.stringify({ storage: encode(this.storage), writes: encode(this.writes) }), 'utf8')
      renameSync(tmp, this.file)
    } catch {
      // 落盘失败不阻断运行（内存态仍然可用）
    }
  }

  async put(config, checkpoint, metadata, newVersions) {
    const result = await super.put(config, checkpoint, metadata, newVersions)
    this._flush()
    return result
  }

  async putWrites(config, writes, taskId) {
    const result = await super.putWrites(config, writes, taskId)
    this._flush()
    return result
  }

  async deleteThread(threadId) {
    const result = typeof super.deleteThread === 'function' ? await super.deleteThread(threadId) : undefined
    this._flush()
    return result
  }
}
