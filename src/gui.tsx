import { Plugin, Panel, usePlugin, type PanelTab, type PanelProps } from "@opencode/plugin/gui"
import { createSignal, createEffect, onCleanup, For, Show } from "solid-js"
import { ContextEditor } from "./rpc.js"

interface Turn { key: string; preview: string; tokens: number; parts: number; dropped: boolean; current: boolean }
interface Tool { name: string; description: string; disabled: boolean }
interface WireMeta { id: string; ts: number; kind: string; format: string; model: string; lossless: boolean; summary: { systemBlocks: number; messages: number; tools: number; tokens: number }; truncated?: boolean; wireBytes?: number }
interface RequestMeta { requestID: string; at: number; type: "assembled" | "http" | "compaction"; kind: string; model: string; agent: string; messages: number; tools: number; bytes: number; body: boolean; truncated: boolean; format?: string }
interface State {
  captured: boolean
  policy: { excludedTurns: string[]; disabledTools: string[]; options: Record<string, unknown> }
  turns: Turn[]
  tools: Tool[]
  system: Array<{ text: string; tokens: number }>
  options: Record<string, unknown>
  wire: WireMeta[]
  requests: RequestMeta[]
  note: { text: string; enabled: boolean; bytes: number; path: string }
}

const border = "1px solid rgba(128,128,128,.3)"
const muted = { opacity: "0.55" } as const
const FULL_BYTES = 16 * 1024 * 1024

function fmtErr(e: any): string {
  if (e == null) return String(e)
  if (typeof e === "string") return e
  if (e instanceof Error) return e.message || String(e)
  if (typeof e === "object") {
    const head = [e.type, e.code, e.name, e.message].filter(Boolean).join(": ")
    let json = ""
    try {
      const j = JSON.stringify(e)
      if (j && j !== "{}") json = j
    } catch {}
    return [head, json].filter(Boolean).join(" ") || String(e)
  }
  return String(e)
}
const btn = {
  "font-size": "12px", padding: "3px 10px", border, "border-radius": "6px",
  background: "transparent", color: "inherit", cursor: "pointer",
} as const
const badge = (tone: string) => ({
  "font-size": "10px", padding: "1px 6px", "border-radius": "8px",
  border: `1px solid ${tone}`, color: tone, "white-space": "nowrap",
}) as const
const fmtBytes = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : n > 1024 ? `${(n / 1024).toFixed(1)}KB` : `${n}B`)

