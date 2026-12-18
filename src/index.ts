import { Plugin } from "@opencode/plugin"
import { gunzipSync, inflateSync, brotliDecompressSync } from "node:zlib"
import { ContextEditor } from "./rpc.js"
import {
  type Policy,
  emptyPolicy,
  listTurns,
  applyPolicy,
  healPolicy,
  withNotes,
  composeTokens,
  contextLimit,
  BLOAT_DELTA,
  type SemanticContext,
  type SemanticMessage,
} from "./policy.js"
import { decode, detectFormat, roundTripOk, estimateTokens } from "./ir.js"
import { compareWire } from "./predict.js"
import * as store from "./store.js"

const PLUGIN_ID = "context-editor"
const LOG_CAP = 200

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
const rid = () => `r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
const cleanOptions = (o: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))

// Disk is the single source of truth (see store.ts). Hooks append; RPC reads the
// same per-user directory from whichever process answers, so capture state never
// depends on process/instance identity. Memory holds only the policy cache.
const policyCache = new Map<string, Policy>()
const listeners = new Set<(sessionID: string) => void>()

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const instance = Math.random().toString(36).slice(2, 8)
    const location = ctx.location?.directory ?? "?"
    const appVersion = ctx.app?.version ?? "?"
    store.appendInstance({ instance, location, appVersion, ts: Date.now() })

    const log = (level: "info" | "warn" | "error", event: string, sessionID?: string, detail?: string) => {
      store.appendLog({
        ts: Date.now(),
        level,
        event,
        ...(sessionID !== undefined ? { sessionID } : {}),
        ...(detail !== undefined ? { detail } : {}),
      })
    }
    const emitChanged = (sessionID: string) => {
      for (const fn of listeners) fn(sessionID)
    }
    const storageKey = (sessionID: string) => `policy/${sessionID}`

    async function loadPolicy(sessionID: string): Promise<Policy> {
      const hit = policyCache.get(sessionID)
      if (hit) return hit
      const disk = store.readPolicy(sessionID)
      const stored = disk ?? ((await ctx.storage.get(storageKey(sessionID))) as Policy | undefined)
      const policy: Policy = stored && Array.isArray(stored.excludedTurns)
        ? {
            excludedTurns: stored.excludedTurns ?? [],
            disabledTools: stored.disabledTools ?? [],
            options: stored.options ?? {},
            noteEnabled: stored.noteEnabled ?? true,
            updatedAt: stored.updatedAt ?? 0,
          }
        : emptyPolicy()
      policyCache.set(sessionID, policy)
      return policy
    }
    async function savePolicy(sessionID: string, policy: Policy): Promise<void> {
      policyCache.set(sessionID, policy)
      store.writePolicy(sessionID, policy)
      await ctx.storage.set(storageKey(sessionID), policy as never)
    }
    function latestAssembled(sessionID: string) {
      const reqs = store.readRequests(sessionID)
      for (let i = reqs.length - 1; i >= 0; i--) {
        const r = reqs[i]
        if (r.type === "assembled") return r
      }
      return undefined
    }
    function reconstruct(sessionID: string) {
      const a = latestAssembled(sessionID)
      if (!a) return undefined
      return {
        rec: a,
        messages: store.readMessages(sessionID, a.messageHashes) as SemanticMessage[],
        system: store.readSystem(sessionID, a.systemHash),
        tools: a.tools,
        options: a.options,
      }
    }

    // --- Semantic layer: append assembled record, then apply policy ---
    await ctx.session.hook("context", async (event) => {
      try {
        const sessionID = event.sessionID
        log("info", "context.enter", sessionID)
        const policy = await loadPolicy(sessionID)
        const messages = event.messages as unknown as SemanticMessage[]
        // Auto-inject every non-empty session note as trailing system blocks
        // (tail append keeps the preceding prefix cache intact). Recorded below
        // so the UI shows them. Master switch = policy.noteEnabled.
        const entries = store
          .listNotes(sessionID)
          .map((n) => ({ name: n.name, text: store.readNote(sessionID, n.name) }))
          .filter((n) => n.text.trim().length > 0)
        const injected = withNotes(event.system as any[], entries, policy.noteEnabled)
        if (injected.length !== (event.system as any[]).length) {
          event.system = injected as unknown as typeof event.system
          log("info", "note.inject", sessionID, `notes=${entries.length} bytes=${entries.reduce((a, n) => a + n.text.length, 0)}`)
        }
        const systemHash = store.writeSystem(sessionID, event.system as any)
        const messageHashes = store.writeMessages(sessionID, messages as any[])
        const requestID = rid()
        store.recordAssembled(sessionID, {
          requestID,
          at: Date.now(),
          kind: "context",
          model: String(event.model ?? ""),
          agent: String(event.agent ?? ""),
          tools: Object.entries(event.tools).map(([name, t]) => ({ name, description: t.description, schema: (t as any).input })),
          systemHash,
          messageHashes,
          bytes: JSON.stringify(messages).length + JSON.stringify(event.system).length,
          options: cleanOptions({ ...event.options }),
          comp: composeTokens(event.system as any, messages, event.tools as any),
        })
        log("info", "context.hook", sessionID, `agent=${event.agent} msgs=${messages.length} tools=${Object.keys(event.tools).length}`)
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

    // --- Wire layer: append http record + content-addressed body blob ---
    await ctx.session.hook("http.request", async (event) => {
      try {
        const sessionID = event.sessionID
        log("info", "http.enter", sessionID, `kind=${event.kind} url=${event.request.url}`)
        const req = event.request
        const clone = req.clone()
        const bytes = Buffer.from(await clone.arrayBuffer())
        const encoding = (req.headers.get("content-encoding") ?? "").toLowerCase()
        const contentType = req.headers.get("content-type") ?? ""
        const { hash, truncated } = store.writeBody(sessionID, bytes, encoding)
        const assembled = latestAssembled(sessionID)
        let format = detectFormat(req.url, undefined)
        let lossless = false
        let model = ""
        let summary = { systemBlocks: 0, messages: 0, tools: 0, tokens: 0 }
        if (!truncated && bytes.length <= store.PREVIEW_BYTES) {
          try {
            const decoded = encoding === "gzip" ? gunzipSync(bytes)
              : encoding === "deflate" ? inflateSync(bytes)
              : encoding === "br" ? brotliDecompressSync(bytes)
              : bytes
            const body = JSON.parse(decoded.toString("utf8"))
            format = detectFormat(req.url, body)
            const ir = decode(format, body)
            lossless = roundTripOk(format, body)
            model = ir.model
            summary = {
              systemBlocks: ir.system.length,
              messages: ir.messages.length,
              tools: ir.tools.length,
              tokens:
                ir.system.reduce((n, s) => n + estimateTokens(s.text), 0) +
                ir.messages.reduce((n, m) => n + m.parts.reduce((k, p) => k + estimateTokens(p.text ?? ""), 0), 0),
            }
          } catch {}
        }
        store.recordHttp(sessionID, {
          requestID: rid(),
          assembledID: assembled?.requestID ?? "",
          at: Date.now(),
          kind: event.kind,
          url: req.url,
          model,
          format,
          lossless,
          bodyEncoding: encoding,
          contentType,
          wireBytes: bytes.length,
          bodyHash: hash,
          headers: redactHeaders(req.headers),
          truncated,
          summary,
        })
        log("info", "http.hook", sessionID, `kind=${event.kind} format=${format} lossless=${lossless} url=${req.url}`)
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
        store.recordCompaction(sessionID, rid())
        policyCache.delete(sessionID)
        store.writePolicy(sessionID, emptyPolicy())
        await ctx.storage.remove(storageKey(sessionID))
        log("info", "compaction.hook", sessionID, "policy cleared")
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
        const view = reconstruct(sessionID)
        const reqs = store.readRequests(sessionID)
        const wire = reqs.filter((r): r is store.HttpRec => r.type === "http").map((w) => ({
          id: w.requestID, ts: w.at, kind: w.kind, format: w.format, model: w.model,
          lossless: w.lossless, summary: w.summary, truncated: w.truncated, wireBytes: w.wireBytes,
        }))
        const requests = reqs.map((r) => {
          if (r.type === "assembled") {
            return { requestID: r.requestID, at: r.at, type: r.type, kind: r.kind, model: r.model, agent: r.agent, messages: r.messageHashes.length, tools: r.tools.length, bytes: r.bytes, body: false, truncated: false }
          }
          if (r.type === "http") {
            return { requestID: r.requestID, at: r.at, type: r.type, kind: r.kind, model: r.model, agent: "", messages: r.summary.messages, tools: r.summary.tools, bytes: r.wireBytes, body: true, truncated: r.truncated, format: r.format, assembledID: r.assembledID }
          }
          return { requestID: r.requestID, at: r.at, type: r.type, kind: r.kind, model: "", agent: "", messages: 0, tools: 0, bytes: 0, body: false, truncated: false }
        })
        log("info", "rpc.getState", sessionID, `captured=${view !== undefined} turns=${view ? listTurns(view.messages, policy).length : 0} wire=${wire.length}`)
        // magpie-style evolution: per-request layered composition + compaction/bloat markers.
        let prevTotal = 0
        const trend = reqs.slice(-60).map((r) => {
          if (r.type === "compaction") {
            prevTotal = 0
            return { requestID: r.requestID, at: r.at, kind: "compaction", comp: null, bloat: false, compaction: true }
          }
          if (r.type !== "assembled") return null
          const comp = r.comp ?? composeTokens(store.readSystem(sessionID, r.systemHash), store.readMessages(sessionID, r.messageHashes) as any, r.tools)
          const bloat = prevTotal > 0 && comp.total - prevTotal > BLOAT_DELTA
          prevTotal = comp.total
          return { requestID: r.requestID, at: r.at, kind: r.kind, comp, bloat, compaction: false }
        }).filter((x): x is NonNullable<typeof x> => x !== null)
        // Effective (post-policy) composition: what will ACTUALLY be sent with the
        // current policy applied, so the gauge tracks live edits instead of the
        // pre-policy snapshot stored at capture time. Trend keeps as-recorded comp.
        const effTools = (view?.tools ?? []).filter((t) => !policy.disabledTools.includes(t.name))
        let effMessages: SemanticMessage[] = view?.messages ?? []
        if (view) {
          const clone: SemanticContext = {
            system: [],
            messages: structuredClone(view.messages) as SemanticMessage[],
            tools: Object.fromEntries(view.tools.map((t) => [t.name, { description: t.description, input: (t as any).schema ?? {} }])),
            options: {},
          }
          effMessages = applyPolicy(clone, policy).messages
        }
        const effComp = view ? composeTokens(view.system, effMessages, effTools) : null
        const consumers = new Map<string, number>()
        for (const m of effMessages) {
          for (const p of m.content) {
            if (p.type === "tool-result") {
              const name = String((p as any).name ?? (p as any).toolName ?? "tool")
              consumers.set(name, (consumers.get(name) ?? 0) + Math.ceil(JSON.stringify(p).length / 4))
            }
          }
        }
        const topConsumers = [...consumers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, tokens]) => ({ name, tokens }))
        const model = view?.rec.model ?? ""
        const limit = contextLimit(model)
        return {
          captured: view !== undefined,
          policy: policy as unknown as Record<string, unknown>,
          turns: (view ? listTurns(view.messages, policy) : []) as unknown as Record<string, unknown>[],
          tools: (view?.tools ?? []) as unknown as Record<string, unknown>[],
          system: (view?.system ?? []).map((s) => ({ text: s.text, tokens: estimateTokens(s.text) })) as unknown as Record<string, unknown>[],
          options: (view?.options ?? {}) as Record<string, unknown>,
          wire: wire as unknown as Record<string, unknown>[],
          requests: requests as unknown as Record<string, unknown>[],
          notes: store.listNotes(sessionID).map((n) => {
            const text = store.readNote(sessionID, n.name)
            return { name: n.name, text, enabled: policy.noteEnabled, bytes: text.length, path: n.path }
          }) as unknown as Record<string, unknown>[],
          trend: trend as unknown as Record<string, unknown>[],
          // Omit when absent: the RPC schema types this as object, so a null would fail validation.
          ...(effComp ? { composition: effComp as unknown as Record<string, unknown> } : {}),
          topConsumers: topConsumers as unknown as Record<string, unknown>[],
          headroom: { model, limit: limit ?? null, used: effComp?.total ?? 0 } as unknown as Record<string, unknown>,
        }
      },

      setPolicy: async (input) => {
        const { sessionID, excludedTurns, disabledTools, options } = input as {
          sessionID: string; excludedTurns: string[]; disabledTools: string[]; options: Record<string, unknown>
        }
        let policy: Policy = {
          excludedTurns: [...excludedTurns],
          disabledTools: [...disabledTools],
          options: { ...options },
          noteEnabled: (await loadPolicy(sessionID)).noteEnabled,
          updatedAt: Date.now(),
        }
        log("info", "rpc.setPolicy", sessionID, `exclude=${excludedTurns.length} disable=${disabledTools.length}`)
        const view = reconstruct(sessionID)
        if (view) {
          const currentKey = listTurns(view.messages, emptyPolicy()).find((t) => t.current)?.key
          policy = { ...policy, excludedTurns: policy.excludedTurns.filter((k) => k !== currentKey) }
          const ctxLike: SemanticContext = {
            system: [],
            messages: view.messages,
            tools: Object.fromEntries(view.tools.map((t) => [t.name, { description: t.description, input: {} }])),
            options: {},
          }
          policy = healPolicy(ctxLike, policy)
        }
        await savePolicy(sessionID, policy)
        void emitChanged(sessionID)
        return { policy: policy as unknown as Record<string, unknown> }
      },

      setNote: async (input) => {
        const { sessionID, name, text, enabled } = input as { sessionID: string; name?: string; text?: string; enabled?: boolean }
        const noteName = name ?? store.DEFAULT_NOTE
        if (text !== undefined) store.writeNote(sessionID, noteName, text)
        if (enabled !== undefined) {
          const prev = await loadPolicy(sessionID)
          await savePolicy(sessionID, { ...prev, noteEnabled: enabled, updatedAt: Date.now() })
        }
        const policy = await loadPolicy(sessionID)
        const cur = store.readNote(sessionID, noteName)
        log("info", "rpc.setNote", sessionID, `name=${noteName} bytes=${cur.length} enabled=${policy.noteEnabled}`)
        void emitChanged(sessionID)
        return {
          note: { name: noteName, text: cur, enabled: policy.noteEnabled, bytes: cur.length, path: store.notePath(sessionID, noteName) } as unknown as Record<string, unknown>,
        }
      },

      deleteNote: async (input) => {
        const { sessionID, name } = input as { sessionID: string; name: string }
        const ok = store.deleteNote(sessionID, name)
        log("info", "rpc.deleteNote", sessionID, `name=${name} ok=${ok}`)
        void emitChanged(sessionID)
        return { ok }
      },

      renameNote: async (input) => {
        const { sessionID, from, to } = input as { sessionID: string; from: string; to: string }
        const r = store.renameNote(sessionID, from, to)
        log(r.ok ? "info" : "warn", "rpc.renameNote", sessionID, `from=${from} to=${to} ok=${r.ok}${r.error ? ` error=${r.error}` : ""}`)
        void emitChanged(sessionID)
        return { ok: r.ok, name: r.name, ...(r.error ? { error: r.error } : {}) }
      },

      getWire: async (input, context) => {
        const { sessionID, wireID, maxBytes } = input as { sessionID: string; wireID: string; maxBytes?: number }
        const w = store.readRequests(sessionID).find((r): r is store.HttpRec => r.type === "http" && r.requestID === wireID)
        if (!w) {
          log("warn", "rpc.getWire", sessionID, `not_found wireID=${wireID}`)
          return context.error("not_found", "Wire snapshot not found", { wireID })
        }
        const cap = Math.min(Math.max(maxBytes ?? store.PREVIEW_BYTES, 1), store.FULL_BYTES)
        const { body, truncated, fullBytes, moreAvailable } = store.readBody(sessionID, w.bodyHash, w.bodyEncoding, cap)
        log("info", "rpc.getWire", sessionID, `wireID=${wireID} format=${w.format} bytes=${fullBytes}`)
        return {
          snapshot: {
            id: w.requestID, ts: w.at, kind: w.kind, format: w.format, url: w.url, model: w.model,
            lossless: w.lossless, headers: w.headers, body, summary: w.summary,
            truncated, fullBytes, moreAvailable,
          } as unknown as Record<string, unknown>,
        }
      },

      getRecord: async (input, context) => {
        const { sessionID, requestID } = input as { sessionID: string; requestID: string }
        const a = store.readRequests(sessionID).find((r): r is store.AssembledRec => r.type === "assembled" && r.requestID === requestID)
        if (!a) {
          log("warn", "rpc.getRecord", sessionID, `not_found requestID=${requestID}`)
          return context.error("not_found", "Record not found", { requestID })
        }
        return {
          record: {
            requestID: a.requestID, at: a.at, kind: a.kind, model: a.model, agent: a.agent,
            system: store.readSystem(sessionID, a.systemHash),
            messages: store.readMessages(sessionID, a.messageHashes),
            tools: a.tools, options: a.options, bytes: a.bytes,
          } as unknown as Record<string, unknown>,
        }
      },

      compareWire: async (input, context) => {
        const { sessionID, requestID } = input as { sessionID: string; requestID: string }
        const a = store.readRequests(sessionID).find((r): r is store.AssembledRec => r.type === "assembled" && r.requestID === requestID)
        if (!a) {
          log("warn", "rpc.compareWire", sessionID, `not_found requestID=${requestID}`)
          return context.error("not_found", "Record not found", { requestID })
        }
        const policy = await loadPolicy(sessionID)
        const system = store.readSystem(sessionID, a.systemHash)
        const messages = store.readMessages(sessionID, a.messageHashes) as SemanticMessage[]
        const clone: SemanticContext = {
          system: [],
          messages: structuredClone(messages) as SemanticMessage[],
          tools: Object.fromEntries(a.tools.map((t) => [t.name, { description: t.description, input: (t as any).schema ?? {} }])),
          options: {},
        }
        const effMessages = applyPolicy(clone, policy).messages
        const effTools = a.tools.filter((t) => !policy.disabledTools.includes(t.name))
        const w = store.readRequests(sessionID).filter((r): r is store.HttpRec => r.type === "http" && r.assembledID === requestID).pop()
        if (!w) {
          return {
            compare: {
              match: false, supported: false, format: "unknown", predictedBytes: 0, actualBytes: 0,
              truncated: false, diffs: [], counts: { onlyPredicted: 0, onlyActual: 0, changed: 0, content: 0, wrapper: 0 }, hasWire: false,
            } as unknown as Record<string, unknown>,
          }
        }
        const { body, truncated } = store.readBody(sessionID, w.bodyHash, w.bodyEncoding, store.FULL_BYTES)
        const result = compareWire(
          w.format as any,
          { system, messages: effMessages, tools: effTools, options: { ...a.options, ...policy.options }, model: a.model },
          body,
          truncated,
        )
        log("info", "rpc.compareWire", sessionID, `requestID=${requestID} match=${result.match} content=${result.counts.content} wrapper=${result.counts.wrapper}`)
        return { compare: { ...result, hasWire: true } as unknown as Record<string, unknown> }
      },

      getLogs: async () => {
        const logs = store.readLogs(LOG_CAP)
        const counts: Record<string, number> = { context: 0, "http.request": 0, compaction: 0 }
        for (const l of logs) {
          if (l.event === "context.enter") counts.context++
          else if (l.event === "http.enter") counts["http.request"]++
          else if (l.event === "compaction.hook") counts.compaction++
        }
        return {
          logs: logs as unknown as Record<string, unknown>[],
          debug: {
            pluginID: PLUGIN_ID,
            instance,
            location,
            appVersion,
            instances: store.readInstances(12),
            hookCounts: counts,
            capturedSessions: store.capturedSessions(),
            wireSessions: store.capturedSessions(),
            logCount: logs.length,
            storeRoot: store.STORE_ROOT,
          } as unknown as Record<string, unknown>,
        }
      },
    })

    // --- AI-editable note tool: the model reads/writes the same per-session notes ---
    if (typeof ctx.tool?.transform === "function") {
      await ctx.tool.transform((editor) => {
      editor.add({
        name: "session_note",
        description:
          "Read or edit the persistent named notes of the CURRENT session. A session can hold several note files (name defaults to \"default\"). While auto-inject is enabled, every non-empty note is appended as a trailing system block (<session-note name=\"…\">…</session-note>) of each model request. action=list lists names, read views one, write replaces/creates it, append adds a line, edit surgically replaces old_text with new_text (exact match; must be unique unless replace_all=true, so middle lines can be changed without rewriting the whole note), clear empties it, delete removes the file. Persists across restarts; the user sees and edits the same notes in the Context Editor panel.",
        input: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["list", "read", "write", "append", "edit", "clear", "delete"], description: "list | read | write | append | edit | clear | delete" },
            name: { type: "string", description: "Note file name (without .md). Defaults to \"default\". Required for delete." },
            text: { type: "string", description: "Note body for write, or the line for append. Ignored for list/read/edit/clear/delete." },
            old_text: { type: "string", description: "For edit: the exact existing snippet to replace (include surrounding context to make it unique)." },
            new_text: { type: "string", description: "For edit: the replacement snippet (empty string deletes the matched snippet)." },
            replace_all: { type: "boolean", description: "For edit: replace every occurrence of old_text instead of requiring a unique match." },
          },
          required: ["action"],
          additionalProperties: false,
        },
        execute: async (input: any, toolCtx: any) => {
          const sessionID = toolCtx.sessionID as string
          const action = String(input?.action ?? "read")
          const name = typeof input?.name === "string" && input.name.trim() ? input.name : store.DEFAULT_NOTE
          const text = typeof input?.text === "string" ? input.text : ""
          if (action === "list") {
            const names = store.listNotes(sessionID).map((n) => `${n.name} (${store.readNote(sessionID, n.name).length} chars)`)
            log("info", "tool.session_note", sessionID, `action=list count=${names.length}`)
            return { content: names.length ? names.join("\n") : "(no notes yet)" }
          }
          let next = store.readNote(sessionID, name)
          if (action === "write") { store.writeNote(sessionID, name, text); next = text }
          else if (action === "append") { next = store.appendNote(sessionID, name, text) }
          else if (action === "edit") {
            const oldText = typeof input?.old_text === "string" ? input.old_text : ""
            const newText = typeof input?.new_text === "string" ? input.new_text : ""
            const r = store.editNote(sessionID, name, oldText, newText, input?.replace_all === true)
            if (!r.ok) {
              log("warn", "tool.session_note", sessionID, `action=edit name=${name} error=${r.error}`)
              return { content: `note "${name}" edit failed: ${r.error}` }
            }
            next = r.next
          }
          else if (action === "clear") { store.writeNote(sessionID, name, ""); next = "" }
          else if (action === "delete") { store.deleteNote(sessionID, name); next = "" }
          log("info", "tool.session_note", sessionID, `action=${action} name=${name} bytes=${next.length}`)
          void emitChanged(sessionID)
          if (action === "delete") return { content: `note "${name}" deleted` }
          return { content: action === "read" ? (next || `(note "${name}" is empty)`) : `note "${name}" ${action} ok (${next.length} chars):\n${next}` }
        },
      } as any)
      })
    }

    log("info", "setup", undefined, `hooks registered; rpc id=${PLUGIN_ID}; server=${location} v${appVersion} inst=${instance}; store=${store.STORE_ROOT}`)
    const notify = (sessionID: string) => void registration.events.emit("changed", { sessionID })
    listeners.add(notify)
    return () => {
      listeners.delete(notify)
    }
  },
})