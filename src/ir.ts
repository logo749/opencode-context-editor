/**
 * Intermediate Representation (IR) for the three provider wire formats.
 *
 * Design invariant: losslessness by pass-through. `decode` normalizes a wire
 * body into a display tree while keeping the original `raw` object. `encode`
 * clones `raw` and applies only explicit path patches (the user's edits), so
 * every byte the user did not touch is preserved verbatim. With no patches,
 * `encode(decode(body))` deep-equals `body` for any input — this is the
 * round-trip gate that decides whether a request is editable.
 */

export type WireFormat = "anthropic" | "openai-chat" | "openai-responses" | "unknown"

export type Path = ReadonlyArray<string | number>

export interface Patch {
  readonly path: Path
  readonly value: unknown
}

export type PartKind = "text" | "image" | "toolCall" | "toolResult" | "reasoning" | "other"

export interface IRPart {
  readonly kind: PartKind
  readonly text?: string
  readonly name?: string
  readonly toolID?: string
  readonly mime?: string
  /** JSON path of this part inside the raw body. */
  readonly path: Path
  readonly raw: unknown
}

export interface IRMessage {
  readonly role: string
  readonly parts: IRPart[]
  readonly path: Path
  readonly raw: unknown
}

export interface IRTool {
  readonly name: string
  readonly description?: string
  readonly schema: unknown
  readonly path: Path
  readonly raw: unknown
}

export interface IRSystemBlock {
  readonly text: string
  readonly path: Path
  readonly cache?: unknown
  readonly raw: unknown
}

