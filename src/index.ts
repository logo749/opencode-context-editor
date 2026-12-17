import { Plugin } from "@opencode/plugin"
import { writeFileSync, mkdirSync, appendFileSync, readFileSync, readdirSync } from "node:fs"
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

// In-process shared state (multiple plugin instances of ONE server process).
const shared = {
  policies: new Map<string, Policy>(),
  semantic: new Map<string, SemanticView>(),
  wire: new Map<string, WireSnapshot[]>(),
  logs: [] as LogEntry[],
  hookCounts: { context: 0, "http.request": 0, compaction: 0 } as Record<string, number>,
  instances: [] as Array<{ instance: string; location: string; appVersion: string; ts: number }>,
  listeners: new Set<(sessionID: string) => void>(),
}

// CROSS-PROCESS bus. Verified on a real desktop: the instance whose hooks fire
// (session's project location) lives in a DIFFERENT process from the instance that
// answers the GUI's RPC (home location). Module memory cannot bridge processes, so
// captures / policies / logs / instances are ALSO persisted under a shared temp dir
// that every process reads and writes. CE_SHARED_DIR overrides it (used by tests).
const SHARED_DIR = process.env.CE_SHARED_DIR ?? join(tmpdir(), "opencode-context-editor")
const CAP_DIR = join(SHARED_DIR, "captures")
const POL_DIR = join(SHARED_DIR, "policy")
const LOG_PATH = join(SHARED_DIR, "logs.jsonl")
const INST_PATH = join(SHARED_DIR, "instances.jsonl")

