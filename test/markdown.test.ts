import { describe, expect, test } from "bun:test"
import { renderMarkdown } from "../src/markdown"

describe("renderMarkdown", () => {
  test("headings and paragraphs", () => {
    const h = renderMarkdown("# Title\n\nsome text\nmore")
    expect(h).toContain("<h1>Title</h1>")
    expect(h).toContain("<p>some text<br>more</p>")
  })
  test("bold / italic / strike / inline code", () => {
    const h = renderMarkdown("**b** *i* ~~s~~ `c`")
    expect(h).toContain("<strong>b</strong>")
    expect(h).toContain("<em>i</em>")
    expect(h).toContain("<del>s</del>")
    expect(h).toContain("<code>c</code>")
  })
  test("unordered and ordered lists", () => {
    const h = renderMarkdown("- a\n- b\n\n1. x\n2. y")
    expect(h).toContain("<ul><li>a</li><li>b</li></ul>")
    expect(h).toContain("<ol><li>x</li><li>y</li></ol>")
  })
  test("fenced code escapes HTML and keeps newlines", () => {
    const h = renderMarkdown("```js\nconst a = 1 < 2 && \"x\";\n```")
    expect(h).toContain("<pre><code")
    expect(h).toContain("const a = 1 &lt; 2 &amp;&amp; &quot;x&quot;;")
    expect(h).not.toContain("<script>")
  })
  test("raw HTML in note is escaped (XSS-safe)", () => {
    const h = renderMarkdown("<script>alert(1)</script>\n<img src=x onerror=alert(1)>")
    expect(h).not.toContain("<script>")
    expect(h).not.toContain("<img")
    expect(h).toContain("&lt;script&gt;")
  })
  test("links: http allowed, javascript stripped to #", () => {
    const ok = renderMarkdown("[t](https://example.com)")
    expect(ok).toContain('href="https://example.com"')
    const bad = renderMarkdown("[t](javascript:alert(1))")
    expect(bad).toContain('href="#"')
    expect(bad).not.toContain("javascript:")
  })
  test("blockquote and hr", () => {
    const h = renderMarkdown("> quoted\n\n---")
    expect(h).toContain("<blockquote>")
    expect(h).toContain("quoted")
    expect(h).toContain("<hr>")
  })
  test("empty input yields empty string", () => {
    expect(renderMarkdown("")).toBe("")
    expect(renderMarkdown("   \n  ")).toBe("")
  })
})
