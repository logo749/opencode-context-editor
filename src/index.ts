import { Plugin } from "@opencode/plugin"
import { writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
const LOG_CAP = 200

interface LogEntry {
  readonly ts: number
  readonly level: "info" | "warn" | "error"
  readonly event: string
  readonly sessionID?: string
  readonly detail?: string
}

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

// Process-wide shared state. The desktop sidecar loads one plugin instance per
// location (home + each project directory). Hooks fire in the instance of the
// session's location, while an RPC call may be answered by a different instance;
// per-setup closures would keep those captures invisible to each other. Sharing
// state across instances of the same server process fixes that, and a shared
// listener bus lets any instance's change reach every registration's events.
const shared = {
  policies: new Map<string, Policy>(),
  semantic: new Map<string, SemanticView>(),
  wire: new Map<string, WireSnapshot[]>(),
  logs: [] as LogEntry[],
  hookCounts: { context: 0, "http.request": 0, compaction: 0 } as Record<string, number>,
  instances: [] as Array<{ instance: string; location: string; appVersion: string; ts: number }>,
  listeners: new Set<(sessionID: string) => void>(),
}

// Optional on-disk diagnostics for headless / no-GUI debugging: set CE_DEBUG_FILE
// to a path and every log line also snapshots counts/captures/instances there.
// Independently of that env var, we ALWAYS write a snapshot under the OS temp dir
// (per instance + latest.json) so a desktop user can inspect whether hooks fire at
// all, and in which process/location, without any configuration.
const DEBUG_FILE = process.env.CE_DEBUG_FILE
let currentInstance = ""
function dump() {
  const payload = JSON.stringify(
    {
      hookCounts: shared.hookCounts,
      captured: [...shared.semantic.keys()],
      wireSessions: [...shared.wire.keys()],
      instances: shared.instances,
      logs: shared.logs.slice(-60),
    },
    null,
    2,
  )
  if (DEBUG_FILE) {
    try {
      writeFileSync(DEBUG_FILE, payload)
    } catch {}
  }
  try {
    const dir = join(tmpdir(), "opencode-context-editor")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "latest.json"), payload)
    if (currentInstance) writeFileSync(join(dir, `${currentInstance}.json`), payload)
  } catch {}
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    // Per-load identity + location. Per the GUI docs, ctx.client.rpc always targets
    // the desktop app's OWN server, while context/http hooks fire on whichever server
    // runs the session's agent loop. Exposing this identity lets the Log tab reveal a
    // mismatch (RPC answered here, but hooks fire on a different server instance).
    const instance = Math.random().toString(36).slice(2, 8)
    currentInstance = instance
    const location = ctx.location?.directory ?? "?"
    const appVersion = ctx.app?.version ?? "?"
    shared.instances.push({ instance, location, appVersion, ts: Date.now() })
    while (shared.instances.length > 12) shared.instances.shift()
    const policies = shared.policies
    const semantic = shared.semantic
    const wire = shared.wire
    const emitChanged = (sessionID: string) => {
      for (const fn of shared.listeners) fn(sessionID)
    }

    // Diagnostic log (process-wide ring buffer, all instances/sessions) + hook counters.
    const logs = shared.logs
    const hookCounts = shared.hookCounts
    const log = (level: LogEntry["level"], event: string, sessionID?: string, detail?: string) => {
      // Omit undefined keys: the RPC output validator rejects non-JSON values
      // (undefined) anywhere in the payload, e.g. logs[0].sessionID for "setup".
      logs.push({
        ts: Date.now(),
        level,
        event,
        ...(sessionID !== undefined ? { sessionID } : {}),
        ...(detail !== undefined ? { detail } : {}),
      })
      while (logs.length > LOG_CAP) logs.shift()
      dump()
    }

    const storageKey = (sessionID: string) => `policy/${sessionID}`

    // Drop undefined-valued keys so RPC output stays pure JSON.
    const cleanOptions = (o: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))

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
        hookCounts.context++
        log("info", "context.enter", sessionID)
        const policy = await loadPolicy(sessionID)
        const messages = event.messages as unknown as SemanticMessage[]
        log("info", "context.hook", sessionID, `agent=${event.agent} msgs=${messages.length} users=${messages.filter((m) => m.role === "user").length} tools=${Object.keys(event.tools).length}`)

        semantic.set(sessionID, {
          turns: listTurns(messages, policy),
          tools: Object.entries(event.tools).map(([name, t]) => ({
            name,
            description: t.description,
            disabled: policy.disabledTools.includes(name),
          })),
          system: event.system.map((s) => ({ text: s.text, tokens: estimateTokens(s.text) })),
          options: cleanOptions({ ...event.options }),
        })

        if (policy.excludedTurns.length || policy.disabledTools.length || Object.keys(policy.options).length) {
          const result = applyPolicy(event as unknown as SemanticContext, policy)
          event.messages = result.messages as unknown as typeof event.messages
        }
        void emitChanged(sessionID)
      } catch (err) {
        log("error", "context.error", event.sessionID, String(err))
        console.error(`[${PLUGIN_ID}] context hook:`, err)
      }
    })

    // --- Wire layer: capture the exact outbound request (read-only truth) ---
    await ctx.session.hook("http.request", async (event) => {
      try {
        const sessionID = event.sessionID
        hookCounts["http.request"]++
        log("info", "http.enter", sessionID, `kind=${event.kind} url=${event.request.url}`)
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
        log("info", "http.hook", sessionID, `kind=${event.kind} format=${format} lossless=${lossless} url=${url}`)
        void emitChanged(sessionID)
      } catch (err) {
        log("error", "http.error", event.sessionID, String(err))
        console.error(`[${PLUGIN_ID}] http.request hook:`, err)
      }
    })

    // --- Self-heal: compaction rewrites message ids, drop the stale policy ---
    await ctx.session.hook("compaction", async (event) => {
      try {
        const sessionID = event.sessionID
        hookCounts.compaction++
        log("info", "compaction.hook", sessionID, "policy cleared")
        policies.delete(sessionID)
        await ctx.storage.remove(storageKey(sessionID))
        void emitChanged(sessionID)
      } catch (err) {
        log("error", "compaction.error", event.sessionID, String(err))
        console.error(`[${PLUGIN_ID}] compaction hook:`, err)
      }
    })

    const registration = await ctx.rpc.register(ContextEditor, {
      getState: async (input) => {
        const { sessionID } = input as { sessionID: string }
        const policy = await loadPolicy(sessionID)
        const view = semantic.get(sessionID)
        const list = wire.get(sessionID) ?? []
        log("info", "rpc.getState", sessionID, `captured=${view !== undefined} turns=${view?.turns.length ?? 0} wire=${list.length} capturedSessions=[${[...semantic.keys()].join(",")}]`)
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
        log("info", "rpc.setPolicy", sessionID, `exclude=${excludedTurns.length} disable=${disabledTools.length} options=${Object.keys(options).length}`)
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
        if (!snap) {
          log("warn", "rpc.getWire", sessionID, `not_found wireID=${id}`)
          return context.error("not_found", "Wire snapshot not found", { wireID: id })
        }
        log("info", "rpc.getWire", sessionID, `wireID=${id} format=${snap.format}`)
        return { snapshot: snap as unknown as Record<string, unknown> }
      },

      getLogs: async () => {
        return {
          logs: logs as unknown as Record<string, unknown>[],
          debug: {
            pluginID: PLUGIN_ID,
            instance,
            location,
            appVersion,
            instances: shared.instances,
            hookCounts,
            capturedSessions: [...semantic.keys()],
            wireSessions: [...wire.keys()],
            logCount: logs.length,
          } as unknown as Record<string, unknown>,
        }
      },
    })

    log("info", "setup", undefined, `hooks registered: context, http.request, compaction; rpc id=${PLUGIN_ID}; server=${location} v${appVersion} inst=${instance}; instances=${shared.instances.length}`)

    const notify = (sessionID: string) => void registration.events.emit("changed", { sessionID })
    shared.listeners.add(notify)

    return () => {
      shared.listeners.delete(notify)
      const i = shared.instances.findIndex((x) => x.instance === instance)
      if (i >= 0) shared.instances.splice(i, 1)
    }
  },
})