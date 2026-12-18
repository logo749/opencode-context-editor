import { describe, expect, test } from "bun:test"
import { semanticToWire, compareWire } from "../src/predict"

const sem = {
  system: [{ text: "sys A" }, { text: "sys B" }],
  messages: [
    { id: "u1", role: "user", content: [{ type: "text", text: "hello" }] },
    { id: "a1", role: "assistant", content: [{ type: "text", text: "ok" }, { type: "tool-call", toolCallId: "t1", name: "read", input: { path: "a.ts" } }] },
    { id: "t1", role: "tool", content: [{ type: "tool-result", toolCallId: "t1", name: "read", result: "file body" }] },
  ],
  tools: [{ name: "read", description: "read file", schema: { type: "object" } }],
  options: { temperature: 0.5, maxTokens: 100 },
  model: "claude-x",
} as any

describe("semanticToWire", () => {
  test("anthropic maps system / tool_use / tool_result / input_schema", () => {
    const w = semanticToWire("anthropic", sem) as any
    expect(w.system).toEqual([{ type: "text", text: "sys A" }, { type: "text", text: "sys B" }])
    expect(w.max_tokens).toBe(100)
    expect(w.tools[0].input_schema).toEqual({ type: "object" })
    const assistant = w.messages[1]
    expect(assistant.content[1]).toEqual({ type: "tool_use", id: "t1", name: "read", input: { path: "a.ts" } })
    // tool role folds into a user tool_result block
    expect(w.messages[2].role).toBe("user")
    expect(w.messages[2].content[0]).toEqual({ type: "tool_result", tool_use_id: "t1", content: "file body" })
  })
  test("openai-chat emits system rows, tool_calls and function parameters", () => {
    const w = semanticToWire("openai-chat", sem) as any
    expect(w.messages[0]).toEqual({ role: "system", content: "sys A" })
    const assistant = w.messages.find((m: any) => m.role === "assistant")
    expect(assistant.tool_calls[0].function.name).toBe("read")
    expect(JSON.parse(assistant.tool_calls[0].function.arguments)).toEqual({ path: "a.ts" })
    const tool = w.messages.find((m: any) => m.role === "tool")
    expect(tool.tool_call_id).toBe("t1")
    expect(w.tools[0].function.parameters).toEqual({ type: "object" })
  })
  test("openai-responses emits instructions + function_call / function_call_output", () => {
    const w = semanticToWire("openai-responses", sem) as any
    expect(w.instructions).toBe("sys A\n\nsys B")
    expect(w.input.some((i: any) => i.type === "function_call" && i.name === "read")).toBe(true)
    expect(w.input.some((i: any) => i.type === "function_call_output" && i.output === "file body")).toBe(true)
    expect(w.tools[0].parameters).toEqual({ type: "object" })
  })
})

describe("compareWire", () => {
  test("identical re-serialization is byte-identical (match, no diffs)", () => {
    const predicted = semanticToWire("anthropic", sem)
    const r = compareWire("anthropic", sem, predicted)
    expect(r.match).toBe(true)
    expect(r.diffs.length).toBe(0)
    expect(r.counts.content).toBe(0)
    expect(r.predictedBytes).toBe(r.actualBytes)
  })
  test("SDK-added wrapper fields are labelled wrapper, not content", () => {
    const predicted = semanticToWire("anthropic", sem) as any
    const actual = { ...predicted, stream: true }
    const r = compareWire("anthropic", sem, actual)
    expect(r.match).toBe(false)
    expect(r.counts.wrapper).toBeGreaterThanOrEqual(1)
    expect(r.counts.content).toBe(0)
    const d = r.diffs.find((x) => x.path === "stream")!
    expect(d.kind).toBe("only-actual")
    expect(d.wrapper).toBe(true)
  })
  test("content drift (system text changed) is labelled content", () => {
    const predicted = semanticToWire("anthropic", sem) as any
    const actual = structuredClone(predicted)
    actual.system[0].text = "TAMPERED"
    const r = compareWire("anthropic", sem, actual)
    expect(r.match).toBe(false)
    expect(r.counts.content).toBeGreaterThanOrEqual(1)
    expect(r.diffs.some((x) => !x.wrapper && x.kind === "changed")).toBe(true)
  })
  test("a dropped turn shows as only-predicted content diff", () => {
    const predicted = semanticToWire("anthropic", sem) as any
    const actual = structuredClone(predicted)
    actual.messages = actual.messages.slice(1) // actual lacks the first turn
    const r = compareWire("anthropic", sem, actual)
    expect(r.match).toBe(false)
    expect(r.counts.content).toBeGreaterThanOrEqual(1)
  })
  test("unknown format is unsupported; truncated body cannot match", () => {
    expect(compareWire("unknown", sem, {}).supported).toBe(false)
    expect(compareWire("unknown", sem, {}).match).toBe(false)
    const predicted = semanticToWire("anthropic", sem)
    const t = compareWire("anthropic", sem, predicted, true)
    expect(t.truncated).toBe(true)
    expect(t.match).toBe(false)
    expect(t.diffs.length).toBe(0)
  })
})
