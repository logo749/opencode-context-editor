import type { Hooks, PluginModule } from "@opencode/plugin"
import { Store, WIRE_CAP, type AssembledRec, type WireRec } from "./store.js"
import { ContextEditor } from "./rpc.js"
import { parseWire, redactHeaders, type WireFormat } from "./wire.js"

const server: PluginModule = { id: "logo749.opencode-context-editor", server: async (ctx) => {
  const store = new Store()
  const hookCounts = { context: 0, "http.request": 0, compaction: 0 }
  const instance = Math.random().toString(36).slice(2, 8)
  const location = process.cwd()
  const appVersion = "2.4.3-1"
  store.writeInstance({ instance, location, appVersion })
  store.log({ level: "info", event: "setup", detail: `hooks registered: context, http.request, compaction; rpc id=context-editor; server=${location} v${appVersion} inst=${instance}` })

  const est = (s: string) => Math.ceil(s.length / 4)
  const turnKey = (m: any) => String(m.id ?? m.info?.id ?? "")
  const previewOf = (m: any): string => {
    const parts = Array.isArray(m.parts) ? m.parts : []
    const t = parts.find((p: any) => p.type === "text")
    return (t?.text ?? "").slice(0, 80) || (parts[0]?.type ?? "(empty)")
  }
  const tokensOf = (m: any): number => {
    const parts = Array.isArray(m.parts) ? m.parts : []
    return parts.reduce((a: number, p: any) => a + est(typeof p.text === "string" ? p.text : JSON.stringify(p ?? {})), 0)
  }
  // Token composition of an assembled semantic payload, split by layer the way
  // magpie-context does: system / tools / history / tool-results.
  const composeTokens = (system: Array<{ text: string }>, tools: Array<{ name: string; description: string }>, messages: any[]) => {
    const sys = system.reduce((a, b) => a + est(b.text ?? ""), 0)
    const tls = tools.reduce((a, t) => a + est(`${t.name} ${t.description ?? ""}`), 0)
    let hist = 0
    let tres = 0
    for (const m of messages) {
      const parts = Array.isArray(m.parts) ? m.parts : Array.isArray(m.content) ? m.content : []
      for (const p of parts) {
        const s = typeof p.text === "string" ? p.text : JSON.stringify(p ?? {})
        if (p.type === "tool" || p.type === "tool-result" || p.type === "tool_result") tres += est(s)
        else hist += est(s)
      }
    }
    return { system: sys, tools: tls, history: hist, toolResults: tres, total: sys + tls + hist + tres }
  }

  // Apply the user's edit policy to a semantic message list (pure).
  const applyPolicy = (messages: any[], excluded: string[], currentKey: string) => {
    const ex = new Set(excluded)
    const kept = messages.filter((m) => {
      const k = turnKey(m)
      if (k === currentKey) return true // never drop the in-flight turn
      return !ex.has(k)
    })
    // Fuse: if filtering removed every user turn, fall back to original so we
    // never send a request with no user message.
    const hasUser = kept.some((m) => (m.role ?? m.info?.role) === "user")
    return hasUser ? kept : messages
  }

  const hooks: Hooks = {
    // Capture the assembled semantic context BEFORE it is sent.
    "experimental.chat.messages.transform": async (input, output) => {
      hookCounts.context++
      const sid = input.sessionID
      const requestID = `asm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
      const system = (input.system ?? []).map((s: any) => ({ text: typeof s === "string" ? s : s.text ?? "", tokens: est(typeof s === "string" ? s : s.text ?? "") }))
      const messages = output.messages ?? []
      const tools = (input.tools ?? []).map((t: any) => ({ name: t.name, description: t.description ?? "", schema: (t as any).input }))
      const rec: AssembledRec = {
        requestID, sessionID: sid, at: Date.now(), model: input.model?.id ?? "", agent: input.agent,
        system, messages, tools, options: input.options ?? {}, bytes: Buffer.byteLength(JSON.stringify({ system, messages, tools }), "utf8"),
      }
      store.appendRecord(sid, rec)
      store.log({ level: "info", event: "context", sessionID: sid, detail: `captured ${messages.length} msgs, ${tools.length} tools, ${rec.bytes}B` })
      // Inject enabled notes as an extra system block so every request carries them.
      const notesText = store.enabledNotesText(sid)
      if (notesText) {
        output.messages = [...messages, { role: "user", parts: [{ type: "text", text: `<session-notes>\n${notesText}\n</session-notes>` }] }]
      }
      // Apply edit policy (drop excluded turns / disabled tools handled at send).
      const policy = store.getPolicy(sid)
      const currentKey = turnKey(messages[messages.length - 1] ?? {})
      output.messages = applyPolicy(output.messages, policy.excludedTurns, currentKey)
      if (policy.disabledTools.length && input.tools) {
        const dis = new Set(policy.disabledTools)
        ;(input as any).tools = input.tools.filter((t: any) => !dis.has(t.name))
      }
      if (Object.keys(policy.options ?? {}).length) {
        ;(input as any).options = { ...(input.options ?? {}), ...policy.options }
      }
      await ctx.client.rpc.emit(ContextEditor.events.changed, { sessionID: sid }).catch(() => {})
    },
    // Capture the actual outbound HTTP wire body (lossless where possible).
    "http.request": async (input, output) => {
      hookCounts["http.request"]++
      const sid = (input as any).sessionID ?? ""
      const url = String(input.url ?? "")
      const headers = redactHeaders(input.headers ?? {})
      const raw = output.body ?? input.body
      const parsed = parseWire(url, raw)
      const wireBytes = Buffer.byteLength(typeof raw === "string" ? raw : JSON.stringify(raw ?? {}), "utf8")
      const truncated = wireBytes > WIRE_CAP
      const body = truncated ? (typeof raw === "string" ? raw.slice(0, WIRE_CAP) : JSON.stringify(raw ?? {}).slice(0, WIRE_CAP)) : raw
      const rec: WireRec = {
        wireID: `wire_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, sessionID: sid, at: Date.now(),
        url, method: input.method ?? "POST", headers, format: parsed.format as WireFormat, model: parsed.model,
        body, lossless: parsed.lossless, wireBytes, truncated,
      }
      // Link to the most recent assembled record for this session.
      const lastAsm = store.readRecords(sid).filter((r: any) => r.type !== "http" && (r as any).requestID).pop() as any
      if (lastAsm) rec.assembledID = lastAsm.requestID
      store.appendRecord(sid, rec)
      store.log({ level: "info", event: "http", sessionID: sid, detail: `${parsed.format} ${wireBytes}B lossless=${parsed.lossless}` })
      await ctx.client.rpc.emit(ContextEditor.events.changed, { sessionID: sid }).catch(() => {})
    },
    "experimental.session.compacting": async (input, output) => {
      hookCounts.compaction++
      const sid = input.sessionID
      store.appendRecord(sid, { requestID: `cmp_${Date.now()}`, sessionID: sid, at: Date.now(), kind: "compaction", strategy: (input as any).strategy, messages: output.messages, bytes: Buffer.byteLength(JSON.stringify(output.messages ?? []), "utf8") })
      store.log({ level: "info", event: "compaction", sessionID: sid })
      await ctx.client.rpc.emit(ContextEditor.events.changed, { sessionID: sid }).catch(() => {})
    },
  }

  ctx.rpc.register(ContextEditor, {
    async getState({ sessionID }) {
      const records = store.readRecords(sessionID)
      const assembled = records.filter((r: any) => r.type !== "http" && (r as any).system) as AssembledRec[]
      const latest = assembled[assembled.length - 1]
      const policy = store.getPolicy(sessionID)
      const notes = store.listNotes(sessionID)
      const turns = (latest?.messages ?? []).map((m: any) => ({
        key: turnKey(m), preview: previewOf(m), tokens: tokensOf(m), parts: (m.parts ?? m.content ?? []).length,
        dropped: policy.excludedTurns.includes(turnKey(m)), current: turnKey(m) === turnKey((latest?.messages ?? [])[ (latest?.messages ?? []).length - 1 ] ?? {}),
      }))
      const requests = records.map((r: any) => ({
        requestID: r.requestID ?? r.wireID, at: r.at, type: r.wireID ? "http" : r.kind === "compaction" ? "compaction" : "assembled",
        kind: r.kind ?? (r.wireID ? "http" : "context"), model: r.model ?? "", agent: r.agent ?? "",
        messages: (r.messages ?? []).length, tools: (r.tools ?? []).length, bytes: r.bytes ?? r.wireBytes ?? 0,
        body: true, truncated: !!r.truncated, format: r.format, assembledID: r.assembledID,
      }))
      // Effective composition: what will actually be sent NEXT, after the current
      // edit policy is applied (drop excluded turns / disabled tools). The stored
      // assembled record is pre-policy; recompute so the card matches reality.
      const effMessages = latest ? applyPolicy(structuredClone(latest.messages ?? []), policy.excludedTurns, turnKey((latest.messages ?? [])[ (latest.messages ?? []).length - 1 ] ?? {})) : []
      const effTools = (latest?.tools ?? []).filter((t) => !policy.disabledTools.includes(t.name))
      const effComp = latest ? composeTokens(latest.system ?? [], effTools, effMessages) : null
      const trend = assembled.slice(-40).map((r) => ({ requestID: r.requestID, at: r.at, kind: "context", comp: composeTokens(r.system ?? [], r.tools ?? [], r.messages ?? []), bloat: false, compaction: false }))
      const consumers = new Map<string, number>()
      for (const m of effMessages) for (const p of (m.parts ?? m.content ?? [])) {
        if (p.type === "tool" || p.type === "tool-result" || p.type === "tool_result") {
          const n = p.name ?? p.toolName ?? "tool"
          consumers.set(n, (consumers.get(n) ?? 0) + est(typeof p.text === "string" ? p.text : JSON.stringify(p ?? {})))
        }
      }
      const topConsumers = [...consumers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, tokens]) => ({ name, tokens }))
      const limit = (latest as any)?.options?.contextLimit ?? null
      return {
        captured: assembled.length > 0,
        policy, system: latest?.system ?? [], turns, tools: latest?.tools ?? [], options: latest?.options ?? {},
        requests, wire: [], notes, trend, composition: effComp, topConsumers,
        headroom: { model: latest?.model ?? "", limit, used: effComp?.total ?? 0 },
      }
    },
    async setNote({ sessionID, name, text, enabled }) { return { note: store.setNote(sessionID, name, text, enabled) } },
    async deleteNote({ sessionID, name }) { return { ok: store.deleteNote(sessionID, name) } },
    async renameNote({ sessionID, from, to }) { return store.renameNote(sessionID, from, to) },
    async setPolicy({ sessionID, excludedTurns, disabledTools, options }) {
      const policy = store.setPolicy(sessionID, { excludedTurns, disabledTools, options })
      await ctx.client.rpc.emit(ContextEditor.events.changed, { sessionID }).catch(() => {})
      return { policy }
    },
    async getWire({ sessionID, wireID, maxBytes }) {
      const w = store.getWire(sessionID, wireID)
      if (!w) throw ContextEditor.errors.getWire.not_found({ wireID })
      if (maxBytes && w.truncated) { /* stored cap; full body not retained beyond cap */ }
      return { snapshot: w }
    },
    async getRecord({ sessionID, requestID }) {
      const r = store.getRecord(sessionID, requestID)
      if (!r) throw ContextEditor.errors.getRecord.not_found({ requestID })
      return { record: r }
    },
    async getLogs() {
      return {
        logs: store.readLog(),
        debug: { hookCounts, capturedSessions: store.listCapturedSessions(), location, appVersion, instance, storeRoot: store.root },
      }
    },
  })

  return hooks
} }

export default server