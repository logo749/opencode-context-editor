/**
 * Minimal, dependency-free Markdown → HTML renderer for the note preview.
 * Escape-first (XSS-safe): raw HTML in a note is escaped, then a small subset of
 * Markdown is re-introduced as tags. Links only allow http/https/mailto.
 * Pure + SDK-free so it can be unit-tested directly.
 */

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

const safeUrl = (u: string): string => {
  const t = u.trim()
  return /^(https?:|mailto:)/i.test(t) ? t : "#"
}

/** Inline spans: code, links, bold, strike, italic. Code content is protected. */
function inline(s: string): string {
  let t = esc(s)
  const codes: string[] = []
  t = t.replace(/`([^`]+)`/g, (_m, c: string) => {
    codes.push(`<code>${c}</code>`)
    return `\u0000${codes.length - 1}\u0000`
  })
  t = t.replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, txt: string, url: string) => `<a href="${safeUrl(url)}" target="_blank" rel="noopener noreferrer">${txt}</a>`)
  t = t.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/__([^_]+)__/g, "<strong>$1</strong>")
  t = t.replace(/~~([^~]+)~~/g, "<del>$1</del>")
  t = t.replace(/\*([^*]+)\*/g, "<em>$1</em>").replace(/(^|[\s(])_([^_]+)_(?=[\s).,]|$)/g, "$1<em>$2</em>")
  t = t.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => codes[+i])
  return t
}

export function renderMarkdown(src: string): string {
  const lines = src.replace(/\r\n?/g, "\n").split("\n")
  const out: string[] = []
  let para: string[] = []
  const flushPara = () => {
    if (para.length) {
      out.push(`<p>${para.map(inline).join("<br>")}</p>`)
      para = []
    }
  }
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const fence = line.match(/^\s*```(.*)$/)
    if (fence) {
      flushPara()
      const lang = fence[1].trim()
      const buf: string[] = []
      i++
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        buf.push(lines[i])
        i++
      }
      i++
      out.push(`<pre><code${lang ? ` class="lang-${esc(lang)}"` : ""}>${esc(buf.join("\n"))}</code></pre>`)
      continue
    }
    if (/^\s*$/.test(line)) {
      flushPara()
      i++
      continue
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/)
    if (h) {
      flushPara()
      const n = h[1].length
      out.push(`<h${n}>${inline(h[2])}</h${n}>`)
      i++
      continue
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flushPara()
      out.push("<hr>")
      i++
      continue
    }
    if (/^\s*>\s?/.test(line)) {
      flushPara()
      const buf: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>\s?/, ""))
        i++
      }
      out.push(`<blockquote>${renderMarkdown(buf.join("\n"))}</blockquote>`)
      continue
    }
    const ul = line.match(/^\s*[-*+]\s+(.*)$/)
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/)
    if (ul || ol) {
      flushPara()
      const ordered = !!ol
      const re = ordered ? /^\s*\d+[.)]\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/
      const items: string[] = []
      while (i < lines.length) {
        const m = lines[i].match(re)
        if (!m) break
        items.push(`<li>${inline(m[1])}</li>`)
        i++
      }
      out.push(`<${ordered ? "ol" : "ul"}>${items.join("")}</${ordered ? "ol" : "ul"}>`)
      continue
    }
    para.push(line)
    i++
  }
  flushPara()
  return out.join("\n")
}

/** Scoped stylesheet for the rendered preview (injected once by the GUI). */
export const MD_CSS = `
.ce-md{line-height:1.55;word-break:break-word}
.ce-md h1,.ce-md h2,.ce-md h3,.ce-md h4,.ce-md h5,.ce-md h6{margin:.6em 0 .3em;font-weight:600;line-height:1.3}
.ce-md h1{font-size:1.4em}.ce-md h2{font-size:1.25em}.ce-md h3{font-size:1.1em}
.ce-md p{margin:.4em 0}
.ce-md code{font-family:monospace;font-size:.92em;background:rgba(128,128,128,.18);border-radius:4px;padding:1px 4px}
.ce-md pre{background:rgba(128,128,128,.14);border:1px solid rgba(128,128,128,.3);border-radius:6px;padding:8px;overflow:auto;margin:.5em 0}
.ce-md pre code{background:none;padding:0}
.ce-md ul,.ce-md ol{margin:.4em 0;padding-left:1.4em}
.ce-md li{margin:.15em 0}
.ce-md blockquote{margin:.5em 0;padding:.2em .8em;border-left:3px solid rgba(128,128,128,.4);opacity:.85}
.ce-md hr{border:none;border-top:1px solid rgba(128,128,128,.3);margin:.8em 0}
.ce-md a{color:#5b9dd9}
`