function ensureDirs() {
  mkdirSync(CAP_DIR, { recursive: true })
  mkdirSync(POL_DIR, { recursive: true })
}
function writeCapture(sid: string, instance: string, location: string) {
  try {
    ensureDirs()
    writeFileSync(
      join(CAP_DIR, `${sid}.json`),
      JSON.stringify({ ts: Date.now(), instance, location, semantic: shared.semantic.get(sid) ?? null, wire: shared.wire.get(sid) ?? [] }),
    )
  } catch {}
}
function readCapture(sid: string): { semantic: SemanticView | null; wire: WireSnapshot[] } | null {
  try {
    return JSON.parse(readFileSync(join(CAP_DIR, `${sid}.json`), "utf8"))
  } catch {
    return null
  }
}
function writePolicyFile(sid: string, p: Policy) {
  try {
    ensureDirs()
    writeFileSync(join(POL_DIR, `${sid}.json`), JSON.stringify(p))
  } catch {}
}
function readPolicyFile(sid: string): Policy | null {
  try {
    return JSON.parse(readFileSync(join(POL_DIR, `${sid}.json`), "utf8"))
  } catch {
    return null
  }
}
function appendSharedLog(entry: LogEntry) {
  try {
    ensureDirs()
    appendFileSync(LOG_PATH, JSON.stringify(entry) + "\n")
  } catch {}
}
function readSharedLogs(): LogEntry[] {
  try {
    return readFileSync(LOG_PATH, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .slice(-LOG_CAP)
      .map((l) => {
        try {
          return JSON.parse(l) as LogEntry
        } catch {
          return null
        }
      })
      .filter((x): x is LogEntry => x !== null)
  } catch {
    return []
  }
}
function appendSharedInstance(rec: { instance: string; location: string; appVersion: string; ts: number }) {
  try {
    ensureDirs()
    appendFileSync(INST_PATH, JSON.stringify(rec) + "\n")
  } catch {}
}
function readSharedInstances() {
  try {
    return readFileSync(INST_PATH, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .slice(-12)
      .map((l) => {
        try {
          return JSON.parse(l)
        } catch {
          return null
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}
function deriveCounts(logs: LogEntry[]) {
  const c: Record<string, number> = { context: 0, "http.request": 0, compaction: 0 }
  for (const l of logs) {
    if (l.event === "context.enter") c.context++
    else if (l.event === "http.enter") c["http.request"]++
    else if (l.event === "compaction.hook") c.compaction++
  }
  return c
}
function capturedFromDisk(): string[] {
  try {
    return readdirSync(CAP_DIR).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5))
  } catch {
    return []
  }
}

// Optional extra dump target + always-on per-instance snapshot for manual debugging.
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
    mkdirSync(SHARED_DIR, { recursive: true })
    writeFileSync(join(SHARED_DIR, "latest.json"), payload)
    if (currentInstance) writeFileSync(join(SHARED_DIR, `${currentInstance}.json`), payload)
  } catch {}
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const instance = Math.random().toString(36).slice(2, 8)
    currentInstance = instance
    const location = ctx.location?.directory ?? "?"
    const appVersion = ctx.app?.version ?? "?"
    const rec = { instance, location, appVersion, ts: Date.now() }
    shared.instances.push(rec)
    while (shared.instances.length > 12) shared.instances.shift()
    appendSharedInstance(rec)
    const policies = shared.policies
    const semantic = shared.semantic
    const wire = shared.wire
    const emitChanged = (sessionID: string) => {
      for (const fn of shared.listeners) fn(sessionID)
    }

    const logs = shared.logs
    const hookCounts = shared.hookCounts
    const log = (level: LogEntry["level"], event: string, sessionID?: string, detail?: string) => {
      const entry: LogEntry = {
        ts: Date.now(),
        level,
        event,
        ...(sessionID !== undefined ? { sessionID } : {}),
        ...(detail !== undefined ? { detail } : {}),
      }
      logs.push(entry)
      while (logs.length > LOG_CAP) logs.shift()
      appendSharedLog(entry)
      dump()
    }

    const storageKey = (sessionID: string) => `policy/${sessionID}`
    const cleanOptions = (o: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))

    async function loadPolicy(sessionID: string): Promise<Policy> {
      const hit = policies.get(sessionID)
      if (hit) return hit
      // Disk first (cross-process truth), then per-server storage, then empty.
      const disk = readPolicyFile(sessionID)
      const stored = disk ?? ((await ctx.storage.get(storageKey(sessionID))) as Policy | undefined)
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
      writePolicyFile(sessionID, policy)
      await ctx.storage.set(storageKey(sessionID), policy as never)
    }

    function pushWire(sessionID: string, snap: WireSnapshot): void {
      const list = wire.get(sessionID) ?? []
      list.push(snap)
      while (list.length > WIRE_CAP) list.shift()
      wire.set(sessionID, list)
    }

    // --- Semantic layer ---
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
        writeCapture(sessionID, instance, location)
        void emitChanged(sessionID)
      } catch (err) {
        log("error", "context.error", event.sessionID, String(err))
        console.error(`[${PLUGIN_ID}] context hook:`, err)
      }
    })

    // --- Wire layer ---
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
        writeCapture(sessionID, instance, location)
        void emitChanged(sessionID)
      } catch (err) {
        log("error", "http.error", event.sessionID, String(err))
        console.error(`[${PLUGIN_ID}] http.request hook:`, err)
      }
    })

    // --- Self-heal ---
    await ctx.session.hook("compaction", async (event) => {
      try {
        const sessionID = event.sessionID
        hookCounts.compaction++
        log("info", "compaction.hook", sessionID, "policy cleared")
        policies.delete(sessionID)
        writePolicyFile(sessionID, emptyPolicy())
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
        let view = semantic.get(sessionID)
        let list = wire.get(sessionID)
        if (!view) {
          // Cross-process: hydrate from the capture written by the hook-firing process.
          const cap = readCapture(sessionID)
          if (cap?.semantic) {
            view = cap.semantic
            semantic.set(sessionID, view)
            if (cap.wire) wire.set(sessionID, cap.wire)
            list = cap.wire ?? []
          }
        }
        list = list ?? []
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
        const view = semantic.get(sessionID) ?? readCapture(sessionID)?.semantic ?? undefined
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
        let snap = (wire.get(sessionID) ?? []).find((w) => w.id === id)
        if (!snap) snap = (readCapture(sessionID)?.wire ?? []).find((w) => w.id === id)
        if (!snap) {
          log("warn", "rpc.getWire", sessionID, `not_found wireID=${id}`)
          return context.error("not_found", "Wire snapshot not found", { wireID: id })
        }
        log("info", "rpc.getWire", sessionID, `wireID=${id} format=${snap.format}`)
        return { snapshot: snap as unknown as Record<string, unknown> }
      },

      getLogs: async () => {
        const diskLogs = readSharedLogs()
        const logsOut = diskLogs.length ? diskLogs : (logs as unknown as LogEntry[])
        const diskInst = readSharedInstances()
        const counts = diskLogs.length ? deriveCounts(diskLogs) : hookCounts
        const caps = capturedFromDisk()
        return {
          logs: logsOut as unknown as Record<string, unknown>[],
          debug: {
            pluginID: PLUGIN_ID,
            instance,
            location,
            appVersion,
            instances: diskInst.length ? diskInst : shared.instances,
            hookCounts: counts,
            capturedSessions: caps.length ? caps : [...semantic.keys()],
            wireSessions: caps.length ? caps : [...wire.keys()],
            logCount: logsOut.length,
          } as unknown as Record<string, unknown>,
        }
      },
    })

    log("info", "setup", undefined, `hooks registered: context, http.request, compaction; rpc id=${PLUGIN_ID}; server=${location} v${appVersion} inst=${instance}; instances=${shared.instances.length}; sharedDir=${SHARED_DIR}`)

    const notify = (sessionID: string) => void registration.events.emit("changed", { sessionID })
    shared.listeners.add(notify)

    return () => {
      shared.listeners.delete(notify)
      const i = shared.instances.findIndex((x) => x.instance === instance)
      if (i >= 0) shared.instances.splice(i, 1)
    }
  },
})