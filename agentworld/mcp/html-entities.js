// HTML 字符引用解码（web_fetch 的文本化依赖它）。
// 覆盖：常用命名实体 + 数字字符引用（十进制 &#38; / 十六进制 &#x26;）。
// 参考文档：https://developer.mozilla.org/en-US/docs/Glossary/Character_reference

const NAMED = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&mdash;': '—',
  '&ndash;': '–'
}

function fromCodePoint(code) {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '\uFFFD'
  try {
    return String.fromCodePoint(code)
  } catch {
    return '\uFFFD'
  }
}

/**
 * 把文本里的 HTML 字符引用替换成对应字符。
 * 支持：命名实体（&amp;）、十进制（&#38;）、十六进制（&#x26;）。
 * @param {string} s 原始文本
 * @returns {string}
 */
export function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => fromCodePoint(parseInt(dec, 10)))
    .replace(/&(nbsp|amp|lt|gt|quot|mdash|ndash);/g, (m) => NAMED[m] ?? m)
}
