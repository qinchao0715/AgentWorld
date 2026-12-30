// 内置浏览器（Electron WebContentsView 标签）的宿主侧 CDP 客户端：M02 的 browser_* 工具共用这一份实现。
// 设计要点：
// 1) 零依赖：直接用 Node 全局 fetch + 全局 WebSocket 说 CDP，不引入 puppeteer/playwright；
// 2) 只管「操作真实渲染出来的页面」：HTTP 只读抓正文仍由 web_fetch 负责，两者分工写在工具 description 里；
// 3) 地址护栏在工具层（只允许 http/https）；这里只负责找到目标标签、发协议命令、把结果压成文本；
// 4) 截图落到 logs/browser-shots/（被 gitignore），供人工取证。
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { pngSize } from './vm-ops.js'

const HERE = dirname(fileURLToPath(import.meta.url))
export const SHOT_DIR = join(HERE, '..', 'logs', 'browser-shots')

const CDP_PORT = process.env.AW_CDP_PORT ?? '9222'
const CDP_HOST = `http://127.0.0.1:${CDP_PORT}`
/** 应用自身渲染层页面：不能被当作「用户浏览器标签」操作 */
const APP_PAGE_MARK = 'out/renderer/index.html'

const CALL_TIMEOUT = 20000
const OPEN_TIMEOUT = 8000

/**
 * 标签不在前台时 WebContentsView 没有尺寸，页面 innerWidth/innerHeight 会是 0，
 * 布局塌成 0×0 后鼠标坐标无从计算。这里给页面一个虚拟视口（只影响布局与输入坐标，
 * 不改变用户实际看到的画面），动作结束再清掉，避免污染用户手动看页面时的排版。
 */
const VIRTUAL_VIEWPORT = { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }

/** CDP 不可达 / 没有标签时统一用这句，便于上级提示用户先打开浏览器页签 */
const NO_TAB_HINT = '内置浏览器里没有可操作的标签：请先在客户端「浏览器」页签新建一个页面再重试'

