import { Plugin, Panel, usePlugin, type PanelTab, type PanelProps } from "@opencode/plugin/gui"
import { createSignal, createEffect, onCleanup, untrack, For, Show } from "solid-js"
import { ContextEditor } from "./rpc.js"
import { renderMarkdown, MD_CSS } from "./markdown.js"

interface Turn { key: string; preview: string; tokens: number; parts: number; dropped: boolean; current: boolean }
interface Tool { name: string; description: string; disabled: boolean; schema?: unknown }
interface RequestMeta { requestID: string; at: number; type: "assembled" | "http" | "compaction"; kind: string; model: string; agent: string; messages: number; tools: number; bytes: number; body: boolean; truncated: boolean; format?: string; assembledID?: string }
interface Comp { system: number; tools: number; history: number; toolResults: number; total: number }
interface TrendPoint { requestID: string; at: number; kind: string; comp: Comp | null; bloat: boolean; compaction: boolean }
interface State {
  captured: boolean
  policy: { excludedTurns: string[]; disabledTools: string[]; options: Record<string, unknown>; noteEnabled?: boolean }
  turns: Turn[]
  tools: Tool[]
  system: Array<{ text: string; tokens: number }>
  options: Record<string, unknown>
  requests: RequestMeta[]
  notes: Array<{ name: string; text: string; enabled: boolean; bytes: number; path: string }>
  trend?: TrendPoint[]
  composition?: Comp | null
  topConsumers?: Array<{ name: string; tokens: number }>
  headroom?: { model: string; limit: number | null; used: number }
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
const primaryBtn = { ...btn, background: "rgba(91,157,217,.25)", "border-color": "#5b9dd9" } as const
const linkBtn = {
  "font-size": "11px", background: "none", border: "none", color: "inherit",
  opacity: "0.7", cursor: "pointer", padding: "0", "text-decoration": "underline",
} as const
const badge = (tone: string) => ({
  "font-size": "10px", padding: "1px 6px", "border-radius": "8px",
  border: `1px solid ${tone}`, color: tone, "white-space": "nowrap",
}) as const
const sectionTitle = { "font-weight": "600", "font-size": "12px", margin: "2px 0" } as const
const card = { border, "border-radius": "8px", padding: "8px", display: "flex", "flex-direction": "column", gap: "6px" } as const
const fmtBytes = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : n > 1024 ? `${(n / 1024).toFixed(1)}KB` : `${n}B`)
// Reuse previous item objects when unchanged so <For> (reference-keyed) keeps the
// same DOM nodes across 2s polls — expanded <details> folds survive refresh.
function reuseArr<T>(prev: T[] | undefined, next: T[], key: (x: T) => string): T[] {
  if (!prev) return next
  const m = new Map(prev.map((x) => [key(x), x]))
  return next.map((x) => {
    const p = m.get(key(x))
    return p && JSON.stringify(p) === JSON.stringify(x) ? p : x
  })
}
const kindTone = (k: string) => (k === "context" ? "#4caf7d" : k === "http" ? "#5b9dd9" : k === "compaction" ? "#e5a534" : "#888")
// magpie-context layered composition palette.
const COMP_KEYS = ["system", "tools", "history", "toolResults"] as const
const COMP_COLOR: Record<string, string> = { system: "#a78bfa", tools: "#5b9dd9", history: "#4caf7d", toolResults: "#e5a534" }
const COMP_LABEL: Record<string, string> = { system: "System", tools: "Tools", history: "History", toolResults: "Tool Results" }
const ROLE_KEYS = ["system", "user", "assistant", "tool"] as const
const estTok = (s: string) => Math.ceil(s.length / 4)
const fmtTok = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`)
// Readable rendering of semantic message parts: tool calls/results get a name +
// payload instead of a blank summary; text goes through the markdown renderer.
const partName = (p: any) => String(p.name ?? p.toolName ?? p.tool ?? "tool")
const partOutput = (p: any): string => {
  const r = p.result ?? p.output ?? p.state?.output
  return typeof r === "string" ? r : r === undefined ? "" : JSON.stringify(r)
}
const partInput = (p: any) => p.input ?? p.state?.input ?? p.args ?? p.arguments
const isToolResult = (p: any) => p.type === "tool-result" || p.type === "tool_result" || (p.type === "tool" && (p.result !== undefined || p.output !== undefined || p.state?.output !== undefined))
const isToolCall = (p: any) => p.type === "tool-call" || p.type === "tool_use" || (p.type === "tool" && !isToolResult(p))
const msgSummary = (m: any): string => {
  const parts = Array.isArray(m.content) ? m.content : []
  const txt = parts.filter((p: any) => p.type === "text").map((p: any) => p.text ?? "").join(" ")
  if (txt.trim()) return txt.slice(0, 60)
  const tp = parts.find((p: any) => isToolCall(p) || isToolResult(p))
  if (tp) return isToolResult(tp) ? `${partName(tp)} → ${partOutput(tp).slice(0, 40)}` : `${partName(tp)}(${JSON.stringify(partInput(tp) ?? {}).slice(0, 40)})`
  return parts.map((p: any) => p.type).join(",") || "(empty)"
}
const maxTrend = (s: State) => Math.max(1, ...(s.trend ?? []).map((t) => t.comp?.total ?? 0))
const noteChip = (active: boolean) => ({
  ...btn, padding: "1px 8px", "border-radius": "10px", "font-size": "11px",
  ...(active ? { background: "rgba(91,157,217,.25)", "border-color": "#5b9dd9" } : {}),
})

function StudioView(props: { session: PanelProps["session"]; tab?: string }) {
  const ctx = usePlugin()
  // The panel lists two parallel tabs (editor / notes); one mounted view switches
  // between them so state and the 2s poll are shared, not duplicated.
  const isNotes = () => props.tab === "notes"
  const [state, setState] = createSignal<State | undefined>()
  const [excluded, setExcluded] = createSignal<string[]>([])
  const [disabled, setDisabled] = createSignal<string[]>([])
  const [optionsText, setOptionsText] = createSignal("{}")
  const [dirty, setDirty] = createSignal(false)
  const [error, setError] = createSignal("")
  const [logs, setLogs] = createSignal<any[]>([])
  const [debug, setDebug] = createSignal<any>(null)
  const [copied, setCopied] = createSignal("")
  // Unified "latest complete request": one assembled record + its linked wire
  // snapshot, rendered readably. Navigation via trend bars / prev / next.
  const [selectedReq, setSelectedReq] = createSignal("")
  const [reqData, setReqData] = createSignal<{ record: any; wire: any; compare?: any } | undefined>()
  let reqLoading = false
  // Notes: several named files per session; edited inline, auto-saved (no save button).
  const [selectedNote, setSelectedNote] = createSignal("")
  const [newName, setNewName] = createSignal("")
  const [creating, setCreating] = createSignal(false)
  const [noteText, setNoteText] = createSignal("")
  const [noteEnabled, setNoteEnabled] = createSignal(true)
  const [noteEditing, setNoteEditing] = createSignal(false)
  const [noteSave, setNoteSave] = createSignal<"idle" | "saving" | "saved">("idle")
  // Note box: rendered Markdown preview by default; one link flips to raw edit.
  const [noteView, setNoteView] = createSignal<"preview" | "edit">("preview")
  const [renaming, setRenaming] = createSignal(false)
  const [renameText, setRenameText] = createSignal("")
  // Controlled open-state so 2s polling (which rebuilds For rows) never collapses
  // folds the user expanded.
  const [openSys, setOpenSys] = createSignal<Set<string>>(new Set())
  // magpie-style role filter for the per-turn message inspector (empty = all).
  const [roleFilter, setRoleFilter] = createSignal<Set<string>>(new Set())
  let noteTimer: ReturnType<typeof setTimeout> | undefined
  let poll: ReturnType<typeof setInterval> | undefined
  let loading = false

  const api = () => (props.session.server?.client ?? ctx.client).rpc(ContextEditor)
  const serverID = () => props.session.server?.id ?? "sidecar"

  const load = async () => {
    if (loading) return
    loading = true
    try {
      const s = (await api().getState({ sessionID: props.session.id })) as unknown as State
      const prev = state()
      setState({
        ...s,
        requests: reuseArr(prev?.requests, s.requests, (r) => r.requestID),
        turns: reuseArr(prev?.turns, s.turns, (t) => t.key),
        system: reuseArr(prev?.system, s.system, (b) => b.text),
        tools: reuseArr(prev?.tools, s.tools, (t) => t.name),
        notes: reuseArr(prev?.notes, s.notes ?? [], (n) => n.name),
        trend: reuseArr(prev?.trend, s.trend ?? [], (t) => t.requestID),
      })
      if (!dirty()) {
        setExcluded([...s.policy.excludedTurns])
        setDisabled([...s.policy.disabledTools])
        setOptionsText(JSON.stringify(s.policy.options ?? {}, null, 2))
      }
      const names = (s.notes ?? []).map((n) => n.name)
      if (!names.includes(selectedNote())) setSelectedNote(names[0] ?? "")
      if (!noteEditing()) {
        const cur = (s.notes ?? []).find((n) => n.name === selectedNote())
        setNoteText(cur?.text ?? "")
        setNoteEnabled(cur?.enabled ?? true)
      }
      const asm = (s.requests ?? []).filter((r) => r.type === "assembled")
      if (!asm.some((r) => r.requestID === selectedReq())) setSelectedReq(asm.length ? asm[asm.length - 1].requestID : "")
      setError("")
    } catch (e) {
      setError(fmtErr(e))
    } finally {
      loading = false
    }
  }
  createEffect(() => {
    void props.session.id; void serverID()
    setState(undefined); setReqData(undefined); setSelectedReq(""); setDirty(false); setNoteEditing(false); setNoteSave("idle"); setCreating(false); setNewName(""); setSelectedNote(""); setOpenSys(new Set<string>()); setRenaming(false); setRenameText(""); setNoteView("preview")
    if (noteTimer) { clearTimeout(noteTimer); noteTimer = undefined }
    void load()
  })
  createEffect(() => {
    void serverID()
    const un = api().events.on("changed", (ev) => {
      const d = ev.data as { sessionID?: string }
      if (d?.sessionID === props.session.id) void load()
    })
    onCleanup(un)
  })
  // Cross-process: hooks may fire in another process; poll to pick up disk writes.
  createEffect(() => {
    void serverID(); void props.session.id
    poll = setInterval(() => { void load() }, 2000)
    onCleanup(() => { if (poll) clearInterval(poll) })
  })
  onCleanup(() => { if (noteTimer) clearTimeout(noteTimer) })

  const fetchLogs = async () => {
    try {
      const r = (await api().getLogs({})) as any
      setLogs(r.logs); setDebug(r.debug)
    } catch (e) { setError(fmtErr(e)) }
  }

  const flashCopied = (id: string) => { setCopied(id); setTimeout(() => setCopied(""), 1500) }
  const copyText = async (id: string, text: string) => {
    try { await navigator.clipboard.writeText(text); flashCopied(id) }
    catch {
      const ta = document.createElement("textarea")
      ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0"
      document.body.appendChild(ta); ta.select()
      try { document.execCommand("copy"); flashCopied(id) } catch {}
      document.body.removeChild(ta)
    }
  }

  // Fetch one unified request: the assembled semantic record plus the wire
  // snapshot linked to it via assembledID (may be absent for streaming providers).
  const loadUnified = async (id: string, reqs: RequestMeta[]) => {
    if (reqLoading) return
    reqLoading = true
    try {
      const record = ((await api().getRecord({ sessionID: props.session.id, requestID: id })) as any).record
      const link = reqs.find((r) => r.type === "http" && r.assembledID === id)
      let wire: any
      if (link) wire = ((await api().getWire({ sessionID: props.session.id, wireID: link.requestID })) as any).snapshot
      let compare: any
      try { compare = ((await api().compareWire({ sessionID: props.session.id, requestID: id })) as any).compare } catch { compare = undefined }
      setReqData({ record, wire, compare })
      setError("")
    } catch (e) { setError(fmtErr(e)) }
    finally { reqLoading = false }
  }
  createEffect(() => {
    const id = selectedReq()
    if (!id) { setReqData(undefined); return }
    const reqs = untrack(() => state()?.requests ?? [])
    void loadUnified(id, reqs)
  })
  const loadFullWire = async () => {
    const cur = reqData()
    const link = (state()?.requests ?? []).find((r) => r.type === "http" && r.assembledID === selectedReq())
    if (!cur || !link) return
    try {
      const snap = ((await api().getWire({ sessionID: props.session.id, wireID: link.requestID, maxBytes: FULL_BYTES })) as any).snapshot
      setReqData({ ...cur, wire: snap })
    } catch (e) { setError(fmtErr(e)) }
  }
  const assembledReqs = () => (state()?.requests ?? []).filter((r) => r.type === "assembled")
  const reqIndex = () => assembledReqs().findIndex((r) => r.requestID === selectedReq())
  const stepReq = (d: number) => {
    const list = assembledReqs()
    const i = reqIndex() + d
    if (i >= 0 && i < list.length) setSelectedReq(list[i].requestID)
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
  const discard = () => {
    const s = state()
    if (!s) return
    setExcluded([...s.policy.excludedTurns]); setDisabled([...s.policy.disabledTools])
    setOptionsText(JSON.stringify(s.policy.options ?? {}, null, 2)); setDirty(false)
  }
  const clearAll = async () => {
    await api().setPolicy({ sessionID: props.session.id, excludedTurns: [], disabledTools: [], options: {} })
    setDirty(false); await load()
  }
  const policyActive = () => {
    const s = state()
    return !!s && (s.policy.excludedTurns.length > 0 || s.policy.disabledTools.length > 0 || Object.keys(s.policy.options ?? {}).length > 0)
  }

  const onNoteInput = (text: string) => {
    setNoteText(text); setNoteEditing(true); setNoteSave("saving")
    const sid = props.session.id
    const name = selectedNote()
    if (noteTimer) clearTimeout(noteTimer)
    noteTimer = setTimeout(async () => {
      noteTimer = undefined
      if (sid !== props.session.id) return
      try {
        await api().setNote({ sessionID: sid, name, text })
        setNoteSave("saved"); setNoteEditing(false); setError("")
      } catch (e) { setNoteSave("idle"); setNoteEditing(false); setError(fmtErr(e)) }
    }, 700)
  }
  const toggleNoteEnabled = (enabled: boolean) => {
    setNoteEnabled(enabled)
    void api().setNote({ sessionID: props.session.id, name: selectedNote(), enabled }).catch((e) => setError(fmtErr(e)))
  }
  const selectNote = async (name: string) => {
    if (name === selectedNote()) return
    // Flush any pending debounce to the OLD note before switching.
    if (noteTimer) {
      clearTimeout(noteTimer); noteTimer = undefined
      try { await api().setNote({ sessionID: props.session.id, name: selectedNote(), text: noteText() }) } catch (e) { setError(fmtErr(e)) }
    }
    setSelectedNote(name); setNoteEditing(false); setNoteSave("idle")
    const cur = (state()?.notes ?? []).find((n) => n.name === name)
    setNoteText(cur?.text ?? ""); setNoteEnabled(cur?.enabled ?? true)
  }
  const createNote = async () => {
    const name = newName().trim()
    if (!name) return
    try {
      await api().setNote({ sessionID: props.session.id, name, text: "" })
      setCreating(false); setNewName(""); setError("")
      await load()
      await selectNote(name)
    } catch (e) { setError(fmtErr(e)) }
  }
  const removeNote = async () => {
    const name = selectedNote()
    if (!name) return
    try {
      await api().deleteNote({ sessionID: props.session.id, name })
      setSelectedNote(""); setNoteEditing(false); setNoteSave("idle")
      await load()
    } catch (e) { setError(fmtErr(e)) }
  }
  const commitRename = async () => {
    const from = selectedNote()
    const to = renameText().trim()
    setRenaming(false); setRenameText("")
    if (!from || !to || to === from) return
    // Flush any pending debounce to the OLD name first so it isn't recreated.
    if (noteTimer) {
      clearTimeout(noteTimer); noteTimer = undefined
      try { await api().setNote({ sessionID: props.session.id, name: from, text: noteText() }) } catch (e) { setError(fmtErr(e)) }
    }
    try {
      const r = (await api().renameNote({ sessionID: props.session.id, from, to })) as any
      if (!r.ok) { setError(r.error ?? "rename failed"); return }
      setError("")
      await load()
      setSelectedNote(r.name)
      const cur = (state()?.notes ?? []).find((n) => n.name === r.name)
      setNoteText(cur?.text ?? ""); setNoteEnabled(cur?.enabled ?? true)
    } catch (e) { setError(fmtErr(e)) }
  }

  const isExcluded = (t: Turn) => excluded().includes(t.key) && !t.current
  const isDisabled = (t: Tool) => disabled().includes(t.name)

  const logText = () => {
    const d = debug()
    const head = [
      `${ctx.t("log.session")}: ${props.session.id}`,
      d ? `${ctx.t("log.captured")}: ${d.capturedSessions.join(", ") || "(none)"} · hooks context=${d.hookCounts.context} http=${d.hookCounts["http.request"]} compaction=${d.hookCounts.compaction}` : "",
      d ? `${ctx.t("log.server")}: ${d.location} · v${d.appVersion} · inst=${d.instance}` : "",
      d ? `store: ${d.storeRoot}` : "",
    ].filter(Boolean)
    const lines = [...logs()].reverse().map((l) =>
      `${new Date(l.ts).toLocaleTimeString()} [${l.level}] ${l.event}${l.sessionID ? ` sid=${l.sessionID}` : ""}${l.detail ? ` — ${l.detail}` : ""}`)
    return [...head, ...lines].join("\n")
  }

  // Notes tab body: a standalone card that stretches to fill the remaining panel
  // height; the note box (preview or editor) flexes inside it.
  const notesCard = (s: () => State) => (
    <div style={{ ...card, flex: "1", "min-height": "0" }}>
      <div style={{ display: "flex", gap: "6px", "align-items": "center" }}>
        <span style={sectionTitle}>{ctx.t("note.title")}</span>
        <span style={{ ...muted, "margin-left": "auto" }}>{(s().notes ?? []).length}</span>
      </div>
      <label style={{ display: "flex", gap: "6px", "align-items": "center" }}>
        <input type="checkbox" checked={noteEnabled()} onChange={(e) => toggleNoteEnabled(e.currentTarget.checked)} />
        <span>{ctx.t("note.enabled")}</span>
        <span style={{ ...muted, "margin-left": "auto" }}>{noteSave() === "saving" ? ctx.t("note.saving") : noteSave() === "saved" ? ctx.t("note.autosaved") : ""}</span>
      </label>
      <div style={{ display: "flex", "flex-wrap": "wrap", gap: "4px", "align-items": "center" }}>
        <For each={s().notes ?? []}>
          {(n) => (
            <button style={noteChip(n.name === selectedNote())} onClick={() => void selectNote(n.name)}>{n.name}</button>
          )}
        </For>
        <Show when={!creating()} fallback={
          <input value={newName()} onInput={(e) => setNewName(e.currentTarget.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void createNote(); if (e.key === "Escape") { setCreating(false); setNewName("") } }}
            placeholder={ctx.t("note.namePlaceholder")} autofocus
            style={{ "font-size": "11px", background: "transparent", color: "inherit", border, "border-radius": "10px", padding: "1px 8px", width: "120px" }} />
        }>
          <button style={noteChip(false)} onClick={() => setCreating(true)}>＋ {ctx.t("note.new")}</button>
        </Show>
        <Show when={renaming()}>
          <input value={renameText()} onInput={(e) => setRenameText(e.currentTarget.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void commitRename(); if (e.key === "Escape") { setRenaming(false); setRenameText("") } }}
            placeholder={ctx.t("note.renamePlaceholder")} autofocus
            style={{ "font-size": "11px", background: "transparent", color: "inherit", border, "border-radius": "10px", padding: "1px 8px", width: "120px" }} />
        </Show>
      </div>
      <Show when={selectedNote()} fallback={<div style={muted}>{ctx.t("note.none")}</div>}>
        <div style={{ display: "flex", gap: "8px", "align-items": "center" }}>
          <button style={linkBtn} onClick={() => setNoteView(noteView() === "edit" ? "preview" : "edit")}>
            {noteView() === "edit" ? ctx.t("note.preview") : ctx.t("note.edit")}
          </button>
          <button style={linkBtn} onClick={() => { setRenaming(true); setRenameText(selectedNote()) }}>{ctx.t("note.rename")}</button>
          <span style={{ ...muted, "font-size": "10px", flex: "1", "word-break": "break-all" }}>
            {noteText().length} chars · {(s().notes ?? []).find((n) => n.name === selectedNote())?.path ?? ""}
          </span>
          <button style={linkBtn} onClick={() => void removeNote()}>{ctx.t("note.delete")}</button>
        </div>
        <Show when={noteView() === "edit"} fallback={
          <div class="ce-md" innerHTML={renderMarkdown(noteText())}
            style={{ flex: "1", "min-height": "0", overflow: "auto", border, "border-radius": "6px", padding: "8px", "font-size": "12px" }} />
        }>
          <textarea value={noteText()} onInput={(e) => onNoteInput(e.currentTarget.value)} placeholder={ctx.t("note.placeholder")}
            style={{ flex: "1", "min-height": "0", resize: "none", "font-family": "monospace", "font-size": "12px", background: "transparent", color: "inherit", border, "border-radius": "6px", padding: "6px", width: "100%", "box-sizing": "border-box" }} />
        </Show>
      </Show>
    </div>
  )

  return (
    <div style={{ display: "flex", "flex-direction": "column", gap: "10px", padding: "10px", "font-size": "12px", height: "100%", "box-sizing": "border-box", overflow: isNotes() ? "hidden" : "auto" }}>
      <style>{MD_CSS}</style>
      {/* Status header: no buttons, glanceable. */}
      <div style={{ display: "flex", gap: "8px", "align-items": "center" }}>
        <span style={{ width: "8px", height: "8px", "border-radius": "50%", background: state()?.captured ? "#4caf7d" : "#e5a534", "flex-shrink": "0" }} />
        <span style={{ "font-weight": "600" }}>
          {state()?.captured ? `${ctx.t("status.captured")} ${state()!.requests.length} ${ctx.t("status.requests")}` : ctx.t("status.waiting")}
        </span>
      </div>
      <div style={{ ...muted, "font-size": "11px" }}>{ctx.t("banner")}</div>
      <Show when={error()}>
        <div style={{ color: "#e5534b", "white-space": "pre-wrap", "word-break": "break-word", "font-family": "monospace", "font-size": "11px", border, "border-radius": "6px", padding: "6px", "max-height": "160px", overflow: "auto" }}>{error()}</div>
      </Show>

      <Show when={state()} fallback={<div style={muted}>{ctx.t("waiting")}</div>}>
        {(s) => (
          <>
            <Show when={isNotes()}>{notesCard(s)}</Show>
            <Show when={!isNotes()}>{(
              <>
            {/* magpie-style context composition + evolution trend. */}
            <Show when={s().composition}>
              {(comp) => (
                <div style={card}>
                  <div style={{ display: "flex", "align-items": "center", gap: "8px" }}>
                    <span style={sectionTitle}>{ctx.t("sec.comp")}</span>
                    <Show when={s().headroom}>
                      <span style={{ ...muted, "margin-left": "auto", "white-space": "nowrap", "font-size": "11px" }}>
                        {fmtTok(s().headroom!.used)} / {s().headroom!.limit ? fmtTok(s().headroom!.limit!) : "?"}
                      </span>
                    </Show>
                  </div>
                  <Show when={s().headroom?.limit}>
                    <div style={{ height: "4px", "border-radius": "2px", background: "rgba(128,128,128,.2)", overflow: "hidden" }}>
                      <div style={{ height: "100%", width: `${Math.min(100, (s().headroom!.used / s().headroom!.limit!) * 100)}%`, background: (s().headroom!.used / s().headroom!.limit!) > 0.85 ? "#e5534b" : (s().headroom!.used / s().headroom!.limit!) > 0.6 ? "#e5a534" : "#4caf7d" }} />
                    </div>
                  </Show>
                  <div style={{ display: "flex", height: "10px", "border-radius": "5px", overflow: "hidden", border }}>
                    <For each={COMP_KEYS}>
                      {(k) => (<div title={`${COMP_LABEL[k]} ${comp()[k]}t`} style={{ width: `${comp().total ? (comp()[k] / comp().total) * 100 : 0}%`, background: COMP_COLOR[k] }} />)}
                    </For>
                  </div>
                  <div style={{ display: "flex", "flex-wrap": "wrap", gap: "8px" }}>
                    <For each={COMP_KEYS}>
                      {(k) => (
                        <span style={{ display: "inline-flex", gap: "4px", "align-items": "center", "font-size": "11px" }}>
                          <span style={{ width: "8px", height: "8px", "border-radius": "2px", background: COMP_COLOR[k] }} />
                          {COMP_LABEL[k]} <span style={muted}>{comp()[k]}t</span>
                        </span>
                      )}
                    </For>
                  </div>
                  <Show when={(s().trend ?? []).length}>
                    <div style={{ display: "flex", gap: "2px", "align-items": "flex-end", height: "56px", "margin-top": "4px" }}>
                      <For each={s().trend ?? []}>
                        {(p) => (
                          <div
                            title={p.compaction ? "✂ compaction" : `${p.comp?.total ?? 0}t${p.bloat ? " ⚡ bloat" : ""}`}
                            onClick={() => { if (!p.compaction) setSelectedReq(p.requestID) }}
                            style={{ flex: "1", "min-width": "6px", height: "100%", display: "flex", "flex-direction": "column", "justify-content": "flex-end", cursor: p.compaction ? "default" : "pointer", position: "relative" }}>
                            <Show when={p.compaction || p.bloat}>
                              <span style={{ position: "absolute", top: "-2px", left: "0", "font-size": "9px", "line-height": "1" }}>{p.compaction ? "✂" : "⚡"}</span>
                            </Show>
                            <Show when={p.comp} fallback={<div style={{ height: "2px", background: "#e5a534", width: "100%" }} />}>
                              {(c) => (
                                <div style={{ display: "flex", "flex-direction": "column", width: "100%", height: `${(c().total / maxTrend(s())) * 100}%`, "border-radius": "2px", overflow: "hidden" }}>
                                  <For each={COMP_KEYS}>
                                    {(k) => (<div style={{ width: "100%", height: `${c().total ? (c()[k] / c().total) * 100 : 0}%`, background: COMP_COLOR[k] }} />)}
                                  </For>
                                </div>
                              )}
                            </Show>
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
                  <Show when={(s().topConsumers ?? []).length}>
                    <details>
                      <summary style={{ cursor: "pointer", ...muted }}>{ctx.t("sec.top")}</summary>
                      <For each={s().topConsumers ?? []}>
                        {(c) => (
                          <div style={{ display: "flex", gap: "6px", "align-items": "center", "font-size": "11px", "margin-top": "2px" }}>
                            <span style={{ flex: "1" }}>{c.name}</span>
                            <div style={{ width: "80px", height: "4px", background: "rgba(128,128,128,.2)", "border-radius": "2px", overflow: "hidden" }}>
                              <div style={{ height: "100%", width: `${(c.tokens / (s().topConsumers![0].tokens || 1)) * 100}%`, background: COMP_COLOR.toolResults }} />
                            </div>
                            <span style={muted}>{c.tokens}t</span>
                          </div>
                        )}
                      </For>
                    </details>
                  </Show>
                </div>
              )}
            </Show>
            {/* Section 1: what will be sent next (inline editing). */}
            <div style={card}>
              <div style={sectionTitle}>{ctx.t("sec.next")}</div>
              <Show when={s().turns.length} fallback={<div style={muted}>{ctx.t("empty")}</div>}>
                <For each={s().turns}>
                  {(t) => (
                    <label style={{ display: "flex", gap: "6px", "align-items": "flex-start", cursor: t.current ? "default" : "pointer" }}>
                      <input type="checkbox" checked={!isExcluded(t)} disabled={t.current} onChange={() => toggleTurn(t)} style={{ "margin-top": "2px" }} />
                      <span style={{ "text-decoration": isExcluded(t) ? "line-through" : "none", opacity: isExcluded(t) ? "0.45" : "1", "word-break": "break-word", flex: "1" }}>
                        {t.preview}
                        <Show when={t.current}><span style={{ ...muted, "margin-left": "4px" }}>{ctx.t("current")}</span></Show>
                      </span>
                      <span style={{ ...muted, "white-space": "nowrap" }}>{t.tokens}t</span>
                    </label>
                  )}
                </For>
              </Show>
              <div style={{ display: "flex", "flex-wrap": "wrap", gap: "4px" }}>
                <For each={s().tools}>
                  {(t) => (
                    <label title={t.description} style={{ display: "inline-flex", gap: "4px", "align-items": "center", border, "border-radius": "10px", padding: "1px 8px", cursor: "pointer", opacity: isDisabled(t) ? "0.4" : "1", "text-decoration": isDisabled(t) ? "line-through" : "none" }}>
                      <input type="checkbox" checked={!isDisabled(t)} onChange={() => toggleTool(t)} style={{ width: "12px", height: "12px" }} />
                      <span>{t.name}</span>
                    </label>
                  )}
                </For>
              </div>
              <details>
                <summary style={{ cursor: "pointer", ...muted }}>{ctx.t("system")} · {s().system.length}</summary>
                <For each={s().system}>
                  {(b) => (
                    <details style={{ border, "border-radius": "6px", padding: "4px 8px", "margin-top": "4px" }}
                      open={openSys().has(b.text)}
                      onToggle={(e) => { const o = e.currentTarget.open; setOpenSys((prev) => { const n = new Set(prev); if (o) n.add(b.text); else n.delete(b.text); return n }) }}>
                      <summary style={{ cursor: "pointer" }}>{b.text.slice(0, 60) || "(empty)"} <span style={muted}>{b.tokens}t</span></summary>
                      <pre style={{ "white-space": "pre-wrap", "word-break": "break-word", "max-height": "240px", overflow: "auto" }}>{b.text}</pre>
                    </details>
                  )}
                </For>
              </details>
              <details>
                <summary style={{ cursor: "pointer", ...muted }}>{ctx.t("options")}</summary>
                <textarea value={optionsText()} onInput={(e) => { setOptionsText(e.currentTarget.value); setDirty(true) }} rows={4}
                  style={{ "font-family": "monospace", "font-size": "11px", background: "transparent", color: "inherit", border, "border-radius": "6px", padding: "6px", width: "100%", "box-sizing": "border-box", "margin-top": "4px" }} />
              </details>
              {/* Action bar appears only when there is something to commit. */}
              <Show when={dirty()}>
                <div style={{ display: "flex", gap: "6px", "align-items": "center", "border-top": border, "padding-top": "6px" }}>
                  <button style={primaryBtn} onClick={() => void apply()}>{ctx.t("apply")}</button>
                  <button style={btn} onClick={discard}>{ctx.t("discard")}</button>
                  <span style={{ ...muted, "margin-left": "auto" }}>{ctx.t("unapplied")}</span>
                </div>
              </Show>
              <Show when={!dirty() && policyActive()}>
                <div style={{ "border-top": border, "padding-top": "6px" }}>
                  <button style={linkBtn} onClick={() => void clearAll()}>{ctx.t("clear")}</button>
                </div>
              </Show>
            </div>

            {/* Section 2: ONE unified latest complete request, rendered readably. */}
            <div style={card}>
              <div style={{ display: "flex", gap: "6px", "align-items": "center", "flex-wrap": "wrap" }}>
                <span style={sectionTitle}>{ctx.t("req.latest")}</span>
                <span style={muted}>{reqIndex() + 1}/{assembledReqs().length}</span>
                <span style={{ ...muted, "margin-left": "auto", display: "flex", gap: "6px", "align-items": "center" }}>
                  <button style={linkBtn} disabled={reqIndex() <= 0} onClick={() => stepReq(-1)}>{ctx.t("req.prev")}</button>
                  <button style={linkBtn} disabled={reqIndex() >= assembledReqs().length - 1} onClick={() => stepReq(1)}>{ctx.t("req.next")}</button>
                  <button style={linkBtn} onClick={() => { const l = assembledReqs(); if (l.length) setSelectedReq(l[l.length - 1].requestID) }}>{ctx.t("req.jumpLatest")}</button>
                </span>
              </div>
              <Show when={reqData()} fallback={<div style={muted}>{assembledReqs().length ? ctx.t("req.loading") : ctx.t("req.empty")}</div>}>
                {(d) => (
                  <>
                    <div style={{ ...muted, "font-size": "11px", display: "flex", gap: "8px", "flex-wrap": "wrap" }}>
                      <span>{new Date(d().record.at).toLocaleTimeString()}</span>
                      <span>{d().record.model || "—"}</span>
                      <Show when={d().record.agent}><span>agent={d().record.agent}</span></Show>
                      <span>{(d().record.messages ?? []).length}m · {(d().record.tools ?? []).length} tools · {fmtBytes(d().record.bytes ?? 0)}</span>
                      <Show when={d().wire}><span>wire {fmtBytes(d().wire.wireBytes ?? 0)} · {d().wire.format}</span></Show>
                    </div>
                    <Show when={d().compare}>
                      {(c) => (
                        <details>
                          <summary style={{ cursor: "pointer", display: "flex", gap: "6px", "align-items": "center", "flex-wrap": "wrap" }}>
                            <span style={sectionTitle}>{ctx.t("req.compare")}</span>
                            <Show when={c().hasWire} fallback={<span style={muted}>{ctx.t("req.compareNoWire")}</span>}>
                              <Show when={!c().truncated && c().supported} fallback={<span style={muted}>{c().truncated ? ctx.t("req.compareTrunc") : ctx.t("req.compareUnsupported")}</span>}>
                                <Show when={c().match} fallback={<span style={badge(c().counts.content > 0 ? "#e5534b" : "#e5a534")}>{c().counts.content} {ctx.t("req.compareContent")} · {c().counts.wrapper} {ctx.t("req.compareWrapper")}</span>}>
                                  <span style={badge("#4caf7d")}>✓ {ctx.t("req.compareMatch")}</span>
                                </Show>
                              </Show>
                            </Show>
                          </summary>
                          <div style={{ ...muted, "font-size": "11px", "margin-top": "4px" }}>{ctx.t("req.compareHint")}</div>
                          <For each={(c().diffs ?? []).slice(0, 60)}>
                            {(df: any) => (
                              <div style={{ border, "border-radius": "6px", padding: "4px 8px", "margin-top": "4px", opacity: df.wrapper ? 0.6 : 1 }}>
                                <div style={{ display: "flex", gap: "6px", "align-items": "center", "font-size": "11px" }}>
                                  <span style={badge(df.wrapper ? "#888" : "#e5534b")}>{df.kind === "only-predicted" ? ctx.t("req.onlyPredicted") : df.kind === "only-actual" ? ctx.t("req.onlyActual") : ctx.t("req.changed")}</span>
                                  <span style={{ "font-family": "monospace", "word-break": "break-all" }}>{df.path}</span>
                                </div>
                                <Show when={df.predicted !== undefined}>
                                  <pre style={{ "white-space": "pre-wrap", "word-break": "break-word", "font-size": "10px", "max-height": "80px", overflow: "auto" }}>{ctx.t("req.predicted")}: {JSON.stringify(df.predicted)?.slice(0, 200)}</pre>
                                </Show>
                                <Show when={df.actual !== undefined}>
                                  <pre style={{ "white-space": "pre-wrap", "word-break": "break-word", "font-size": "10px", "max-height": "80px", overflow: "auto" }}>{ctx.t("req.actual")}: {JSON.stringify(df.actual)?.slice(0, 200)}</pre>
                                </Show>
                              </div>
                            )}
                          </For>
                        </details>
                      )}
                    </Show>
                    <details>
                      <summary style={{ cursor: "pointer", ...muted }}>{ctx.t("req.system")} · {(d().record.system ?? []).length}</summary>
                      <For each={d().record.system ?? []}>
                        {(b: any) => (
                          <details style={{ border, "border-radius": "6px", padding: "4px 8px", "margin-top": "4px" }}>
                            <summary style={{ cursor: "pointer" }}>{(b.text ?? "").slice(0, 60) || "(empty)"} <span style={muted}>{estTok(b.text ?? "")}t</span></summary>
                            <div class="ce-md" style={{ "max-height": "240px", overflow: "auto" }} innerHTML={renderMarkdown(b.text ?? "")} />
                          </details>
                        )}
                      </For>
                    </details>
                    <div style={{ display: "flex", gap: "6px", "align-items": "center", "flex-wrap": "wrap" }}>
                      <span style={sectionTitle}>{ctx.t("req.messages")}</span>
                      <For each={ROLE_KEYS}>
                        {(rk) => (
                          <button style={noteChip(roleFilter().has(rk))} onClick={() => setRoleFilter((prev) => { const n = new Set(prev); if (n.has(rk)) n.delete(rk); else n.add(rk); return n })}>{rk}</button>
                        )}
                      </For>
                    </div>
                    <For each={(d().record.messages ?? []).filter((m: any) => roleFilter().size === 0 || roleFilter().has(m.role))}>
                      {(m: any) => (
                        <details style={{ border, "border-radius": "6px", padding: "4px 8px" }}>
                          <summary style={{ cursor: "pointer", display: "flex", gap: "6px", "align-items": "center" }}>
                            <span style={badge(kindTone(m.role === "user" ? "context" : m.role === "assistant" ? "http" : "compaction"))}>{m.role}</span>
                            <span style={{ flex: "1", overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}>{msgSummary(m)}</span>
                            <span style={{ ...muted, "white-space": "nowrap", "font-size": "10px" }}>{estTok(JSON.stringify(m.content))}t</span>
                          </summary>
                          <For each={Array.isArray(m.content) ? m.content : []}>
                            {(p: any) => (
                              <Show when={p.type === "text"} fallback={
                                <Show when={isToolCall(p) || isToolResult(p)} fallback={
                                  <pre style={{ "white-space": "pre-wrap", "word-break": "break-word", "font-size": "11px", "max-height": "160px", overflow: "auto" }}>{JSON.stringify(p, null, 2)}</pre>
                                }>
                                  <div style={{ border, "border-radius": "6px", padding: "4px 8px", "margin-top": "4px" }}>
                                    <div style={{ display: "flex", gap: "6px", "align-items": "center" }}>
                                      <span style={badge(isToolResult(p) ? "#e5a534" : "#5b9dd9")}>{isToolResult(p) ? ctx.t("req.toolResult") : ctx.t("req.toolCall")}</span>
                                      <span style={{ "font-weight": "600" }}>{partName(p)}</span>
                                    </div>
                                    <Show when={isToolCall(p)}>
                                      <pre style={{ "white-space": "pre-wrap", "word-break": "break-word", "font-size": "11px", "max-height": "160px", overflow: "auto" }}>{JSON.stringify(partInput(p) ?? {}, null, 2)}</pre>
                                    </Show>
                                    <Show when={isToolResult(p)}>
                                      <Show when={typeof (p.result ?? p.output ?? p.state?.output) === "string"} fallback={
                                        <pre style={{ "white-space": "pre-wrap", "word-break": "break-word", "font-size": "11px", "max-height": "200px", overflow: "auto" }}>{partOutput(p)}</pre>
                                      }>
                                        <div class="ce-md" style={{ "max-height": "200px", overflow: "auto" }} innerHTML={renderMarkdown(partOutput(p))} />
                                      </Show>
                                    </Show>
                                  </div>
                                </Show>
                              }>
                                <div class="ce-md" innerHTML={renderMarkdown(p.text ?? "")} />
                              </Show>
                            )}
                          </For>
                          <button style={linkBtn} onClick={() => void copyText(`msg-${selectedReq()}-${m.id ?? ""}`, JSON.stringify(m.content, null, 2))}>{ctx.t("req.copy")}</button>
                        </details>
                      )}
                    </For>
                    <details>
                      <summary style={{ cursor: "pointer", ...muted }}>{ctx.t("req.tools")} · {(d().record.tools ?? []).length}</summary>
                      <For each={d().record.tools ?? []}>
                        {(t: any) => (
                          <details style={{ border, "border-radius": "6px", padding: "4px 8px", "margin-top": "4px" }}>
                            <summary style={{ cursor: "pointer" }}><span style={{ "font-weight": "600" }}>{t.name}</span> <span style={muted}>{(t.description ?? "").slice(0, 60)}</span></summary>
                            <div style={{ ...muted, "font-size": "11px" }}>{ctx.t("req.schema")}</div>
                            <Show when={t.schema !== undefined} fallback={<div style={muted}>{ctx.t("req.noSchema")}</div>}>
                              <pre style={{ "white-space": "pre-wrap", "word-break": "break-word", "font-size": "11px", "max-height": "200px", overflow: "auto" }}>{JSON.stringify(t.schema, null, 2)}</pre>
                            </Show>
                          </details>
                        )}
                      </For>
                    </details>
                    <details>
                      <summary style={{ cursor: "pointer", ...muted }}>{ctx.t("req.options")}</summary>
                      <pre style={{ "white-space": "pre-wrap", "font-size": "11px" }}>{JSON.stringify(d().record.options ?? {}, null, 2)}</pre>
                    </details>
                    <Show when={d().wire}>
                      <details>
                        <summary style={{ cursor: "pointer", ...muted }}>{ctx.t("req.wire")}</summary>
                        <div style={{ ...muted, "font-size": "11px", "white-space": "pre-wrap" }}>{d().wire.url}{"\n"}format={d().wire.format} · model={d().wire.model} · lossless={String(d().wire.lossless)} · {fmtBytes(d().wire.wireBytes ?? 0)}</div>
                        <details><summary style={{ cursor: "pointer", ...muted }}>{ctx.t("req.headers")}</summary><pre style={{ "white-space": "pre-wrap", "font-size": "11px" }}>{JSON.stringify(d().wire.headers, null, 2)}</pre></details>
                        <Show when={d().wire.truncated}>
                          <button style={{ ...btn, "border-color": "#e5a534" }} onClick={() => void loadFullWire()}>{ctx.t("req.loadfull")}</button>
                        </Show>
                      </details>
                    </Show>
                    <details>
                      <summary style={{ cursor: "pointer", ...muted }}>{ctx.t("req.raw")}</summary>
                      <div style={{ display: "flex", gap: "6px", "align-items": "center", margin: "4px 0" }}>
                        <button style={btn} onClick={() => void copyText(selectedReq(), JSON.stringify({ semantic: d().record, wire: d().wire }, null, 2))}>{ctx.t("req.copy")}</button>
                        <Show when={copied() === selectedReq()}><span style={{ color: "#4caf7d" }}>{ctx.t("req.copied")}</span></Show>
                      </div>
                      <pre style={{ "white-space": "pre-wrap", "word-break": "break-word", "font-size": "11px", border, "border-radius": "6px", padding: "8px", "max-height": "320px", overflow: "auto" }}>{JSON.stringify({ semantic: d().record, wire: d().wire }, null, 2)}</pre>
                    </details>
                  </>
                )}
              </Show>
            </div>

            {/* Section 3: diagnostics, collapsed by default. */}
            <details onToggle={(e) => { if (e.currentTarget.open) void fetchLogs() }}>
              <summary style={{ cursor: "pointer", ...sectionTitle }}>{ctx.t("sec.diag")}</summary>
              <Show when={debug()}>
                {(d) => (
                  <div style={{ ...muted, "font-size": "11px", "white-space": "pre-wrap", "margin-top": "4px" }}>
                    {ctx.t("log.captured")}: {d().capturedSessions.join(", ") || "(none)"} · hooks context={d().hookCounts.context} http={d().hookCounts["http.request"]} compaction={d().hookCounts.compaction}
                    {"\n"}{ctx.t("log.server")}: {d().location} · v{d().appVersion} · inst={d().instance}
                    {"\n"}store: {d().storeRoot}
                  </div>
                )}
              </Show>
              <Show when={debug() && debug().hookCounts.context === 0}>
                <div style={{ color: "#e5a534", "font-size": "11px", "white-space": "pre-wrap", border, "border-radius": "6px", padding: "6px", "margin-top": "4px" }}>{ctx.t("log.hint")}</div>
              </Show>
              <div style={{ display: "flex", gap: "6px", "align-items": "center", "margin-top": "4px" }}>
                <button style={btn} onClick={() => void copyText("log", logText())}>{ctx.t("log.copy")}</button>
                <Show when={copied() === "log"}><span style={{ color: "#4caf7d" }}>{ctx.t("log.copied")}</span></Show>
              </div>
              <Show when={logs().length} fallback={<div style={{ ...muted, "margin-top": "4px" }}>{ctx.t("log.empty")}</div>}>
                <div style={{ border, "border-radius": "6px", padding: "8px", "max-height": "320px", overflow: "auto", display: "flex", "flex-direction": "column", gap: "2px", "margin-top": "4px" }}>
                  <For each={[...logs()].reverse()}>
                    {(l) => (
                      <div style={{ "font-family": "monospace", "font-size": "11px", "white-space": "pre-wrap", "word-break": "break-word", color: l.level === "error" ? "#e5534b" : l.level === "warn" ? "#e5a534" : "inherit" }}>
                        {new Date(l.ts).toLocaleTimeString()} [{l.level}] {l.event}{l.sessionID ? ` sid=${l.sessionID}` : ""}{l.detail ? ` — ${l.detail}` : ""}
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </details>
              </>
            )}</Show>
          </>
        )}
      </Show>
    </div>
  )
}

export default Plugin.define({
  i18n: {
    en: {
      "panel.title": "Context Editor",
      "panel.notes": "Notes",
      "status.captured": "Captured", "status.requests": "requests", "status.waiting": "Waiting for the first model call…",
      banner: "Edits affect only what is sent to the model. Session history is never rewritten.",
      "sec.next": "Next request", "sec.history": "Request history", "sec.diag": "Diagnostics",
      "sec.comp": "Context composition", "sec.top": "Top token consumers",
      turns: "Turns", tools: "Tools", system: "System", options: "Options (JSON)", current: "(current turn)",
      empty: "No turns captured yet. Send a new message to trigger a model call.",
      waiting: "Waiting for a model call… send a message in this session to start capturing.",
      apply: "Apply", discard: "Discard", clear: "Clear all edits", unapplied: "unapplied changes",
      "note.title": "Session notes", "note.emptytag": "empty", "note.enabled": "Auto-inject into every request",
      "note.saving": "saving…", "note.autosaved": "auto-saved", "note.placeholder": "Write a note for this session…",
      "note.new": "new", "note.namePlaceholder": "note name…", "note.delete": "delete", "note.none": "No notes yet. Create one with ＋ new.",
      "note.edit": "edit", "note.preview": "preview", "note.rename": "rename", "note.renamePlaceholder": "new name…",
      "req.search": "Search model / kind / agent…", "req.empty": "No requests captured yet. Send a message to trigger a model call.",
      "req.truncated": "truncated", "req.loadfull": "Load full", "req.copy": "Copy", "req.copied": "Copied",
      "req.system": "System prompt", "req.messages": "Messages", "req.tools": "Tools", "req.options": "Options",
      "req.headers": "Headers (redacted)",
      "req.latest": "Latest complete request", "req.prev": "prev", "req.next": "next", "req.jumpLatest": "latest",
      "req.loading": "Loading request…", "req.wire": "Wire details", "req.raw": "Raw JSON",
      "req.toolCall": "call", "req.toolResult": "result", "req.schema": "Input schema", "req.noSchema": "not recorded",
      "req.compare": "Byte-compare vs actual", "req.compareMatch": "byte-identical to actual",
      "req.compareContent": "content diffs", "req.compareWrapper": "SDK-added",
      "req.compareNoWire": "no linked outbound capture", "req.compareTrunc": "outbound truncated, cannot byte-compare",
      "req.compareUnsupported": "format not predictable",
      "req.compareHint": "Predicted = effective context re-serialized to the provider format. SDK-added wrapper fields (stream / cache markers / ids / params) are expected; content diffs are the ones to watch.",
      "req.onlyPredicted": "predicted only", "req.onlyActual": "actual only", "req.changed": "changed",
      "req.predicted": "predicted", "req.actual": "actual",
      "log.copy": "Copy log", "log.copied": "Copied", "log.empty": "No log entries yet.",
      "log.session": "Session", "log.captured": "Captured sessions", "log.server": "Server",
      "log.hint": "No context hook has fired yet. Send a message in this session; captures are written to the per-user store and read back by whichever process answers this panel.",
    },
    zh: {
      "panel.title": "上下文编辑器",
      "panel.notes": "会话笔记",
      "status.captured": "已捕获", "status.requests": "次请求", "status.waiting": "等待首次模型调用…",
      banner: "编辑仅影响发送给模型的内容，不改写会话历史。",
      "sec.next": "下次发送", "sec.history": "请求历史", "sec.diag": "诊断",
      "sec.comp": "上下文构成", "sec.top": "Token 消耗源 Top",
      turns: "对话轮次", tools: "工具", system: "System", options: "参数（JSON）", current: "（当前轮）",
      empty: "尚未捕获到轮次。发送一条新消息触发模型调用。",
      waiting: "等待模型调用…请在会话中发送一条消息开始捕获。",
      apply: "应用修改", discard: "放弃", clear: "清空全部编辑", unapplied: "有未应用的修改",
      "note.title": "会话笔记", "note.emptytag": "空", "note.enabled": "自动注入每次请求",
      "note.saving": "保存中…", "note.autosaved": "已自动保存", "note.placeholder": "为当前会话写点笔记…",
      "note.new": "新建", "note.namePlaceholder": "笔记名…", "note.delete": "删除", "note.none": "还没有笔记。点 ＋新建 创建一个。",
      "note.edit": "编辑", "note.preview": "预览", "note.rename": "重命名", "note.renamePlaceholder": "新名字…",
      "req.search": "搜索模型 / 类型 / agent…", "req.empty": "尚未捕获到请求。发送一条消息触发模型调用。",
      "req.truncated": "截断", "req.loadfull": "加载完整", "req.copy": "复制", "req.copied": "已复制",
      "req.system": "System 提示", "req.messages": "消息", "req.tools": "工具", "req.options": "参数",
      "req.headers": "请求头（已脱敏）",
      "req.latest": "最新完整请求", "req.prev": "上一条", "req.next": "下一条", "req.jumpLatest": "回到最新",
      "req.loading": "加载请求中…", "req.wire": "出站细节", "req.raw": "查看原始 JSON",
      "req.toolCall": "调用", "req.toolResult": "结果", "req.schema": "参数 schema", "req.noSchema": "未记录",
      "req.compare": "与实际出站逐字节对照", "req.compareMatch": "与实际出站逐字节一致",
      "req.compareContent": "处内容出入", "req.compareWrapper": "处 SDK 附加",
      "req.compareNoWire": "无关联出站捕获，无法对照", "req.compareTrunc": "出站被截断，无法逐字节对照",
      "req.compareUnsupported": "该出站格式无法预测对照",
      "req.compareHint": "预测＝把编辑后的上下文按厂商格式重拼。SDK 附加字段（stream／缓存标记／id／参数）属预期；内容级出入才需关注。",
      "req.onlyPredicted": "仅预测有", "req.onlyActual": "仅实际有", "req.changed": "值不同",
      "req.predicted": "预测", "req.actual": "实际",
      "log.copy": "复制日志", "log.copied": "已复制", "log.empty": "暂无日志。",
      "log.session": "会话", "log.captured": "已捕获会话", "log.server": "server",
      "log.hint": "还没有 context 钩子触发。在本会话发一条消息；捕获会写入每用户存储目录，再由应答本面板的进程读回。",
    },
  },
  setup(ctx) {
    // Two parallel side tabs. Constant objects so the host keeps their identity
    // (and label render) across session switches.
    const editorTab: PanelTab = {
      id: "main",
      get title() { return ctx.t("panel.title") },
      pinned: true,
      closable: false,
      fallback: true,
    }
    const notesTab: PanelTab = {
      id: "notes",
      get title() { return ctx.t("panel.notes") },
      pinned: true,
      closable: false,
    }
    ctx.add(Panel, {
      id: "editor",
      region: "side",
      list: () => [editorTab, notesTab],
      render: (props) => <StudioView session={props.session} tab={props.tab.id} />,
    })
  },
})