import { Plugin } from "@opencode/plugin"
import { ContextEditor } from "./rpc.js"
import {
  type Policy,
  emptyPolicy,
  listTurns,
  applyPolicy,
  healPolicy,
  type SemanticContext,
  type SemanticMessage,
} from "./policy.js"
import { decode, detectFormat, roundTripOk, estimateTokens, type WireFormat } from "./ir.js"

const PLUGIN_ID = "context-editor"
const WIRE_CAP = 24
const BODY_LIMIT = 4 * 1024 * 1024

interface WireSnapshot {
  readonly id: string
  readonly ts: number
  readonly kind: string
  readonly format: WireFormat
  readonly url: string
  readonly model: string
  readonly lossless: boolean
  readonly headers: Record<string, string>
  readonly body: unknown
  readonly summary: {
    readonly systemBlocks: number
    readonly messages: number
    readonly tools: number
    readonly tokens: number
  }
}

interface SemanticView {
  readonly turns: ReturnType<typeof listTurns>
  readonly tools: Array<{ name: string; description: string; disabled: boolean }>
  readonly system: Array<{ text: string; tokens: number }>
  readonly options: Record<string, unknown>
}

const SECRET_HEADERS = new Set([
  "authorization", "x-api-key", "api-key", "cookie", "set-cookie",
  "proxy-authorization", "x-goog-api-key", "openai-api-key",
])

function redactHeaders(h: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  h.forEach((value, key) => {
    out[key] = SECRET_HEADERS.has(key.toLowerCase()) ? "«redacted»" : value
  })
  return out
}

