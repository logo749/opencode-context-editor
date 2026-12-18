import { describe, expect, test } from "bun:test"
import {
  applyPolicy,
  emptyPolicy,
  healPolicy,
  listTurns,
  turnKey,
  withNote,
  withNotes,
  editNoteText,
  composeTokens,
  contextLimit,
  BLOAT_DELTA,
  NOTE_OPEN,
  NOTE_CLOSE,
  type Policy,
  type SemanticContext,
  type SemanticMessage,
} from "../src/policy"

const user = (id: string, text: string): SemanticMessage => ({ id, role: "user", content: [{ type: "text", text }] })
const assistant = (id: string, text: string): SemanticMessage => ({ id, role: "assistant", content: [{ type: "text", text }] })
const toolResult = (id: string): SemanticMessage => ({
  id,
  role: "tool",
  content: [{ type: "tool-result", id: "t1", name: "read", result: { type: "text", value: "ok" } }],
})

function ctx(): SemanticContext {
  return {
    system: [{ type: "text", text: "sys" }],
    messages: [
      user("m1", "first question"),
      assistant("m2", "first answer"),
      user("m3", "second question"),
      assistant("m4", "calling tool"),
      toolResult("m5"),
      assistant("m6", "final answer"),
      user("m7", "current question"),
    ],
    tools: { read: { description: "read", input: {} }, edit: { description: "edit", input: {} } },
    options: { temperature: 0.5 },
  }
}

const policy = (p: Partial<Policy>): Policy => ({ ...emptyPolicy(), ...p, updatedAt: Date.now() })

describe("turn identity", () => {
  test("uses stored id when present", () => {
    expect(turnKey(user("m1", "x"))).toBe("m1")
  })
  test("falls back to a stable content hash", () => {
    const a: SemanticMessage = { role: "user", content: [{ type: "text", text: "hello" }] }
    const b: SemanticMessage = { role: "user", content: [{ type: "text", text: "hello" }] }
    expect(turnKey(a)).toBe(turnKey(b))
    expect(turnKey(a)).not.toBe(turnKey({ ...a, content: [{ type: "text", text: "other" }] }))
  })
})

describe("applyPolicy", () => {
  test("drops a whole turn including its tool pairs", () => {
    const c = ctx()
    const p = policy({ excludedTurns: ["m3"] })
    const r = applyPolicy(c, p)
    expect(r.messages.map((m) => m.id)).toEqual(["m1", "m2", "m7"])
    expect(r.droppedMessages).toBe(4)
  })
  test("never drops the current turn", () => {
    const c = ctx()
    const r = applyPolicy(c, policy({ excludedTurns: ["m7"] }))
    expect(r.messages.map((m) => m.id)).toEqual(c.messages.map((m) => m.id))
  })
  test("fuse: a context without any user message is sent unchanged", () => {
    const c = ctx()
    c.messages = [assistant("m2", "orphan answer"), assistant("m6", "another")]
    const r = applyPolicy(c, policy({ excludedTurns: ["m1", "m3", "m7"] }))
    expect(r.messages.length).toBe(2)
    expect(r.droppedMessages).toBe(0)
  })
  test("removes disabled tools and applies option overrides", () => {
    const c = ctx()
    const r = applyPolicy(c, policy({ disabledTools: ["edit", "ghost"], options: { temperature: 0.1, topP: 0.9 } }))
    expect(r.removedTools).toEqual(["edit"])
    expect(Object.keys(c.tools)).toEqual(["read"])
    expect(c.options.temperature).toBe(0.1)
    expect(c.options.topP).toBe(0.9)
    expect(r.appliedOptions.sort()).toEqual(["temperature", "topP"])
  })
  test("empty policy is a no-op", () => {
    const c = ctx()
    const before = c.messages.map((m) => m.id)
    const r = applyPolicy(c, emptyPolicy())
    expect(r.messages.map((m) => m.id)).toEqual(before)
    expect(r.droppedMessages).toBe(0)
  })
  test("idempotent: replaying the same policy twice changes nothing further", () => {
    const c = ctx()
    const p = policy({ excludedTurns: ["m1"] })
    const r1 = applyPolicy(c, p)
    c.messages = r1.messages
    const r2 = applyPolicy(c, p)
    expect(r2.messages.map((m) => m.id)).toEqual(r1.messages.map((m) => m.id))
    expect(r2.droppedMessages).toBe(0)
  })
})

describe("listTurns", () => {
  test("marks dropped and current correctly", () => {
    const turns = listTurns(ctx().messages, policy({ excludedTurns: ["m1", "m7"] }))
    const byKey = Object.fromEntries(turns.map((t) => [t.key, t]))
    expect(byKey.m1.dropped).toBe(true)
    expect(byKey.m7.dropped).toBe(false)
    expect(byKey.m7.current).toBe(true)
    expect(byKey.m3.dropped).toBe(false)
  })
})

