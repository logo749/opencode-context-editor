/**
 * "What you see is what you send" audit.
 *
 * The assembled record stores the PRE-policy semantic context; the captured
 * outbound body is the AI SDK's serialization of the POST-policy context. To
 * verify the panel's effective picture really equals what left the machine, we
 * re-serialize the EFFECTIVE semantic into the provider wire format ourselves
 * (`semanticToWire`) and byte-compare canonical JSON against the captured body.
 *
 * Differences are reported as path diffs. SDK-added wrapper fields (stream,
 * cache markers, block ids, generation params) are labelled `wrapper` so that
 * genuine CONTENT drift (a turn / tool / system text that differs) stands out.
 * Pure and SDK-free so it can be unit-tested directly.
 */
import { canonicalJSON, type WireFormat } from "./ir.js"
import type { SemanticMessage } from "./policy.js"

export interface WireDiff {
  readonly path: string
  readonly kind: "only-predicted" | "only-actual" | "changed"
  readonly predicted?: unknown
  readonly actual?: unknown
  /** true = SDK/provider wrapper field (expected), false = content drift. */
  readonly wrapper: boolean
}

export interface CompareResult {
  readonly match: boolean
  readonly supported: boolean
  readonly format: WireFormat
  readonly predictedBytes: number
  readonly actualBytes: number
  readonly truncated: boolean
  readonly diffs: WireDiff[]
  readonly counts: { onlyPredicted: number; onlyActual: number; changed: number; content: number; wrapper: number }
}

export interface PredictInput {
  readonly system: ReadonlyArray<{ text: string; [k: string]: unknown }>
  readonly messages: ReadonlyArray<SemanticMessage>
  readonly tools: ReadonlyArray<{ name: string; description: string; schema?: unknown }> | Record<string, { description: string; input?: unknown; schema?: unknown }>
  readonly options: Readonly<Record<string, unknown>>
  readonly model: string
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

const pName = (p: any): string => String(p.name ?? p.toolName ?? p.tool ?? "tool")
const pId = (p: any): string => String(p.toolCallId ?? p.id ?? p.toolID ?? p.call_id ?? "")
const pInput = (p: any): unknown => p.input ?? p.args ?? p.state?.input ?? {}
const pOutput = (p: any): string => {
  const r = p.result ?? p.output ?? p.state?.output
  return typeof r === "string" ? r : r === undefined ? "" : JSON.stringify(r)
}
const isResult = (p: any): boolean =>
  p.type === "tool-result" || p.type === "tool_result" ||
  (p.type === "tool" && (p.result !== undefined || p.output !== undefined || p.state?.output !== undefined))
const isCall = (p: any): boolean =>
  p.type === "tool-call" || p.type === "tool_use" || (p.type === "tool" && !isResult(p))

const toolList = (tools: PredictInput["tools"]) =>
  Array.isArray(tools)
    ? tools.map((t) => ({ name: t.name, description: t.description, schema: t.schema }))
    : Object.entries(tools).map(([name, t]) => ({ name, description: t.description, schema: t.schema ?? t.input }))

function paramsFor(format: WireFormat, options: Readonly<Record<string, unknown>>, model: string): Record<string, unknown> {
  const o = options ?? {}
  const base: Record<string, unknown> = { model }
  if (o.temperature !== undefined) base.temperature = o.temperature
  const mt = o.maxTokens ?? o.max_tokens ?? o.max_output_tokens
  if (format === "anthropic") {
    if (mt !== undefined) base.max_tokens = mt
    if (o.topP !== undefined) base.top_p = o.topP
    if (o.topK !== undefined) base.top_k = o.topK
    if (o.stopSequences !== undefined) base.stop_sequences = o.stopSequences
  } else if (format === "openai-chat") {
    if (mt !== undefined) base.max_tokens = mt
    if (o.topP !== undefined) base.top_p = o.topP
  } else if (format === "openai-responses") {
    if (mt !== undefined) base.max_output_tokens = mt
  }
  return base
}

/** Re-serialize the effective semantic context into a provider wire body. */
export function semanticToWire(format: WireFormat, sem: PredictInput): Record<string, unknown> {
  const params = paramsFor(format, sem.options, sem.model)
  const tools = toolList(sem.tools)
  if (format === "anthropic") {
    return {
      ...params,
      system: sem.system.map((b) => ({ type: "text", text: b.text })),
      tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema ?? {} })),
      messages: sem.messages.map((m) => ({
        role: m.role === "tool" ? "user" : m.role,
        content: (m.content ?? []).map((p: any) => {
          if (p.type === "text") return { type: "text", text: p.text ?? "" }
          if (isCall(p)) return { type: "tool_use", id: pId(p), name: pName(p), input: pInput(p) }
          if (isResult(p)) return { type: "tool_result", tool_use_id: pId(p), content: pOutput(p) }
          if (p.type === "reasoning") return { type: "thinking", thinking: p.text ?? "" }
          return { ...p }
        }),
      })),
    }
  }
  if (format === "openai-chat") {
    const messages: Record<string, unknown>[] = sem.system.map((b) => ({ role: "system", content: b.text }))
    for (const m of sem.messages) {
      const parts = m.content ?? []
      if (m.role === "tool") {
        const r = parts.find(isResult)
        messages.push({ role: "tool", tool_call_id: r ? pId(r) : "", content: r ? pOutput(r) : "" })
        continue
      }
      const texts = parts.filter((p: any) => p.type === "text").map((p: any) => p.text ?? "")
      const calls = parts.filter(isCall)
      const msg: Record<string, unknown> = { role: m.role, content: texts.length ? texts.join("\n") : null }
      if (calls.length) {
        msg.tool_calls = calls.map((p: any) => ({ id: pId(p), type: "function", function: { name: pName(p), arguments: JSON.stringify(pInput(p)) } }))
      }
      messages.push(msg)
    }
    return {
      ...params,
      messages,
      tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.schema ?? {} } })),
    }
  }
  if (format === "openai-responses") {
    const input: Record<string, unknown>[] = []
    for (const m of sem.messages) {
      for (const p of m.content ?? []) {
        if (p.type === "text") {
          input.push({ role: m.role === "assistant" ? "assistant" : "user", content: [{ type: m.role === "assistant" ? "output_text" : "input_text", text: p.text ?? "" }] })
        } else if (isCall(p)) {
          input.push({ type: "function_call", call_id: pId(p), name: pName(p), arguments: JSON.stringify(pInput(p)) })
        } else if (isResult(p)) {
          input.push({ type: "function_call_output", call_id: pId(p), output: pOutput(p) })
        }
      }
    }
    return {
      ...params,
      instructions: sem.system.map((b) => b.text).join("\n\n"),
      input,
      tools: tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.schema ?? {} })),
    }
  }
  return {}
}