const wireID = () => `w_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const policies = new Map<string, Policy>()
    const semantic = new Map<string, SemanticView>()
    const wire = new Map<string, WireSnapshot[]>()
    let emitChanged: (sessionID: string) => void = () => {}

    const storageKey = (sessionID: string) => `policy/${sessionID}`

    async function loadPolicy(sessionID: string): Promise<Policy> {
      const hit = policies.get(sessionID)
      if (hit) return hit
      const stored = (await ctx.storage.get(storageKey(sessionID))) as Policy | undefined
      const policy: Policy = stored && Array.isArray(stored.excludedTurns)
        ? {
            excludedTurns: stored.excludedTurns ?? [],
            disabledTools: stored.disabledTools ?? [],
            options: stored.options ?? {},
            updatedAt: stored.updatedAt ?? 0,
          }
        : emptyPolicy()
      policies.set(sessionID, policy)
      return policy
    }

    async function savePolicy(sessionID: string, policy: Policy): Promise<void> {
      policies.set(sessionID, policy)
      await ctx.storage.set(storageKey(sessionID), policy as never)
    }

    function pushWire(sessionID: string, snap: WireSnapshot): void {
      const list = wire.get(sessionID) ?? []
      list.push(snap)
      while (list.length > WIRE_CAP) list.shift()
      wire.set(sessionID, list)
    }

    // --- Semantic layer: capture the full view, then apply the policy ---
    await ctx.session.hook("context", async (event) => {
      try {
        const sessionID = event.sessionID
        const policy = await loadPolicy(sessionID)
        const messages = event.messages as unknown as SemanticMessage[]

        semantic.set(sessionID, {
          turns: listTurns(messages, policy),
          tools: Object.entries(event.tools).map(([name, t]) => ({
            name,
            description: t.description,
            disabled: policy.disabledTools.includes(name),
          })),
          system: event.system.map((s) => ({ text: s.text, tokens: estimateTokens(s.text) })),
          options: { ...event.options },
        })

        if (policy.excludedTurns.length || policy.disabledTools.length || Object.keys(policy.options).length) {
          const result = applyPolicy(event as unknown as SemanticContext, policy)
          event.messages = result.messages as unknown as typeof event.messages
        }
        void emitChanged(sessionID)
      } catch (err) {
        console.error(`[${PLUGIN_ID}] context hook:`, err)
      }
    })

    // --- Wire layer: capture the exact outbound request (read-only truth) ---
    await ctx.session.hook("http.request", async (event) => {
      try {
        const sessionID = event.sessionID
        const req = event.request
        const url = req.url
        let body: unknown = undefined
        const clone = req.clone()
        const text = await clone.text()
        if (text && text.length <= BODY_LIMIT) {
          try {
            body = JSON.parse(text)
          } catch {
            body = { _raw: text }
          }
        }
        const format = detectFormat(url, body)
        const ir = decode(format, body)
        const lossless = roundTripOk(format, body)
        const tokens =
          ir.system.reduce((n, s) => n + estimateTokens(s.text), 0) +
          ir.messages.reduce((n, m) => n + m.parts.reduce((k, p) => k + estimateTokens(p.text ?? ""), 0), 0)

        pushWire(sessionID, {
          id: wireID(),
          ts: Date.now(),
          kind: event.kind,
          format,
          url,
          model: ir.model,
          lossless,
          headers: redactHeaders(req.headers),
          body,
          summary: {
            systemBlocks: ir.system.length,
            messages: ir.messages.length,
            tools: ir.tools.length,
            tokens,
          },
        })
        void emitChanged(sessionID)
      } catch (err) {
        console.error(`[${PLUGIN_ID}] http.request hook:`, err)
      }
    })

    // --- Self-heal: compaction rewrites message ids, drop the stale policy ---
    await ctx.session.hook("compaction", async (event) => {
      try {
        const sessionID = event.sessionID
        policies.delete(sessionID)
        await ctx.storage.remove(storageKey(sessionID))
        void emitChanged(sessionID)
      } catch (err) {
        console.error(`[${PLUGIN_ID}] compaction hook:`, err)
      }
    })

    const registration = await ctx.rpc.register(ContextEditor, {
      getState: async (input) => {
        const { sessionID } = input as { sessionID: string }
        const policy = await loadPolicy(sessionID)
        const view = semantic.get(sessionID)
        const list = wire.get(sessionID) ?? []
        return {
          captured: view !== undefined,
          policy: policy as unknown as Record<string, unknown>,
          turns: (view?.turns ?? []) as unknown as Record<string, unknown>[],
          tools: (view?.tools ?? []) as unknown as Record<string, unknown>[],
          system: (view?.system ?? []) as unknown as Record<string, unknown>[],
          options: (view?.options ?? {}) as Record<string, unknown>,
          wire: list.map((w) => ({
            id: w.id, ts: w.ts, kind: w.kind, format: w.format,
            model: w.model, lossless: w.lossless, summary: w.summary,
          })) as unknown as Record<string, unknown>[],
        }
      },

      setPolicy: async (input) => {
        const { sessionID, excludedTurns, disabledTools, options } = input as {
          sessionID: string
          excludedTurns: string[]
          disabledTools: string[]
          options: Record<string, unknown>
        }
        let policy: Policy = {
          excludedTurns: [...excludedTurns],
          disabledTools: [...disabledTools],
          options: { ...options },
          updatedAt: Date.now(),
        }
        const view = semantic.get(sessionID)
        if (view) {
          const currentKey = view.turns.find((t) => t.current)?.key
          policy = {
            ...policy,
            excludedTurns: policy.excludedTurns.filter((k) => k !== currentKey),
          }
          const ctxLike: SemanticContext = {
            system: [],
            messages: view.turns.map((t) => ({ id: t.key, role: "user", content: [{ type: "text", text: t.preview }] })),
            tools: Object.fromEntries(view.tools.map((t) => [t.name, { description: t.description, input: {} }])),
            options: {},
          }
          policy = healPolicy(ctxLike, policy)
        }
        await savePolicy(sessionID, policy)
        void emitChanged(sessionID)
        return { policy: policy as unknown as Record<string, unknown> }
      },

      getWire: async (input, context) => {
        const { sessionID, wireID: id } = input as { sessionID: string; wireID: string }
        const snap = (wire.get(sessionID) ?? []).find((w) => w.id === id)
        if (!snap) return context.error("not_found", "Wire snapshot not found", { wireID: id })
        return { snapshot: snap as unknown as Record<string, unknown> }
      },
    })

    emitChanged = (sessionID) => void registration.events.emit("changed", { sessionID })

    return () => {
      policies.clear()
      semantic.clear()
      wire.clear()
    }
  },
})