async function cdpHttp(path, timeoutMs = 5000) {
  let res
  try {
    res = await fetch(CDP_HOST + path, { signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    const reason = err.name === 'TimeoutError' ? '超时' : err.message
    throw new Error(`连不上内置浏览器调试端口 ${CDP_HOST}（${reason}）`)
  }
  if (!res.ok) throw new Error(`CDP ${path} 返回 ${res.status}`)
  return res.json()
}

/** 列出可操作的标签（排除应用自身页面与 devtools target）；返回带 webSocketDebuggerUrl 的目标 */
export async function listTabs() {
  const all = await cdpHttp('/json/list')
  return (Array.isArray(all) ? all : [])
    .filter((t) => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string')
    .filter((t) => !String(t.url ?? '').includes(APP_PAGE_MARK))
    .filter((t) => !String(t.url ?? '').startsWith('devtools://'))
    .map((t) => ({ id: t.id, title: t.title || '(无标题)', url: t.url || '' }))
}

async function pickTarget(tab) {
  const all = await cdpHttp('/json/list')
  const pages = (Array.isArray(all) ? all : [])
    .filter((t) => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string')
    .filter((t) => !String(t.url ?? '').includes(APP_PAGE_MARK))
    .filter((t) => !String(t.url ?? '').startsWith('devtools://'))

  if (pages.length === 0) throw new Error(NO_TAB_HINT)

  if (!tab) return pages[0]
  const needle = String(tab).toLowerCase()
  const hit =
    pages.find((t) => t.id === tab) ??
    pages.find((t) => String(t.url ?? '').toLowerCase().includes(needle)) ??
    pages.find((t) => String(t.title ?? '').toLowerCase().includes(needle))
  if (!hit) throw new Error(`没找到匹配 "${tab}" 的标签（现有：${pages.map((t) => t.url).join(' , ')}）`)
  return hit
}

/** 一条 CDP 连接：id 配对 + 超时 + 错误翻译 */
class Session {
  constructor(ws) {
    this.ws = ws
    this.seq = 0
    this.pending = new Map()

    ws.onmessage = (ev) => {
      let msg
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString())
      } catch {
        return
      }
      if (typeof msg.id !== 'number') return
      const waiter = this.pending.get(msg.id)
      if (!waiter) return
      this.pending.delete(msg.id)
      clearTimeout(waiter.timer)
      if (msg.error) waiter.reject(new Error(`${waiter.method}: ${msg.error.message}`))
      else waiter.resolve(msg.result ?? {})
    }

    ws.onclose = () => {
      for (const [id, waiter] of this.pending) {
        clearTimeout(waiter.timer)
        waiter.reject(new Error(`${waiter.method}: CDP 连接已关闭`))
        this.pending.delete(id)
      }
    }
  }

  static open(wsUrl) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl)
      const timer = setTimeout(() => {
        try {
          ws.close()
        } catch {
          // 已经关了就不用管
        }
        reject(new Error('CDP 连接超时（标签可能正在导航或已关闭）'))
      }, OPEN_TIMEOUT)

      ws.onopen = () => {
        clearTimeout(timer)
        resolve(new Session(ws))
      }
      ws.onerror = () => {
        clearTimeout(timer)
        reject(new Error('CDP WebSocket 连接失败（标签可能已关闭）'))
      }
    })
  }

  send(method, params = {}, timeoutMs = CALL_TIMEOUT) {
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method}: 超时（${timeoutMs}ms）`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, method })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(`${method}: 发送失败 ${err.message}`))
      }
    })
  }

  /** 在页面里求值并把结果当 JSON 取回（页面内异常转成 reject） */
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true
    })
    if (r.exceptionDetails) {
      const desc = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? '页面脚本抛错'
      throw new Error(desc.split('\n')[0])
    }
    return r.result?.value
  }

  close() {
    try {
      this.ws.close()
    } catch {
      // 关闭失败不影响结果
    }
  }
}

/** 打开一条会话并把目标标签交给回调；回调结束一定关连接 */
async function withSession(tab, fn) {
  const target = await pickTarget(tab)
  const session = await Session.open(target.webSocketDebuggerUrl)
  try {
    return await fn(session, target)
  } finally {
    session.close()
  }
}

const jsonArg = (value) => JSON.stringify(value ?? null)

/** 等页面 readyState 变 complete（导航后 CDP 的 load 事件偶发落在 enable 之前，用轮询更稳） */
async function waitComplete(session, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const state = await session.evaluate('document.readyState')
      if (state === 'complete') return true
    } catch {
      // 导航瞬间 evaluate 可能失败，继续轮询
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  return false
}

/**
 * 在客户端主界面（渲染层）求值：让客户端把浏览器视图临时上屏/还原，
 * 以及开/关标签（`window.aw.tabCreate` / `tabClose`，评测器也复用这两个）。
 * 不在里面跑任何页面逻辑（标签页自己走上面的 page 会话）。
 */
export async function callApp(expression) {
  const all = await cdpHttp('/json/list')
  const app = (Array.isArray(all) ? all : []).find(
    (t) => t && t.type === 'page' && String(t.url ?? '').includes(APP_PAGE_MARK)
  )
  if (!app?.webSocketDebuggerUrl) throw new Error('找不到客户端主界面（CDP 未开放或应用已退出）')
  const session = await Session.open(app.webSocketDebuggerUrl)
  try {
    return await session.evaluate(expression)
  } finally {
    session.close()
  }
}

/**
 * 让目标标签在窗口上真实可见（面板不在前台时由客户端临时铺到窗口上），
 * 返回 true 表示是我们临时上屏的，动作结束后要 restoreTab 还原。
 * 原因：Chromium 不给隐藏的页面派发鼠标输入，也不合成画面，真鼠标点击/截图都必须「看得见」。
 */
async function revealTab(tab) {
  try {
    const r = await callApp(`window.aw.tabAgentOverlay(${jsonArg(tab ?? null)})`)
    return r?.overlayed === true
  } catch {
    return false
  }
}

async function restoreTab() {
  try {
    await callApp('window.aw.tabAgentRestore()')
  } catch {
    // 还原失败不影响本次动作的结果
  }
}

/**
 * 保证页面有可用尺寸参与布局：返回 'native'（前台可见）/ 'virtual'（临时虚拟视口）。
 * 调用方负责在结束后 clearDeviceMetricsOverride。
 */
async function ensureLayout(session) {
  const size = await session.evaluate('({w: innerWidth, h: innerHeight})')
  if (size?.w > 0 && size?.h > 0) return 'native'
  await session.send('Emulation.setDeviceMetricsOverride', VIRTUAL_VIEWPORT)
  return 'virtual'
}

const clip = (text, max) =>
  text.length > max ? `${text.slice(0, max)}\n…（已截断，原文 ${text.length} 字符）` : text

// ---- 具体动作（供 server.js 的 browser_* 工具调用）----

export async function navigate({ url, tab }) {
  const started = Date.now()
  const u = new URL(String(url))
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('仅支持 http / https 地址')

  return withSession(tab, async (session, target) => {
    await session.send('Page.enable')
    const r = await session.send('Page.navigate', { url: u.toString() }, 30000)
    if (r.errorText) throw new Error(`导航失败：${r.errorText}`)
    const loaded = await waitComplete(session, 20000)
    const info = await session.evaluate(
      '({url: location.href, title: document.title, ready: document.readyState})'
    )
    return { ...info, loaded, from: target.url, ms: Date.now() - started }
  })
}

export async function readText({ tab, selector, maxChars = 4000 }) {
  const started = Date.now()
  return withSession(tab, async (session, target) => {
    const data = await session.evaluate(`(() => {
      const el = ${selector ? `document.querySelector(${jsonArg(selector)})` : 'document.body'}
      if (!el) return { missing: true, url: location.href }
      const raw = el.innerText || el.textContent || ''
      return {
        url: location.href,
        title: document.title,
        selector: ${jsonArg(selector ?? null)},
        text: raw.replace(/[ \\t\\u00a0]+/g, ' ').replace(/ *\\n */g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim()
      }
    })()`)

    if (data?.missing) throw new Error(`页面上找不到选择器 ${selector}`)
    return {
      url: data.url,
      title: data.title,
      from: target.url,
      text: clip(data.text ?? '', maxChars),
      chars: (data.text ?? '').length,
      ms: Date.now() - started
    }
  })
}

/**
 * 点击：先把元素滚进视口算出中心坐标，再走 Input.dispatchMouseEvent 发真实鼠标事件
 * （比 el.click() 更接近用户操作：能触发 hover / mousedown / pointerdown 一系列监听）。
 * 元素尺寸为 0（隐藏或纯内联定位失败）时退化成 DOM 的 click()。
 */
/**
 * 量取元素位置并做命中测试：elementFromPoint 必须落回该元素（或其祖先/子孙）。
 * 标签不在前台时 innerWidth 会是 0，此时 getBoundingClientRect 拿到的是「假坐标」，
 * 命中测试能把这种情况识别出来，避免把鼠标事件发到空处。
 */
async function measure(session, selector) {
  return session.evaluate(`(() => {
    const el = document.querySelector(${jsonArg(selector)})
    if (!el) return { missing: true }
    el.scrollIntoView({ block: 'center', inline: 'center' })
    const r = el.getBoundingClientRect()
    const x = r.left + r.width / 2
    const y = r.top + r.height / 2
    const sized = r.width > 0 && r.height > 0
    const hit = sized ? document.elementFromPoint(x, y) : null
    return {
      tag: el.tagName.toLowerCase(),
      label: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 60),
      href: el.getAttribute('href') || '',
      x,
      y,
      w: r.width,
      h: r.height,
      sized,
      hits: !!hit && (hit === el || el.contains(hit) || hit.contains(el)),
      url: location.href
    }
  })()`)
}

/**
 * 在页面里挂一个一次性「点击是否到达」探针：真实鼠标事件没被 Chromium 收下时
 * （视图没上屏、输入被丢弃），capture 阶段的监听器数量不会变，据此决定要不要退化成 DOM 事件序列。
 */
const CLICK_PROBE_EXPR = `(() => {
  window.__awClickSeen = 0
  if (!window.__awClickHook) {
    window.__awClickHook = true
    window.addEventListener('click', () => { window.__awClickSeen += 1 }, true)
  }
  return true
})()`

/** 页面内合成一次完整的指针/鼠标事件序列（pointerdown → mousedown → pointerup → mouseup → click） */
function domClickExpr(selector, x, y) {
  return `(() => {
    const el = document.querySelector(${jsonArg(selector)})
    if (!el) return false
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: ${Number(x) || 0},
      clientY: ${Number(y) || 0},
      button: 0
    }
    el.dispatchEvent(new PointerEvent('pointerdown', { ...base, buttons: 1, pointerType: 'mouse', isPrimary: true }))
    el.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }))
    el.dispatchEvent(new PointerEvent('pointerup', { ...base, buttons: 0, pointerType: 'mouse', isPrimary: true }))
    el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }))
    el.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0 }))
    return true
  })()`
}

export async function click({ tab, selector }) {
  const started = Date.now()
  return withSession(tab, async (session, target) => {
    // 先让标签真实上屏（面板在前台时是 no-op）：真鼠标事件只有在页面被合成后才会被收下
    const revealed = await revealTab(tab)
    if (revealed) await new Promise((r) => setTimeout(r, 350))

    let layout = await ensureLayout(session)
    try {
      let box = await measure(session, selector)
      if (box?.missing) throw new Error(`页面上找不到选择器 ${selector}`)

      // 量不到可点区域时补一个虚拟视口再量一次（只影响布局与坐标，不代表输入一定能送达）
      if (!(box.sized && box.hits) && layout === 'native') {
        await session.send('Emulation.setDeviceMetricsOverride', VIRTUAL_VIEWPORT)
        layout = 'virtual'
        box = await measure(session, selector)
      }

      let mode
      const canMouse = box.sized && box.hits
      if (canMouse) {
        await session.evaluate(CLICK_PROBE_EXPR)
        await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, button: 'none' })
        await session.send('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: box.x,
          y: box.y,
          button: 'left',
          clickCount: 1
        })
        await session.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: box.x,
          y: box.y,
          button: 'left',
          clickCount: 1
        })
        await new Promise((r) => setTimeout(r, 250))
        let seen = 1
        try {
          seen = (await session.evaluate('window.__awClickSeen || 0')) || 0
        } catch {
          // 页面已经在跳转：说明点击生效了
        }
        if (seen > 0) {
          mode = layout === 'native' ? 'mouse' : 'mouse(临时虚拟视口)'
        } else {
          // 真鼠标没送达（视图没被合成）：退化成 DOM 事件序列，元素/框架的处理器照样会跑
          await session.evaluate(domClickExpr(selector, box.x, box.y))
          mode = 'dom-click(真鼠标未送达)'
        }
      } else {
        await session.evaluate(domClickExpr(selector, box.x, box.y))
        mode = 'dom-click(坐标不可用)'
      }

      // 点击可能触发导航：给页面一点时间，再把新地址报回去
      await new Promise((r) => setTimeout(r, 400))
      let after = box.url
      try {
        after = await session.evaluate('location.href')
      } catch {
        // 导航中求值会失败，保留点击前地址
      }

      return {
        target: `${box.tag}${box.href ? `[href=${box.href.slice(0, 80)}]` : ''}${box.label ? ` "${box.label}"` : ''}`,
        at: { x: Math.round(box.x), y: Math.round(box.y) },
        mode,
        urlBefore: box.url,
        urlAfter: after,
        from: target.url,
        ms: Date.now() - started
      }
    } finally {
      if (layout === 'virtual') await session.send('Emulation.clearDeviceMetricsOverride').catch(() => {})
      if (revealed) await restoreTab()
    }
  })
}

/** 输入：聚焦 → （可选）清空 → Input.insertText 真实文本输入 → （可选）回车提交 */
export async function typeText({ tab, selector, text, clear = true, submit = false }) {
  const started = Date.now()
  return withSession(tab, async (session, target) => {
    const layout = await ensureLayout(session)
    try {
      const box = await session.evaluate(`(() => {
        const el = document.querySelector(${jsonArg(selector)})
        if (!el) return { missing: true }
        el.scrollIntoView({ block: 'center', inline: 'center' })
        el.focus()
        ${clear ? 'if ("value" in el) el.value = ""' : ''}
        return {
          tag: el.tagName.toLowerCase(),
          focused: document.activeElement === el
        }
      })()`)

      if (box?.missing) throw new Error(`页面上找不到选择器 ${selector}`)
      if (!box.focused) throw new Error(`选择器 ${selector} 的元素无法获得焦点（可能是隐藏元素）`)

      await session.send('Input.insertText', { text: String(text) })

      if (submit) {
        for (const type of ['keyDown', 'keyUp']) {
          await session.send('Input.dispatchKeyEvent', {
            type,
            key: 'Enter',
            code: 'Enter',
            windowsVirtualKeyCode: 13,
            nativeVirtualKeyCode: 13
          })
        }
        await new Promise((r) => setTimeout(r, 400))
      }

      const state = await session.evaluate(
        `({value: document.activeElement?.value ?? null, url: location.href})`
      )

      // insertText 在极端情况下（页面没被渲染 / 非标准输入框）可能没落到 value 上，退化成长度一致的赋值
      let mode = 'insertText'
      if (state.value !== String(text)) {
        await session.evaluate(`(() => {
          const el = document.querySelector(${jsonArg(selector)})
          el.value = ${jsonArg(String(text))}
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
        })()`)
        mode = 'dom-value(insertText 未生效)'
      }

      return {
        target: box.tag,
        value: (await session.evaluate('document.activeElement?.value ?? null')),
        mode,
        submitted: submit,
        url: state.url,
        from: target.url,
        ms: Date.now() - started
      }
    } finally {
      if (layout === 'virtual') await session.send('Emulation.clearDeviceMetricsOverride').catch(() => {})
    }
  })
}

export async function screenshot({ tab, fullPage = false }) {
  const started = Date.now()
  return withSession(tab, async (session, target) => {
    // 截图必须来自真实合成面：面板不在前台时，先让客户端把目标标签临时铺到窗口上
    const revealed = await revealTab(tab)
    if (revealed) await new Promise((r) => setTimeout(r, 350))

    try {
      const shot = await session.send(
        'Page.captureScreenshot',
        { format: 'png', fromSurface: true, captureBeyondViewport: fullPage === true },
        15000
      )
      if (!shot?.data) throw new Error('CDP 没有返回图像数据')
      const buf = Buffer.from(shot.data, 'base64')

      mkdirSync(SHOT_DIR, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      const file = join(SHOT_DIR, `browser-${stamp}.png`)
      writeFileSync(file, buf)

      let title = ''
      try {
        title = await session.evaluate('document.title')
      } catch {
        // 页面可能在导航，标题取不到不影响截图结果
      }

      return { file, bytes: buf.length, size: pngSize(buf), url: target.url, title, ms: Date.now() - started }
    } catch (err) {
      throw new Error(`${err.message}（截图需要标签真实渲染；超时通常是标签不在「浏览器」页签前台）`)
    } finally {
      if (revealed) await restoreTab()
    }
  })
}