function StudioView(props: { session: PanelProps["session"] }) {
  const ctx = usePlugin()
  const [state, setState] = createSignal<State | undefined>()
  const [tab, setTab] = createSignal<"requests" | "note" | "edit" | "log">("requests")
  const [excluded, setExcluded] = createSignal<string[]>([])
  const [disabled, setDisabled] = createSignal<string[]>([])
  const [optionsText, setOptionsText] = createSignal("{}")
  const [dirty, setDirty] = createSignal(false)
  const [error, setError] = createSignal("")
  const [logs, setLogs] = createSignal<any[]>([])
  const [debug, setDebug] = createSignal<any>(null)
  const [copied, setCopied] = createSignal(false)
  // Per-session note (auto-injected into every request; user- and AI-editable).
  const [noteText, setNoteText] = createSignal("")
  const [noteEnabled, setNoteEnabled] = createSignal(true)
  const [noteDirty, setNoteDirty] = createSignal(false)
  // Requests view (modeled on opencode-prompt-logger): search + kind filter + detail.
  const [search, setSearch] = createSignal("")
  const [kindFilter, setKindFilter] = createSignal<"all" | "context" | "http" | "compaction">("all")
  const [detail, setDetail] = createSignal<any>(null)
  const [detailKind, setDetailKind] = createSignal<"assembled" | "http" | "compaction">("assembled")
  const [detailID, setDetailID] = createSignal("")
  let timer: ReturnType<typeof setTimeout> | undefined
  let loading = false

  const api = () => (props.session.server?.client ?? ctx.client).rpc(ContextEditor)
  const serverID = () => props.session.server?.id ?? "sidecar"

  const load = async () => {
    if (loading) return
    loading = true
    try {
      const s = (await api().getState({ sessionID: props.session.id })) as unknown as State
      setState(s)
      if (!dirty()) {
        setExcluded([...s.policy.excludedTurns])
        setDisabled([...s.policy.disabledTools])
        setOptionsText(JSON.stringify(s.policy.options ?? {}, null, 2))
      }
      if (!noteDirty()) {
        setNoteText(s.note?.text ?? "")
        setNoteEnabled(s.note?.enabled ?? true)
      }
      setError("")
    } catch (e) {
      setError(fmtErr(e))
    } finally {
      loading = false
    }
  }
  const scheduleLoad = () => {
    if (timer) return
    timer = setTimeout(() => { timer = undefined; void load() }, 400)
  }
  createEffect(() => {
    void props.session.id; void serverID()
    setState(undefined); setDetail(null); setDirty(false)
    void load()
  })
  createEffect(() => {
    void serverID()
    const un = api().events.on("changed", (ev) => {
      const d = ev.data as { sessionID?: string }
      if (d?.sessionID === props.session.id) scheduleLoad()
    })
    onCleanup(un)
  })
  // Cross-process: hooks may fire in another process; poll to pick up disk writes.
  createEffect(() => {
    void serverID(); void props.session.id
    const t = setInterval(() => { void load() }, 2000)
    onCleanup(() => clearInterval(t))
  })
  onCleanup(() => { if (timer) clearTimeout(timer) })

  const fetchLogs = async () => {
    try {
      const r = (await api().getLogs({})) as any
      setLogs(r.logs); setDebug(r.debug)
    } catch (e) { setError(fmtErr(e)) }
  }
  createEffect(() => {
    if (tab() !== "log") return
    void fetchLogs()
    const iv = setInterval(() => void fetchLogs(), 1500)
    onCleanup(() => clearInterval(iv))
  })

  const filteredRequests = () => {
    const s = state()
    if (!s) return []
    const q = search().trim().toLowerCase()
    return [...s.requests].reverse().filter((r) => {
      if (kindFilter() !== "all" && r.kind !== kindFilter()) return false
      if (!q) return true
      return [r.model, r.kind, r.agent, r.requestID, r.format ?? ""].join(" ").toLowerCase().includes(q)
    })
  }
  const openRequest = async (r: RequestMeta) => {
    setDetailID(r.requestID)
    setDetailKind(r.type === "http" ? "http" : r.type === "compaction" ? "compaction" : "assembled")
    try {
      if (r.type === "http") {
        const res = (await api().getWire({ sessionID: props.session.id, wireID: r.requestID })) as any
        setDetail(res.snapshot)
      } else if (r.type === "assembled") {
        const res = (await api().getRecord({ sessionID: props.session.id, requestID: r.requestID })) as any
        setDetail(res.record)
      } else {
        setDetail({ requestID: r.requestID, at: r.at, kind: r.kind })
      }
      setError("")
    } catch (e) { setError(fmtErr(e)) }
  }
  const loadFull = async () => {
    try {
      const res = (await api().getWire({ sessionID: props.session.id, wireID: detailID(), maxBytes: FULL_BYTES })) as any
      setDetail(res.snapshot)
    } catch (e) { setError(fmtErr(e)) }
  }
  const copyDetail = async () => {
    const text = JSON.stringify(detail(), null, 2)
    const ok = () => { setCopied(true); setTimeout(() => setCopied(false), 1500) }
    try { await navigator.clipboard.writeText(text); ok() }
    catch {
      const ta = document.createElement("textarea")
      ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0"
      document.body.appendChild(ta); ta.select()
      try { document.execCommand("copy"); ok() } catch {}
      document.body.removeChild(ta)
    }
  }

  const logText = () => {
    const d = debug()
    const head = [
      `${ctx.t("log.session")}: ${props.session.id}`,
      `${ctx.t("log.target")}: ${serverID()}${props.session.server?.builtin ? ` (${ctx.t("log.builtin")})` : ""}`,
      d ? `${ctx.t("log.captured")}: ${d.capturedSessions.join(", ") || "(none)"} · hooks context=${d.hookCounts.context} http=${d.hookCounts["http.request"]} compaction=${d.hookCounts.compaction}` : "",
      d ? `${ctx.t("log.server")}: ${d.location} · v${d.appVersion} · inst=${d.instance}` : "",
      d ? `${ctx.t("log.instances")}: ${(d.instances ?? []).map((x: any) => `${x.location}@${x.instance}`).join(" | ") || "(none)"}` : "",
      d ? `store: ${d.storeRoot}` : "",
      d && d.hookCounts.context === 0 ? ctx.t("log.hint") : "",
    ].filter(Boolean)
    const lines = [...logs()].reverse().map((l) =>
      `${new Date(l.ts).toLocaleTimeString()} [${l.level}] ${l.event}${l.sessionID ? ` sid=${l.sessionID}` : ""}${l.detail ? ` — ${l.detail}` : ""}`)
    return [...head, ...lines].join("\n")
  }
  const copyLog = async () => {
    const text = logText()
    const ok = () => { setCopied(true); setTimeout(() => setCopied(false), 1500) }
    try { await navigator.clipboard.writeText(text); ok() }
    catch {
      const ta = document.createElement("textarea")
      ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0"
      document.body.appendChild(ta); ta.select()
      try { document.execCommand("copy"); ok() } catch {}
      document.body.removeChild(ta)
    }
  }

  const toggleTurn = (t: Turn) => {
    if (t.current) return
    setExcluded((xs) => (xs.includes(t.key) ? xs.filter((x) => x !== t.key) : [...xs, t.key]))
    setDirty(true)
  }
  const toggleTool = (t: Tool) => {
    setDisabled((xs) => (xs.includes(t.name) ? xs.filter((x) => x !== t.name) : [...xs, t.name]))
    setDirty(true)
  }
  const apply = async () => {
    try {
      const options = JSON.parse(optionsText() || "{}")
      if (typeof options !== "object" || options === null || Array.isArray(options)) throw new Error("options must be a JSON object")
      await api().setPolicy({ sessionID: props.session.id, excludedTurns: excluded(), disabledTools: disabled(), options })
      setDirty(false); setError(""); await load()
    } catch (e) { setError(fmtErr(e)) }
  }
  const saveNote = async (enabled?: boolean) => {
    try {
      await api().setNote({ sessionID: props.session.id, text: noteText(), enabled: enabled ?? noteEnabled() })
      setNoteDirty(false); setError(""); await load()
    } catch (e) { setError(fmtErr(e)) }
  }
  const copyNote = async () => {
    const text = noteText()
    const ok = () => { setCopied(true); setTimeout(() => setCopied(false), 1500) }
    try { await navigator.clipboard.writeText(text); ok() }
    catch {
      const ta = document.createElement("textarea")
      ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0"
      document.body.appendChild(ta); ta.select()
      try { document.execCommand("copy"); ok() } catch {}
      document.body.removeChild(ta)
    }
  }
  const reset = async () => {
    await api().setPolicy({ sessionID: props.session.id, excludedTurns: [], disabledTools: [], options: {} })
    setDirty(false); await load()
  }
  const isExcluded = (t: Turn) => excluded().includes(t.key) && !t.current
  const isDisabled = (t: Tool) => disabled().includes(t.name)
  const kindTone = (k: string) => (k === "context" ? "#4caf7d" : k === "http" ? "#5b9dd9" : k === "compaction" ? "#e5a534" : "#888")

  return (
    <div style={{ display: "flex", "flex-direction": "column", gap: "8px", padding: "10px", "font-size": "12px", height: "100%", overflow: "auto" }}>
      <div style={{ display: "flex", gap: "6px", "align-items": "center" }}>
        <button style={{ ...btn, ...(tab() === "requests" ? { background: "rgba(128,128,128,.2)" } : {}) }} onClick={() => setTab("requests")}>{ctx.t("tab.requests")}</button>
        <button style={{ ...btn, ...(tab() === "note" ? { background: "rgba(128,128,128,.2)" } : {}) }} onClick={() => setTab("note")}>{ctx.t("tab.note")}</button>
        <button style={{ ...btn, ...(tab() === "edit" ? { background: "rgba(128,128,128,.2)" } : {}) }} onClick={() => setTab("edit")}>{ctx.t("tab.edit")}</button>
        <button style={{ ...btn, ...(tab() === "log" ? { background: "rgba(128,128,128,.2)" } : {}) }} onClick={() => setTab("log")}>{ctx.t("tab.log")}</button>
        <button style={{ ...btn, "margin-left": "auto" }} onClick={() => (tab() === "log" ? void fetchLogs() : void load())}>{ctx.t("refresh")}</button>
      </div>
      <div style={{ ...muted, "font-size": "11px" }}>{ctx.t("banner")}</div>
      <Show when={error()}>
        <div style={{ color: "#e5534b", "white-space": "pre-wrap", "word-break": "break-word", "font-family": "monospace", "font-size": "11px", border, "border-radius": "6px", padding: "6px", "max-height": "200px", overflow: "auto" }}>{error()}</div>
      </Show>

      <Show when={state()} fallback={<div style={muted}>{ctx.t("waiting")}</div>}>
        {(s) => (
          <>
            <Show when={tab() === "requests"}>
              <div style={{ display: "flex", gap: "6px", "align-items": "center", "flex-wrap": "wrap" }}>
                <input
                  value={search()}
                  onInput={(e) => setSearch(e.currentTarget.value)}
                  placeholder={ctx.t("req.search")}
                  style={{ flex: "1", "min-width": "120px", "font-size": "11px", background: "transparent", color: "inherit", border, "border-radius": "6px", padding: "4px 8px" }}
                />
                <For each={["all", "context", "http", "compaction"] as const}>
                  {(k) => (
                    <button style={{ ...btn, ...(kindFilter() === k ? { background: "rgba(128,128,128,.2)" } : {}) }} onClick={() => setKindFilter(k)}>
                      {k === "all" ? ctx.t("req.all") : k}
                    </button>
                  )}
                </For>
              </div>
              <Show when={filteredRequests().length} fallback={<div style={muted}>{ctx.t("req.empty")}</div>}>
                <div style={{ display: "flex", "flex-direction": "column", gap: "4px", "max-height": "260px", overflow: "auto" }}>
                  <For each={filteredRequests()}>
                    {(r) => (
                      <button
                        style={{ ...btn, display: "flex", gap: "8px", "align-items": "center", "text-align": "left", ...(detailID() === r.requestID ? { "border-color": "#5b9dd9" } : {}) }}
                        onClick={() => void openRequest(r)}
                      >
                        <span style={muted}>{new Date(r.at).toLocaleTimeString()}</span>
                        <span style={badge(kindTone(r.kind))}>{r.kind}</span>
                        <span style={{ overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}>{r.model || r.agent || "—"}</span>
                        <span style={muted}>{r.messages}m</span>
                        <span style={{ ...muted, "margin-left": "auto" }}>{fmtBytes(r.bytes)}</span>
                        <Show when={r.body}><span style={badge(r.truncated ? "#e5a534" : "#4caf7d")}>{r.truncated ? ctx.t("req.truncated") : ctx.t("req.body")}</span></Show>
                      </button>
                    )}
                  </For>
                </div>
              </Show>
              <Show when={detail()}>
                {(d) => (
                  <div style={{ display: "flex", "flex-direction": "column", gap: "6px", border, "border-radius": "6px", padding: "8px" }}>
                    <div style={{ display: "flex", gap: "6px", "align-items": "center" }}>
                      <span style={badge(kindTone(d().kind ?? detailKind()))}>{d().kind ?? detailKind()}</span>
                      <span style={muted}>{d().model ?? ""} {d().agent ?? ""}</span>
                      <button style={{ ...btn, "margin-left": "auto" }} onClick={() => void copyDetail()}>{ctx.t("req.copy")}</button>
                      <Show when={copied()}><span style={{ color: "#4caf7d" }}>{ctx.t("req.copied")}</span></Show>
                    </div>
                    <Show when={detailKind() === "http"}>
                      <div style={muted}>{d().url} · {d().summary?.messages ?? 0} msgs · {d().summary?.tools ?? 0} tools</div>
                      <Show when={d().truncated}>
                        <button style={{ ...btn, "border-color": "#e5a534" }} onClick={() => void loadFull()}>{ctx.t("req.loadfull")}</button>
                      </Show>
                      <details><summary style={{ cursor: "pointer" }}>{ctx.t("req.headers")}</summary><pre style={{ "white-space": "pre-wrap", "font-size": "11px" }}>{JSON.stringify(d().headers, null, 2)}</pre></details>
                      <div style={{ "font-weight": "600" }}>{ctx.t("req.bodytitle")}</div>
                      <pre style={{ "white-space": "pre-wrap", "word-break": "break-word", "font-size": "11px", border, "border-radius": "6px", padding: "8px", "max-height": "360px", overflow: "auto" }}>{JSON.stringify(d().body, null, 2)}</pre>
                    </Show>
                    <Show when={detailKind() === "assembled"}>
                      <div style={{ "font-weight": "600" }}>{ctx.t("req.system")}</div>
                      <For each={d().system ?? []}>
                        {(b: any) => (
                          <details style={{ border, "border-radius": "6px", padding: "4px 8px" }}>
                            <summary style={{ cursor: "pointer" }}>{(b.text ?? "").slice(0, 60) || "(empty)"}</summary>
                            <pre style={{ "white-space": "pre-wrap", "word-break": "break-word", "max-height": "200px", overflow: "auto" }}>{b.text}</pre>
                          </details>
                        )}
                      </For>
                      <div style={{ "font-weight": "600" }}>{ctx.t("req.messages")}</div>
                      <div style={{ display: "flex", "flex-direction": "column", gap: "4px", "max-height": "240px", overflow: "auto" }}>
                        <For each={d().messages ?? []}>
                          {(m: any) => (
                            <details style={{ border, "border-radius": "6px", padding: "4px 8px" }}>
                              <summary style={{ cursor: "pointer" }}><span style={badge(kindTone(m.role === "user" ? "context" : m.role === "assistant" ? "http" : "compaction"))}>{m.role}</span> {(Array.isArray(m.content) ? m.content.filter((p: any) => p.type === "text").map((p: any) => p.text).join(" ") : "").slice(0, 60)}</summary>
                              <pre style={{ "white-space": "pre-wrap", "word-break": "break-word", "max-height": "200px", overflow: "auto" }}>{JSON.stringify(m.content, null, 2)}</pre>
                            </details>
                          )}
                        </For>
                      </div>
                      <div style={{ "font-weight": "600" }}>{ctx.t("req.tools")}</div>
                      <div style={muted}>{(d().tools ?? []).map((t: any) => t.name).join(", ") || "(none)"}</div>
                      <div style={{ "font-weight": "600" }}>{ctx.t("req.options")}</div>
                      <pre style={{ "white-space": "pre-wrap", "font-size": "11px" }}>{JSON.stringify(d().options, null, 2)}</pre>
                    </Show>
                  </div>
                )}
              </Show>
            </Show>

            <Show when={tab() === "note"}>
              <div style={{ display: "flex", gap: "6px", "align-items": "center", "flex-wrap": "wrap" }}>
                <label style={{ display: "flex", gap: "6px", "align-items": "center" }}>
                  <input type="checkbox" checked={noteEnabled()} onChange={(e) => { setNoteEnabled(e.currentTarget.checked); void saveNote(e.currentTarget.checked) }} />
                  <span>{ctx.t("note.enabled")}</span>
                </label>
                <button style={{ ...btn, ...(noteDirty() ? { "border-color": "#e5a534" } : {}) }} onClick={() => void saveNote()}>{ctx.t("note.save")}</button>
                <button style={btn} onClick={() => void copyNote()}>{ctx.t("note.copy")}</button>
                <Show when={copied()}><span style={{ color: "#4caf7d" }}>{ctx.t("note.copied")}</span></Show>
                <Show when={noteDirty()}><span style={{ color: "#e5a534" }}>{ctx.t("unapplied")}</span></Show>
              </div>
              <div style={{ ...muted, "font-size": "11px", "white-space": "pre-wrap" }}>{ctx.t("note.hint")}</div>
              <textarea
                value={noteText()}
                onInput={(e) => { setNoteText(e.currentTarget.value); setNoteDirty(true) }}
                rows={12}
                placeholder={ctx.t("note.placeholder")}
                style={{ "font-family": "monospace", "font-size": "12px", background: "transparent", color: "inherit", border, "border-radius": "6px", padding: "8px", "min-height": "180px" }}
              />
              <div style={{ ...muted, "font-size": "11px", "word-break": "break-all" }}>{noteText().length} chars · {s().note?.path ?? ""}</div>
            </Show>

            <Show when={tab() === "edit"}>
              <div style={{ display: "flex", gap: "6px" }}>
                <button style={{ ...btn, ...(dirty() ? { "border-color": "#e5a534" } : {}) }} onClick={() => void apply()}>{ctx.t("apply")}</button>
                <button style={btn} onClick={() => void reset()}>{ctx.t("reset")}</button>
                <Show when={dirty()}><span style={{ color: "#e5a534", "align-self": "center" }}>{ctx.t("unapplied")}</span></Show>
              </div>
              <div style={{ "font-weight": "600" }}>{ctx.t("turns")}</div>
              <Show when={s().turns.length} fallback={<div style={muted}>{ctx.t("empty")}</div>}>
                <For each={s().turns}>
                  {(t) => (
                    <label style={{ display: "flex", gap: "6px", "align-items": "flex-start", opacity: t.current ? "0.75" : "1" }}>
                      <input type="checkbox" checked={!isExcluded(t)} disabled={t.current} onChange={() => toggleTurn(t)} />
                      <span style={{ "text-decoration": isExcluded(t) ? "line-through" : "none", opacity: isExcluded(t) ? "0.45" : "1", "word-break": "break-word" }}>
                        {t.preview}
                        <Show when={t.current}><span style={{ ...muted, "margin-left": "4px" }}>{ctx.t("current")}</span></Show>
                      </span>
                      <span style={{ ...muted, "margin-left": "auto", "white-space": "nowrap" }}>{t.tokens}t</span>
                    </label>
                  )}
                </For>
              </Show>
              <div style={{ "font-weight": "600" }}>{ctx.t("tools")}</div>
              <For each={s().tools}>
                {(t) => (
                  <label style={{ display: "flex", gap: "6px", "align-items": "center" }}>
                    <input type="checkbox" checked={!isDisabled(t)} onChange={() => toggleTool(t)} />
                    <span style={{ opacity: isDisabled(t) ? "0.45" : "1" }}>{t.name}</span>
                    <span style={{ ...muted, overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}>{t.description}</span>
                  </label>
                )}
              </For>
              <div style={{ "font-weight": "600" }}>{ctx.t("system")}</div>
              <For each={s().system}>
                {(b) => (
                  <details style={{ border, "border-radius": "6px", padding: "4px 8px" }}>
                    <summary style={{ cursor: "pointer" }}>{b.text.slice(0, 60) || "(empty)"} <span style={muted}>{b.tokens}t</span></summary>
                    <pre style={{ "white-space": "pre-wrap", "word-break": "break-word", "max-height": "240px", overflow: "auto" }}>{b.text}</pre>
                  </details>
                )}
              </For>
              <div style={{ "font-weight": "600" }}>{ctx.t("options")}</div>
              <textarea value={optionsText()} onInput={(e) => { setOptionsText(e.currentTarget.value); setDirty(true) }} rows={5}
                style={{ "font-family": "monospace", "font-size": "11px", background: "transparent", color: "inherit", border, "border-radius": "6px", padding: "6px" }} />
            </Show>
          </>
        )}
      </Show>

      <Show when={tab() === "log"}>
        <div style={{ ...muted, "font-size": "11px" }}>{ctx.t("log.session")}: {props.session.id}</div>
        <div style={{ ...muted, "font-size": "11px" }}>{ctx.t("log.target")}: {serverID()}{props.session.server?.builtin ? ` (${ctx.t("log.builtin")})` : ""}</div>
        <Show when={debug()}>
          {(d) => (
            <div style={{ ...muted, "font-size": "11px", "white-space": "pre-wrap" }}>
              {ctx.t("log.captured")}: {d().capturedSessions.join(", ") || "(none)"} · hooks context={d().hookCounts.context} http={d().hookCounts["http.request"]} compaction={d().hookCounts.compaction}
            </div>
          )}
        </Show>
        <Show when={debug()}>
          {(d) => (
            <div style={{ ...muted, "font-size": "11px", "white-space": "pre-wrap" }}>{ctx.t("log.server")}: {d().location} · v{d().appVersion} · inst={d().instance}</div>
          )}
        </Show>
        <Show when={debug()}>
          {(d) => (
            <div style={{ ...muted, "font-size": "11px", "white-space": "pre-wrap" }}>{ctx.t("log.instances")}: {(d().instances ?? []).map((x: any) => `${x.location}@${x.instance}`).join(" | ") || "(none)"}</div>
          )}
        </Show>
        <Show when={debug() && debug().hookCounts.context === 0}>
          <div style={{ color: "#e5a534", "font-size": "11px", "white-space": "pre-wrap", border, "border-radius": "6px", padding: "6px" }}>{ctx.t("log.hint")}</div>
        </Show>
        <div style={{ display: "flex", gap: "6px", "align-items": "center" }}>
          <button style={btn} onClick={() => void copyLog()}>{ctx.t("log.copy")}</button>
          <Show when={copied()}><span style={{ color: "#4caf7d" }}>{ctx.t("log.copied")}</span></Show>
        </div>
        <Show when={logs().length} fallback={<div style={muted}>{ctx.t("log.empty")}</div>}>
          <div style={{ border, "border-radius": "6px", padding: "8px", "max-height": "520px", overflow: "auto", display: "flex", "flex-direction": "column", gap: "2px" }}>
            <For each={[...logs()].reverse()}>
              {(l) => (
                <div style={{ "font-family": "monospace", "font-size": "11px", "white-space": "pre-wrap", "word-break": "break-word", color: l.level === "error" ? "#e5534b" : l.level === "warn" ? "#e5a534" : "inherit" }}>
                  {new Date(l.ts).toLocaleTimeString()} [{l.level}] {l.event}{l.sessionID ? ` sid=${l.sessionID}` : ""}{l.detail ? ` — ${l.detail}` : ""}
                </div>
              )}
            </For>
          </div>
        </Show>
      </Show>
    </div>
  )
}

export default Plugin.define({
  i18n: {
    en: {
      "panel.title": "Context Editor",
      "tab.requests": "Requests", "tab.edit": "Edit", "tab.log": "Log", "tab.note": "Note",
      "note.enabled": "Auto-inject into every request", "note.save": "Save note", "note.copy": "Copy", "note.copied": "Copied",
      "note.hint": "One Markdown note per session, stored outside your repo. While enabled it is appended as the LAST system block (<session-note>…</session-note>) of every model request; the AI can also edit it via the session_note tool.",
      "note.placeholder": "Write a note for this session…",
      "req.search": "Search model / kind / agent…", "req.all": "all",
      "req.empty": "No requests captured yet. Send a message to trigger a model call.",
      "req.body": "body", "req.truncated": "truncated", "req.loadfull": "Load complete entry",
      "req.copy": "Copy JSON", "req.copied": "Copied",
      "req.system": "System prompt", "req.messages": "Messages", "req.tools": "Tools", "req.options": "Options",
      "req.headers": "Headers (redacted)", "req.bodytitle": "Raw request body",
      "log.session": "This panel's session id", "log.captured": "Sessions with captured context",
      "log.empty": "No log entries yet. Send a message, then check whether context.hook / http.hook appear here.",
      "log.copy": "Copy log", "log.copied": "Copied", "log.server": "Server answering this panel",
      "log.instances": "Loaded plugin instances (location@id)", "log.target": "RPC target (this session's server)",
      "log.builtin": "desktop sidecar",
      "log.hint": "No context hook has fired yet. Send a message in this session; captures are written to the per-user store and read back by whichever process answers this panel.",
      banner: "Edits affect only what is sent to the model. Session history is never rewritten.",
      refresh: "Refresh", apply: "Apply", reset: "Reset", unapplied: "unapplied changes",
      turns: "Turns", tools: "Tools", system: "System", options: "Options (JSON)", current: "(current turn)",
      empty: "No turns captured yet. Send a new message to trigger a model call.",
      waiting: "Waiting for a model call… send a message in this session to start capturing.",
    },
    zh: {
      "panel.title": "上下文编辑器",
      "tab.requests": "请求", "tab.edit": "编辑", "tab.log": "日志", "tab.note": "笔记",
      "note.enabled": "自动注入每次请求", "note.save": "保存笔记", "note.copy": "复制", "note.copied": "已复制",
      "note.hint": "每会话一份 Markdown 笔记，存于仓库之外。开启后作为最后一个 system 块（<session-note>…</session-note>）附加到每次模型请求；AI 也可通过 session_note 工具编辑它。",
      "note.placeholder": "为当前会话写点笔记…",
      "req.search": "搜索模型 / 类型 / agent…", "req.all": "全部",
      "req.empty": "尚未捕获到请求。发送一条消息触发模型调用。",
      "req.body": "有body", "req.truncated": "截断", "req.loadfull": "加载完整条目",
      "req.copy": "复制 JSON", "req.copied": "已复制",
      "req.system": "System 提示", "req.messages": "消息", "req.tools": "工具", "req.options": "参数",
      "req.headers": "请求头（已脱敏）", "req.bodytitle": "原始请求 body",
      "log.session": "本面板的会话 id", "log.captured": "已捕获上下文的会话",
      "log.empty": "暂无日志。发一条消息后看是否出现 context.hook / http.hook。",
      "log.copy": "复制日志", "log.copied": "已复制", "log.server": "应答本面板的 server",
      "log.instances": "已加载的插件实例（location@id）", "log.target": "RPC 目标（本会话所在 server）",
      "log.builtin": "桌面自带",
      "log.hint": "还没有 context 钩子触发。在本会话发一条消息；捕获会写入每用户存储目录，再由应答本面板的进程读回。",
      banner: "编辑仅影响发送给模型的内容，不改写会话历史。",
      refresh: "刷新", apply: "应用", reset: "重置", unapplied: "有未应用的修改",
      turns: "对话轮次", tools: "工具", system: "System", options: "参数（JSON）", current: "（当前轮）",
      empty: "尚未捕获到轮次。发送一条新消息触发模型调用。",
      waiting: "等待模型调用…请在会话中发送一条消息开始捕获。",
    },
  },
  setup(ctx) {
    const tab: PanelTab = {
      id: "main",
      get title() { return ctx.t("panel.title") },
      pinned: true,
      closable: false,
      fallback: true,
    }
    ctx.add(Panel, {
      id: "editor",
      region: "side",
      list: () => [tab],
      render: (props) => <StudioView session={props.session} />,
    })
  },
})