describe("healPolicy", () => {
  test("drops stale turn keys and tool names after compaction", () => {
    const c = ctx()
    const p = policy({ excludedTurns: ["m1", "gone"], disabledTools: ["edit", "vanished"] })
    const healed = healPolicy(c, p)
    expect(healed.excludedTurns).toEqual(["m1"])
    expect(healed.disabledTools).toEqual(["edit"])
  })
  test("returns the same object when nothing is stale", () => {
    const c = ctx()
    const p = policy({ excludedTurns: ["m1"], disabledTools: ["edit"] })
    expect(healPolicy(c, p)).toBe(p)
  })
})

describe("withNote", () => {
  const sys = [{ type: "text", text: "base system" }]
  test("appends the note as the LAST system block, wrapped in markers", () => {
    const out = withNote(sys, "remember: port 3100", true)
    expect(out.length).toBe(2)
    expect(out[0]).toEqual(sys[0])
    expect(out[1].text).toBe(`${NOTE_OPEN}\nremember: port 3100\n${NOTE_CLOSE}`)
  })
  test("keeps the preceding prefix byte-identical (cache friendly)", () => {
    const out = withNote(sys, "x", true)
    expect(JSON.stringify(out.slice(0, sys.length))).toBe(JSON.stringify(sys))
  })
  test("no-op when disabled or note empty/whitespace", () => {
    expect(withNote(sys, "x", false)).toEqual(sys)
    expect(withNote(sys, "", true)).toEqual(sys)
    expect(withNote(sys, "   \n ", true)).toEqual(sys)
  })
  test("does not mutate the input array", () => {
    const before = JSON.stringify(sys)
    withNote(sys, "x", true)
    expect(JSON.stringify(sys)).toBe(before)
  })
  test("emptyPolicy enables note injection by default", () => {
    expect(emptyPolicy().noteEnabled).toBe(true)
  })
})

describe("withNotes (multiple named notes)", () => {
  const sys = [{ type: "text", text: "base system" }]
  test("appends one named block per non-empty note, in given order", () => {
    const out = withNotes(sys, [{ name: "default", text: "a" }, { name: "todo", text: "b" }], true)
    expect(out.length).toBe(3)
    expect(out[1].text).toBe(`<session-note name="default">\na\n${NOTE_CLOSE}`)
    expect(out[2].text).toBe(`<session-note name="todo">\nb\n${NOTE_CLOSE}`)
  })
  test("skips empty/whitespace notes and keeps prefix identical", () => {
    const out = withNotes(sys, [{ name: "x", text: "  " }, { name: "y", text: "keep" }], true)
    expect(out.length).toBe(2)
    expect(JSON.stringify(out.slice(0, sys.length))).toBe(JSON.stringify(sys))
  })
  test("master switch off => unchanged", () => {
    expect(withNotes(sys, [{ name: "x", text: "a" }], false)).toEqual(sys)
  })
})

