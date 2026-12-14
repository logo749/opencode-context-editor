import { describe, expect, test } from "bun:test"
import {
  applyPolicy,
  emptyPolicy,
  healPolicy,
  listTurns,
  turnKey,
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
