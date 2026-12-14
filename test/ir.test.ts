import { describe, expect, test } from "bun:test"
import { decode, detectFormat, encode, roundTripOk, canonicalJSON } from "../src/ir"

const anthropicBody = {
  model: "claude-sonnet-4-5",
  max_tokens: 8192,
  stream: true,
  system: [
    { type: "text", text: "You are OpenCode.", cache_control: { type: "ephemeral" } },
    { type: "text", text: "Project rules follow." },
  ],
  messages: [
    { role: "user", content: [{ type: "text", text: "Fix the bug" }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Looking at it." },
        { type: "tool_use", id: "toolu_01", name: "read", input: { path: "a.ts" } },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01", content: "file text" }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "hmm", signature: "sig" }] },
    { role: "user", content: [{ type: "text", text: "Also add a test" }] },
  ],
  tools: [
    { name: "read", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } },
    { name: "edit", description: "Edit a file", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } },
  ],
  temperature: 0.7,
  metadata: { user_id: "u1" },
  service_tier: "auto",
}

const chatBody = {
  model: "gpt-5.2",
  stream: true,
  messages: [
    { role: "system", content: "You are OpenCode." },
    { role: "user", content: [{ type: "text", text: "Fix the bug" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } }] },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } }],
    },
    { role: "tool", tool_call_id: "call_1", content: "file text" },
    { role: "user", content: "Also add a test" },
  ],
  tools: [
    { type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object" }, strict: true } },
  ],
  temperature: 0.7,
  max_completion_tokens: 4096,
  seed: 42,
  response_format: { type: "text" },
}

const responsesBody = {
  model: "gpt-5.2-codex",
  stream: true,
  instructions: "You are OpenCode.",
  input: [
    { role: "user", content: [{ type: "input_text", text: "Fix the bug" }] },
    { type: "function_call", call_id: "call_1", name: "read", arguments: '{"path":"a.ts"}' },
    { type: "function_call_output", call_id: "call_1", output: "file text" },
    { type: "reasoning", encrypted_content: "xxx", summary: [] },
    { role: "user", content: [{ type: "input_text", text: "Also add a test" }] },
  ],
  tools: [{ type: "function", name: "read", description: "Read a file", parameters: { type: "object" } }],
  temperature: 0.7,
  max_output_tokens: 4096,
  reasoning: { effort: "high" },
  text: { format: { type: "text" } },
  store: false,
}

describe("detectFormat", () => {
  test("by URL path", () => {
    expect(detectFormat("https://api.anthropic.com/v1/messages", {})).toBe("anthropic")
    expect(detectFormat("https://api.openai.com/v1/chat/completions", {})).toBe("openai-chat")
    expect(detectFormat("https://api.openai.com/v1/responses", {})).toBe("openai-responses")
    expect(detectFormat("https://gateway.example/v1/messages?beta=true", {})).toBe("anthropic")
  })
  test("by body shape fallback", () => {
    expect(detectFormat(undefined, anthropicBody)).toBe("anthropic")
    expect(detectFormat(undefined, chatBody)).toBe("openai-chat")
    expect(detectFormat(undefined, responsesBody)).toBe("openai-responses")
    expect(detectFormat(undefined, { foo: 1 })).toBe("unknown")
  })
})

describe("round-trip losslessness", () => {
  for (const [name, format, body] of [
    ["anthropic", "anthropic", anthropicBody],
    ["openai-chat", "openai-chat", chatBody],
    ["openai-responses", "openai-responses", responsesBody],
  ] as const) {
    test(`${name}: encode(decode(body)) == body, including unmodeled fields`, () => {
      expect(roundTripOk(format, body)).toBe(true)
      expect(canonicalJSON(encode(decode(format, body)))).toBe(canonicalJSON(body))
    })
    test(`${name}: malformed input never throws and is not editable`, () => {
      expect(roundTripOk(format, null)).toBe(false)
      expect(roundTripOk(format, "garbage")).toBe(false)
      expect(decode(format, 42).messages.length).toBe(0)
    })
  }
})

describe("decode extraction", () => {
  test("anthropic", () => {
    const ir = decode("anthropic", anthropicBody)
    expect(ir.system.length).toBe(2)
    expect(ir.system[0].cache).toEqual({ type: "ephemeral" })
    expect(ir.messages.length).toBe(5)
    expect(ir.messages[1].parts.map((p) => p.kind)).toEqual(["text", "toolCall"])
    expect(ir.messages[2].parts[0].kind).toBe("toolResult")
    expect(ir.messages[3].parts[0].kind).toBe("reasoning")
    expect(ir.tools.map((t) => t.name)).toEqual(["read", "edit"])
    expect(ir.params.max_tokens).toBe(8192)
    expect(ir.model).toBe("claude-sonnet-4-5")
  })
  test("openai-chat", () => {
    const ir = decode("openai-chat", chatBody)
    expect(ir.system.length).toBe(1)
    expect(ir.messages.length).toBe(5)
    expect(ir.messages[2].parts.some((p) => p.kind === "toolCall")).toBe(true)
    expect(ir.messages[3].parts.some((p) => p.kind === "toolResult")).toBe(true)
    expect(ir.tools[0].name).toBe("read")
    expect(ir.tools[0].schema).toEqual({ type: "object" })
  })
  test("openai-responses", () => {
    const ir = decode("openai-responses", responsesBody)
    expect(ir.system[0].text).toBe("You are OpenCode.")
    expect(ir.messages.length).toBe(5)
    expect(ir.messages[1].parts[0].kind).toBe("toolCall")
    expect(ir.messages[2].parts[0].kind).toBe("toolResult")
    expect(ir.tools[0].name).toBe("read")
  })
})

describe("surgical patches", () => {
  test("a text patch touches exactly one path", () => {
    const ir = decode("anthropic", anthropicBody)
    const target = ir.messages[0].parts[0]
    const out = encode(ir, [{ path: [...target.path, "text"], value: "EDITED" }])
    expect((out.messages as any)[0].content[0].text).toBe("EDITED")
    const restored = structuredClone(out) as any
    restored.messages[0].content[0].text = "Fix the bug"
    expect(canonicalJSON(restored)).toBe(canonicalJSON(anthropicBody))
  })
  test("a param patch preserves everything else", () => {
    const ir = decode("openai-chat", chatBody)
    const out = encode(ir, [{ path: ["temperature"], value: 0.1 }])
    expect(out.temperature).toBe(0.1)
    expect(out.seed).toBe(42)
    expect(out.response_format).toEqual({ type: "text" })
  })
  test("unknown top-level fields survive any patch", () => {
    const ir = decode("anthropic", anthropicBody)
    const out = encode(ir, [{ path: ["max_tokens"], value: 1024 }])
    expect(out.service_tier).toBe("auto")
    expect(out.metadata).toEqual({ user_id: "u1" })
  })
})