/** Keys that the AI SDK / provider adds or renames around our semantic content. */
const WRAPPER_KEYS = new Set([
  "stream", "cache_control", "metadata", "tool_choice", "service_tier", "prompt_cache_key",
  "max_tokens", "max_output_tokens", "max_completion_tokens", "thinking", "reasoning",
  "id", "tool_use_id", "call_id", "toolCallId", "stop", "stop_sequences", "seed",
  "frequency_penalty", "presence_penalty", "top_k", "top_p", "anthropic-beta",
])
const isWrapperPath = (path: ReadonlyArray<string | number>): boolean =>
  path.some((seg) => typeof seg === "string" && WRAPPER_KEYS.has(seg))

const DIFF_CAP = 200
function walk(p: unknown, a: unknown, path: ReadonlyArray<string | number>, out: WireDiff[]): void {
  if (out.length >= DIFF_CAP) return
  const push = (kind: WireDiff["kind"], predicted?: unknown, actual?: unknown, at: ReadonlyArray<string | number> = path) => {
    if (out.length >= DIFF_CAP) return
    out.push({ path: at.join(".") || "(root)", kind, predicted, actual, wrapper: isWrapperPath(at) })
  }
  if (isObj(p) && isObj(a)) {
    const keys = [...new Set([...Object.keys(p), ...Object.keys(a)])].sort()
    for (const k of keys) {
      if (!(k in p)) push("only-actual", undefined, a[k], [...path, k])
      else if (!(k in a)) push("only-predicted", p[k], undefined, [...path, k])
      else walk(p[k], a[k], [...path, k], out)
    }
    return
  }
  if (Array.isArray(p) && Array.isArray(a)) {
    const n = Math.max(p.length, a.length)
    for (let i = 0; i < n; i++) {
      if (i >= p.length) push("only-actual", undefined, a[i], [...path, i])
      else if (i >= a.length) push("only-predicted", p[i], undefined, [...path, i])
      else walk(p[i], a[i], [...path, i], out)
    }
    return
  }
  if (canonicalJSON(p) !== canonicalJSON(a)) push("changed", p, a)
}

/** Byte-level (canonical JSON) comparison of predicted vs captured outbound body. */
export function compareWire(format: WireFormat, sem: PredictInput, actualBody: unknown, truncated = false): CompareResult {
  const supported = format !== "unknown"
  const predicted = supported ? semanticToWire(format, sem) : {}
  const predictedJSON = canonicalJSON(predicted)
  const actualJSON = canonicalJSON(actualBody)
  const match = supported && !truncated && predictedJSON === actualJSON
  const diffs: WireDiff[] = []
  if (!match && supported && !truncated) walk(predicted, actualBody, [], diffs)
  const counts = {
    onlyPredicted: diffs.filter((d) => d.kind === "only-predicted").length,
    onlyActual: diffs.filter((d) => d.kind === "only-actual").length,
    changed: diffs.filter((d) => d.kind === "changed").length,
    content: diffs.filter((d) => !d.wrapper).length,
    wrapper: diffs.filter((d) => d.wrapper).length,
  }
  return { match, supported, format, predictedBytes: predictedJSON.length, actualBytes: actualJSON.length, truncated, diffs, counts }
}