export interface CanonicalRequest {
  readonly format: WireFormat
  readonly model: string
  readonly stream: boolean
  readonly params: Record<string, unknown>
  readonly system: IRSystemBlock[]
  readonly messages: IRMessage[]
  readonly tools: IRTool[]
  readonly raw: Record<string, unknown>
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const clone = <T>(v: T): T => structuredClone(v)

/** Detect the wire format from the request URL path, falling back to body shape. */
export function detectFormat(url: string | undefined, body: unknown): WireFormat {
  const path = (url ?? "").split("?")[0]
  if (/\/v1\/messages$/.test(path) || /\/messages$/.test(path)) return "anthropic"
  if (/\/chat\/completions$/.test(path)) return "openai-chat"
  if (/\/responses$/.test(path)) return "openai-responses"
  if (isObj(body)) {
    if (Array.isArray(body.input) || typeof body.instructions === "string") return "openai-responses"
    if (Array.isArray(body.messages) && (body.tools === undefined || Array.isArray(body.tools))) {
      const hasAnthropicSystem = "system" in body && !body.messages.some((m: any) => m?.role === "system")
      if (hasAnthropicSystem || body.max_tokens !== undefined) return "anthropic"
      return "openai-chat"
    }
  }
  return "unknown"
}

function partsFromAnthropicContent(content: unknown, base: Path): IRPart[] {
  if (typeof content === "string") {
    return [{ kind: "text", text: content, path: base, raw: content }]
  }
  if (!Array.isArray(content)) return []
  return content.map((block, i) => {
    const path = [...base, i]
    if (!isObj(block)) return { kind: "other", path, raw: block }
    switch (block.type) {
      case "text":
        return { kind: "text", text: String(block.text ?? ""), path, raw: block }
      case "image":
        return { kind: "image", mime: (block.source as any)?.media_type, path, raw: block }
      case "tool_use":
        return { kind: "toolCall", name: String(block.name ?? ""), toolID: String(block.id ?? ""), path, raw: block }
      case "tool_result":
        return { kind: "toolResult", toolID: String(block.tool_use_id ?? ""), path, raw: block }
      case "thinking":
        return { kind: "reasoning", text: String(block.thinking ?? ""), path, raw: block }
      default:
        return { kind: "other", path, raw: block }
    }
  })
}

function partsFromChatContent(content: unknown, base: Path): IRPart[] {
  if (typeof content === "string") {
    return content ? [{ kind: "text", text: content, path: base, raw: content }] : []
  }
  if (!Array.isArray(content)) return []
  return content.map((block, i) => {
    const path = [...base, i]
    if (!isObj(block)) return { kind: "other", path, raw: block }
    if (block.type === "text") return { kind: "text", text: String(block.text ?? ""), path, raw: block }
    if (block.type === "image_url") return { kind: "image", path, raw: block }
    return { kind: "other", path, raw: block }
  })
}

function partsFromResponsesContent(content: unknown, base: Path): IRPart[] {
  if (typeof content === "string") {
    return [{ kind: "text", text: content, path: base, raw: content }]
  }
  if (!Array.isArray(content)) return []
  return content.map((block, i) => {
    const path = [...base, i]
    if (!isObj(block)) return { kind: "other", path, raw: block }
    if (block.type === "input_text" || block.type === "output_text" || block.type === "text")
      return { kind: "text", text: String(block.text ?? ""), path, raw: block }
    if (block.type === "input_image") return { kind: "image", path, raw: block }
    return { kind: "other", path, raw: block }
  })
}

/** Decode a wire body into the canonical IR. Never throws on malformed input. */
export function decode(format: WireFormat, body: unknown): CanonicalRequest {
  const raw = isObj(body) ? body : {}
  const model = String(raw.model ?? "")
  const stream = raw.stream === true
  const params: Record<string, unknown> = {}
  for (const key of [
    "temperature", "top_p", "top_k", "max_tokens", "max_output_tokens", "max_completion_tokens",
    "tool_choice", "stop", "stop_sequences", "seed", "thinking", "reasoning", "metadata",
    "frequency_penalty", "presence_penalty", "service_tier", "prompt_cache_key",
  ]) {
    if (key in raw) params[key] = raw[key]
  }

  const system: IRSystemBlock[] = []
  const messages: IRMessage[] = []
  const tools: IRTool[] = []

  if (format === "anthropic") {
    const sys = raw.system
    if (typeof sys === "string") {
      system.push({ text: sys, path: ["system"], raw: sys })
    } else if (Array.isArray(sys)) {
      sys.forEach((b, i) => {
        if (isObj(b) && b.type === "text")
          system.push({ text: String(b.text ?? ""), path: ["system", i], cache: b.cache_control, raw: b })
      })
    }
    const msgs = Array.isArray(raw.messages) ? raw.messages : []
    msgs.forEach((m, i) => {
      if (!isObj(m)) return
      const path = ["messages", i]
      messages.push({ role: String(m.role ?? ""), parts: partsFromAnthropicContent(m.content, [...path, "content"]), path, raw: m })
    })
    const ts = Array.isArray(raw.tools) ? raw.tools : []
    ts.forEach((t, i) => {
      if (!isObj(t)) return
      tools.push({ name: String(t.name ?? ""), description: t.description as string | undefined, schema: t.input_schema, path: ["tools", i], raw: t })
    })
  } else if (format === "openai-chat") {
    const msgs = Array.isArray(raw.messages) ? raw.messages : []
    msgs.forEach((m, i) => {
      if (!isObj(m)) return
      const path = ["messages", i]
      const role = String(m.role ?? "")
      const parts = partsFromChatContent(m.content, [...path, "content"])
      if (role === "system" || role === "developer") {
        for (const p of parts) if (p.kind === "text") system.push({ text: p.text ?? "", path: p.path, raw: p.raw })
      }
      if (Array.isArray(m.tool_calls)) {
        m.tool_calls.forEach((tc: any, j: number) => {
          if (isObj(tc)) parts.push({ kind: "toolCall", name: (tc.function as any)?.name, toolID: String(tc.id ?? ""), path: [...path, "tool_calls", j], raw: tc })
        })
      }
      if (role === "tool") {
        parts.push({ kind: "toolResult", toolID: String(m.tool_call_id ?? ""), path: [...path, "content"], raw: m.content })
      }
      messages.push({ role, parts, path, raw: m })
    })
    const ts = Array.isArray(raw.tools) ? raw.tools : []
    ts.forEach((t, i) => {
      if (!isObj(t)) return
      const fn: Record<string, unknown> = isObj(t.function) ? t.function : t
      tools.push({ name: String(fn.name ?? ""), description: fn.description as string | undefined, schema: fn.parameters, path: ["tools", i], raw: t })
    })
  } else if (format === "openai-responses") {
    if (typeof raw.instructions === "string") system.push({ text: raw.instructions, path: ["instructions"], raw: raw.instructions })
    const input = Array.isArray(raw.input) ? raw.input : []
    input.forEach((m, i) => {
      if (!isObj(m)) return
      const path = ["input", i]
      if (m.type === "function_call") {
        messages.push({ role: "assistant", parts: [{ kind: "toolCall", name: String(m.name ?? ""), toolID: String(m.call_id ?? ""), path, raw: m }], path, raw: m })
      } else if (m.type === "function_call_output") {
        messages.push({ role: "tool", parts: [{ kind: "toolResult", toolID: String(m.call_id ?? ""), path, raw: m }], path, raw: m })
      } else {
        messages.push({ role: String(m.role ?? ""), parts: partsFromResponsesContent(m.content, [...path, "content"]), path, raw: m })
      }
    })
    const ts = Array.isArray(raw.tools) ? raw.tools : []
    ts.forEach((t, i) => {
      if (!isObj(t)) return
      tools.push({ name: String(t.name ?? ""), description: t.description as string | undefined, schema: t.parameters, path: ["tools", i], raw: t })
    })
  }

  return { format, model, stream, params, system, messages, tools, raw }
}

function setPath(obj: Record<string, unknown>, path: Path, value: unknown): void {
  if (path.length === 0) return
  let cur: any = obj
  for (let i = 0; i < path.length - 1; i++) {
    const k = path[i]
    if (cur[k] === undefined || cur[k] === null) return
    cur = cur[k]
  }
  cur[path[path.length - 1]] = value
}

/**
 * Encode the IR back to a wire body. Starts from a deep clone of `raw` and
 * applies only the explicit patches, so untouched bytes pass through verbatim.
 */
export function encode(ir: CanonicalRequest, patches: readonly Patch[] = []): Record<string, unknown> {
  const out = clone(ir.raw)
  for (const p of patches) setPath(out, p.path, p.value)
  return out
}

function canonicalize(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalize)
  if (isObj(v)) {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(v).sort()) out[k] = canonicalize(v[k])
    return out
  }
  return v
}

export const canonicalJSON = (v: unknown): string => JSON.stringify(canonicalize(v))

/** The lossless gate: a request is editable only if encode(decode(body)) == body. */
export function roundTripOk(format: WireFormat, body: unknown): boolean {
  try {
    return canonicalJSON(encode(decode(format, body))) === canonicalJSON(body)
  } catch {
    return false
  }
}

/** Rough token estimate for relative comparison only (not a billing figure). */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4)