describe("store: multiple named note files", () => {
  test("write/list/read/append/delete by name + legacy note.md migration", async () => {
    const { mkdtempSync, writeFileSync, mkdirSync, existsSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    process.env.CE_STORE_DIR = mkdtempSync(join(tmpdir(), "ce-notes-"))
    const store = await import("../src/store")
    const sid = "ses_multi"
    // legacy single note migrates to notes/default.md
    mkdirSync(store.sessionDir(sid), { recursive: true })
    writeFileSync(join(store.sessionDir(sid), "note.md"), "legacy body")
    expect(store.listNotes(sid).map((n) => n.name)).toEqual(["default"])
    expect(store.readNote(sid, "default")).toBe("legacy body")
    expect(existsSync(join(store.sessionDir(sid), "note.md"))).toBe(false)
    // second named note
    store.writeNote(sid, "todo", "- item")
    expect(store.listNotes(sid).map((n) => n.name)).toEqual(["default", "todo"])
    expect(store.appendNote(sid, "todo", "- item2")).toBe("- item\n- item2\n")
    expect(store.readNote(sid, "todo")).toBe("- item\n- item2\n")
    // unsafe name chars sanitized
    store.writeNote(sid, "a/b:c", "x")
    expect(store.listNotes(sid).some((n) => n.name === "a_b_c")).toBe(true)
    // delete
    expect(store.deleteNote(sid, "todo")).toBe(true)
    expect(store.listNotes(sid).map((n) => n.name)).toEqual(["a_b_c", "default"])
    expect(store.readNote(sid, "todo")).toBe("")
    // legacy migrates even when notes/ already holds other named notes
    const sid2 = "ses_multi2"
    mkdirSync(join(store.sessionDir(sid2), "notes"), { recursive: true })
    writeFileSync(join(store.sessionDir(sid2), "notes", "other.md"), "other body")
    writeFileSync(join(store.sessionDir(sid2), "note.md"), "legacy2")
    expect(store.listNotes(sid2).map((n) => n.name)).toEqual(["default", "other"])
    expect(store.readNote(sid2, "default")).toBe("legacy2")
  })
})

describe("store: rename note", () => {
  test("rename preserves content, removes old name, refuses conflict/missing", async () => {
    const { mkdtempSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    process.env.CE_STORE_DIR = mkdtempSync(join(tmpdir(), "ce-rename-"))
    const store = await import("../src/store")
    const sid = "ses_rename"
    store.writeNote(sid, "default", "body A")
    store.writeNote(sid, "todo", "body B")
    const ok = store.renameNote(sid, "default", "ideas")
    expect(ok.ok).toBe(true)
    expect(ok.name).toBe("ideas")
    expect(store.readNote(sid, "ideas")).toBe("body A")
    expect(store.readNote(sid, "default")).toBe("")
    expect(store.listNotes(sid).map((n) => n.name)).toEqual(["ideas", "todo"])
    // conflict: target exists -> refuse, source untouched
    const conflict = store.renameNote(sid, "ideas", "todo")
    expect(conflict.ok).toBe(false)
    expect(store.readNote(sid, "ideas")).toBe("body A")
    expect(store.readNote(sid, "todo")).toBe("body B")
    // missing source -> refuse
    expect(store.renameNote(sid, "ghost", "x").ok).toBe(false)
    // same name -> no-op ok
    expect(store.renameNote(sid, "ideas", "ideas").ok).toBe(true)
  })
})

describe("note surgical edit (edit action)", () => {
  const body = "line one\nline two\nline three\n"
  test("unique middle match replaces only that snippet", () => {
    const r = editNoteText(body, "line two", "LINE 2")
    expect(r.ok).toBe(true)
    expect(r.matches).toBe(1)
    expect(r.next).toBe("line one\nLINE 2\nline three\n")
  })
  test("missing match leaves text untouched and errors", () => {
    const r = editNoteText(body, "nope", "x")
    expect(r.ok).toBe(false)
    expect(r.matches).toBe(0)
    expect(r.next).toBe(body)
    expect(r.error).toContain("not found")
  })
  test("ambiguous match without replace_all errors and does not clobber", () => {
    const dup = "a\na\n"
    const r = editNoteText(dup, "a", "b")
    expect(r.ok).toBe(false)
    expect(r.matches).toBe(2)
    expect(r.next).toBe(dup)
    expect(r.error).toContain("replace_all")
  })
  test("replace_all replaces every occurrence", () => {
    const r = editNoteText("a\na\n", "a", "b", true)
    expect(r.ok).toBe(true)
    expect(r.next).toBe("b\nb\n")
  })
  test("empty old_text rejected; empty new_text deletes snippet", () => {
    expect(editNoteText(body, "", "x").ok).toBe(false)
    const r = editNoteText(body, "line two\n", "")
    expect(r.ok).toBe(true)
    expect(r.next).toBe("line one\nline three\n")
  })
  test("replacement is literal ($& not interpreted)", () => {
    const r = editNoteText("keep OLD tail", "OLD", "$&$'")
    expect(r.next).toBe("keep $&$' tail")
  })
  test("store.editNote persists only on unambiguous match", async () => {
    const { mkdtempSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    process.env.CE_STORE_DIR = mkdtempSync(join(tmpdir(), "ce-edit-"))
    const store = await import("../src/store")
    const sid = "ses_edit"
    store.writeNote(sid, "default", body)
    const bad = store.editNote(sid, "default", "nope", "x")
    expect(bad.ok).toBe(false)
    expect(store.readNote(sid, "default")).toBe(body)
    const good = store.editNote(sid, "default", "line two", "LINE 2")
    expect(good.ok).toBe(true)
    expect(store.readNote(sid, "default")).toBe("line one\nLINE 2\nline three\n")
  })
})

describe("magpie-style composition", () => {
  test("composeTokens splits system/tools/history/toolResults and sums", () => {
    const sys = [{ text: "s".repeat(40) }] // 10t
    const msgs: SemanticMessage[] = [
      user("u1", "h".repeat(40)), // 10t history
      { id: "t1", role: "tool", content: [{ type: "tool-result", toolCallId: "c", name: "read", result: "r".repeat(80) }] } as any, // ~20t+ toolResults
    ]
    const tools = [{ name: "read", description: "d".repeat(40) }] // 1+10
    const c = composeTokens(sys, msgs, tools)
    expect(c.system).toBe(10)
    expect(c.tools).toBe(11)
    expect(c.history).toBe(10)
    expect(c.toolResults).toBeGreaterThan(10)
    expect(c.total).toBe(c.system + c.tools + c.history + c.toolResults)
  })
  test("composeTokens accepts record-shaped tools", () => {
    const c = composeTokens([], [], { read: { description: "abcd" } })
    expect(c.tools).toBe(1 + 1)
    expect(c.total).toBe(c.tools)
  })
  test("contextLimit maps known families and returns undefined otherwise", () => {
    expect(contextLimit("claude-sonnet-4")).toBe(200_000)
    expect(contextLimit("gemini-2.5-pro")).toBe(1_000_000)
    expect(contextLimit("deepseek-chat")).toBe(128_000)
    expect(contextLimit("totally-unknown-model")).toBeUndefined()
    expect(BLOAT_DELTA).toBe(15_000)
  })
})
