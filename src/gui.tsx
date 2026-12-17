import { Plugin, Panel, usePlugin, type PanelTab, type PanelProps } from "@opencode/plugin/gui"
import { createSignal, createEffect, onCleanup, For, Show } from "solid-js"
import { ContextEditor } from "./rpc.js"

interface Turn {
  key: string
  preview: string
  tokens: number
  parts: number
  dropped: boolean
  current: boolean
}
interface Tool { name: string; description: string; disabled: boolean }
interface WireMeta {
  id: string
  ts: number
  kind: string
  format: string
  model: string
  lossless: boolean
  summary: { systemBlocks: number; messages: number; tools: number; tokens: number }
}
interface State {
  captured: boolean
  policy: { excludedTurns: string[]; disabledTools: string[]; options: Record<string, unknown> }
  turns: Turn[]
  tools: Tool[]
  system: Array<{ text: string; tokens: number }>
  options: Record<string, unknown>
  wire: WireMeta[]
}

const border = "1px solid rgba(128,128,128,.3)"
const muted = { opacity: "0.55" } as const

// RPC/transport errors arrive as plain objects; String() would hide them as
// "[object Object]". Surface type/code/message plus the full JSON so the real
// cause is readable (and copyable) in the panel.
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
  "font-size": "12px",
  padding: "3px 10px",
  border,
  "border-radius": "6px",
  background: "transparent",
  color: "inherit",
  cursor: "pointer",
} as const

function StudioView(props: { session: PanelProps["session"] }) {
  const ctx = usePlugin()
  const [state, setState] = createSignal<State | undefined>()
  const [tab, setTab] = createSignal<"context" | "wire" | "log">("context")
  const [excluded, setExcluded] = createSignal<string[]>([])
  const [disabled, setDisabled] = createSignal<string[]>([])
  const [optionsText, setOptionsText] = createSignal("{}")
  const [dirty, setDirty] = createSignal(false)
  const [wireDetail, setWireDetail] = createSignal<any>()
  const [error, setError] = createSignal("")
  const [logs, setLogs] = createSignal<any[]>([])
  const [debug, setDebug] = createSignal<any>(null)
  const [copied, setCopied] = createSignal(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  let loading = false

  // RPC must target the server that runs THIS session's agent loop, not ctx.client
  // (which is always the desktop sidecar). SessionRef.server carries that server's
  // client; hooks fire there, so captures live there. Fall back to sidecar only if
  // the session has no server ref yet.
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
      setError("")
    } catch (e) {
      setError(fmtErr(e))
    } finally {
      loading = false
    }
  }

  const scheduleLoad = () => {
    if (timer) return
    timer = setTimeout(() => {
      timer = undefined
      void load()
    }, 400)
  }

  createEffect(() => {
    const id = props.session.id
    void serverID()
    setState(undefined)
    setWireDetail(undefined)
    setDirty(false)
    void id
    void load()
  })

  // Re-subscribe whenever the routed session moves to another server instance.
  createEffect(() => {
    void serverID()
    const unsubscribe = api().events.on("changed", (event) => {
      const data = event.data as { sessionID?: string }
      if (data?.sessionID === props.session.id) scheduleLoad()
    })
    onCleanup(unsubscribe)
  })
  // Cross-process: hooks can fire in a different process than the one answering RPC,
  // so no "changed" event reaches this panel; poll getState to pick up disk captures.
  createEffect(() => {
    void serverID()
    void props.session.id
    const t = setInterval(() => {
      void load()
    }, 2000)
    onCleanup(() => clearInterval(t))
  })
  onCleanup(() => {
    if (timer) clearTimeout(timer)
  })

  const fetchLogs = async () => {
    try {
      const r = (await api().getLogs({})) as any
      setLogs(r.logs)
      setDebug(r.debug)
    } catch (e) {
      setError(fmtErr(e))
    }
  }
  // Poll the diagnostic log while the Log tab is open (independent of capture events).
  createEffect(() => {
    if (tab() !== "log") return
    void fetchLogs()
    const iv = setInterval(() => void fetchLogs(), 1500)
    onCleanup(() => clearInterval(iv))
  })

  const logText = () => {
    const d = debug()
    const head = [
      `${ctx.t("log.session")}: ${props.session.id}`,
      `${ctx.t("log.target")}: ${serverID()}${props.session.server?.builtin ? ` (${ctx.t("log.builtin")})` : ""}`,
      d ? `${ctx.t("log.captured")}: ${d.capturedSessions.join(", ") || "(none)"} · hooks context=${d.hookCounts.context} http=${d.hookCounts["http.request"]} compaction=${d.hookCounts.compaction}` : "",
      d ? `${ctx.t("log.server")}: ${d.location} · v${d.appVersion} · inst=${d.instance}` : "",
      d ? `${ctx.t("log.instances")}: ${(d.instances ?? []).map((x: any) => `${x.location}@${x.instance}`).join(" | ") || "(none)"}` : "",
      d && d.hookCounts.context === 0 ? ctx.t("log.hint") : "",
    ].filter(Boolean)
    const lines = [...logs()].reverse().map((l) =>
      `${new Date(l.ts).toLocaleTimeString()} [${l.level}] ${l.event}${l.sessionID ? ` sid=${l.sessionID}` : ""}${l.detail ? ` — ${l.detail}` : ""}`)
    return [...head, ...lines].join("\n")
  }
  const copyLog = async () => {
    const text = logText()
    const ok = () => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }
    try {
      await navigator.clipboard.writeText(text)
      ok()
    } catch {
      // Clipboard API can be unavailable in embedded webviews; fall back to execCommand.
      const ta = document.createElement("textarea")
      ta.value = text
      ta.style.position = "fixed"
      ta.style.opacity = "0"
      document.body.appendChild(ta)
      ta.select()
      try {
        document.execCommand("copy")
        ok()
      } catch {}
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
      setDirty(false)
      setError("")
      await load()
    } catch (e) {
      setError(fmtErr(e))
    }
  }

  const reset = async () => {
    await api().setPolicy({ sessionID: props.session.id, excludedTurns: [], disabledTools: [], options: {} })
    setDirty(false)
    await load()
  }

  const openWire = async (id: string) => {
    try {
      const r = (await api().getWire({ sessionID: props.session.id, wireID: id })) as any
      setWireDetail(r.snapshot)
    } catch (e) {
      setError(fmtErr(e))
    }
  }

  const isExcluded = (t: Turn) => excluded().includes(t.key) && !t.current
  const isDisabled = (t: Tool) => disabled().includes(t.name)

  return (
    <div style={{ display: "flex", "flex-direction": "column", gap: "8px", padding: "10px", "font-size": "12px", height: "100%", overflow: "auto" }}>
      <div style={{ display: "flex", gap: "6px", "align-items": "center" }}>
        <button style={{ ...btn, ...(tab() === "context" ? { background: "rgba(128,128,128,.2)" } : {}) }} onClick={() => setTab("context")}>
          {ctx.t("tab.context")}
        </button>
        <button style={{ ...btn, ...(tab() === "wire" ? { background: "rgba(128,128,128,.2)" } : {}) }} onClick={() => setTab("wire")}>
          {ctx.t("tab.wire")}
        </button>
        <button style={{ ...btn, ...(tab() === "log" ? { background: "rgba(128,128,128,.2)" } : {}) }} onClick={() => setTab("log")}>
          {ctx.t("tab.log")}
        </button>
        <button style={{ ...btn, "margin-left": "auto" }} onClick={() => (tab() === "log" ? void fetchLogs() : void load())}>
          {ctx.t("refresh")}
        </button>
      </div>

      <div style={{ ...muted, "font-size": "11px" }}>{ctx.t("banner")}</div>
      <Show when={error()}>
        <div style={{ color: "#e5534b", "white-space": "pre-wrap", "word-break": "break-word", "font-family": "monospace", "font-size": "11px", border, "border-radius": "6px", padding: "6px", "max-height": "200px", overflow: "auto" }}>{error()}</div>
      </Show>

      <Show when={state()} fallback={<div style={muted}>{ctx.t("waiting")}</div>}>
        {(s) => (
          <>
            <Show when={tab() === "context"}>
              <div style={{ display: "flex", gap: "6px" }}>
                <button style={{ ...btn, ...(dirty() ? { "border-color": "#e5a534" } : {}) }} onClick={() => void apply()}>
                  {ctx.t("apply")}
                </button>
                <button style={btn} onClick={() => void reset()}>
                  {ctx.t("reset")}
                </button>
                <Show when={dirty()}>
                  <span style={{ color: "#e5a534", "align-self": "center" }}>{ctx.t("unapplied")}</span>
                </Show>
              </div>

              <div style={{ "font-weight": "600" }}>{ctx.t("turns")}</div>
              <Show when={s().turns.length} fallback={<div style={muted}>{ctx.t("empty")}</div>}>
                <For each={s().turns}>
                  {(t) => (
                    <label style={{ display: "flex", gap: "6px", "align-items": "flex-start", opacity: t.current ? "0.75" : "1" }}>
                      <input type="checkbox" checked={!isExcluded(t)} disabled={t.current} onChange={() => toggleTurn(t)} />
                      <span style={{ "text-decoration": isExcluded(t) ? "line-through" : "none", opacity: isExcluded(t) ? "0.45" : "1", "word-break": "break-word" }}>
                        {t.preview}
                        <Show when={t.current}>
                          <span style={{ ...muted, "margin-left": "4px" }}>{ctx.t("current")}</span>
                        </Show>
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
                    <summary style={{ cursor: "pointer" }}>
                      {b.text.slice(0, 60) || "(empty)"} <span style={muted}>{b.tokens}t</span>
                    </summary>
                    <pre style={{ "white-space": "pre-wrap", "word-break": "break-word", "max-height": "240px", overflow: "auto" }}>{b.text}</pre>
                  </details>
                )}
              </For>

              <div style={{ "font-weight": "600" }}>{ctx.t("options")}</div>
              <textarea
                value={optionsText()}
                onInput={(e) => {
                  setOptionsText(e.currentTarget.value)
                  setDirty(true)
                }}
                rows={5}
                style={{ "font-family": "monospace", "font-size": "11px", background: "transparent", color: "inherit", border, "border-radius": "6px", padding: "6px" }}
              />
            </Show>

            <Show when={tab() === "wire"}>
              <Show when={s().wire.length} fallback={<div style={muted}>{ctx.t("nowire")}</div>}>
                <For each={[...s().wire].reverse()}>
                  {(w) => (
                    <button style={{ ...btn, display: "flex", gap: "8px", "align-items": "center", "text-align": "left" }} onClick={() => void openWire(w.id)}>
                      <span>{new Date(w.ts).toLocaleTimeString()}</span>
                      <span style={muted}>{w.kind}</span>
                      <span>{w.format}</span>
                      <span style={{ color: w.lossless ? "#4caf7d" : "#e5534b" }}>{w.lossless ? ctx.t("lossless") : ctx.t("lossy")}</span>
                      <span style={{ ...muted, "margin-left": "auto" }}>~{w.summary.tokens}t</span>
                    </button>
                  )}
                </For>
              </Show>
              <Show when={wireDetail()}>
                {(d) => (
                  <div style={{ display: "flex", "flex-direction": "column", gap: "6px" }}>
                    <div style={muted}>
                      {d().url} · {d().model} · {d().summary.messages} msgs · {d().summary.tools} tools
                    </div>
                    <details>
                      <summary style={{ cursor: "pointer" }}>{ctx.t("headers")}</summary>
                      <pre style={{ "white-space": "pre-wrap", "font-size": "11px" }}>{JSON.stringify(d().headers, null, 2)}</pre>
                    </details>
                    <pre style={{ "white-space": "pre-wrap", "word-break": "break-word", "font-size": "11px", border, "border-radius": "6px", padding: "8px", "max-height": "480px", overflow: "auto" }}>
                      {JSON.stringify(d().body, null, 2)}
                    </pre>
                  </div>
                )}
              </Show>
            </Show>
          </>
        )}
      </Show>

      <Show when={tab() === "log"}>
        <div style={{ ...muted, "font-size": "11px" }}>
          {ctx.t("log.session")}: {props.session.id}
        </div>
        <div style={{ ...muted, "font-size": "11px" }}>
          {ctx.t("log.target")}: {serverID()}
          {props.session.server?.builtin ? ` (${ctx.t("log.builtin")})` : ""}
        </div>
        <Show when={debug()}>
          {(d) => (
            <div style={{ ...muted, "font-size": "11px", "white-space": "pre-wrap" }}>
              {ctx.t("log.captured")}: {d().capturedSessions.join(", ") || "(none)"} · hooks context={d().hookCounts.context} http={d().hookCounts["http.request"]} compaction={d().hookCounts.compaction}
            </div>
          )}
        </Show>
        <Show when={debug()}>
          {(d) => (
            <div style={{ ...muted, "font-size": "11px", "white-space": "pre-wrap" }}>
              {ctx.t("log.server")}: {d().location} · v{d().appVersion} · inst={d().instance}
            </div>
          )}
        </Show>
        <Show when={debug()}>
          {(d) => (
            <div style={{ ...muted, "font-size": "11px", "white-space": "pre-wrap" }}>
              {ctx.t("log.instances")}: {(d().instances ?? []).map((x: any) => `${x.location}@${x.instance}`).join(" | ") || "(none)"}
            </div>
          )}
        </Show>
        <Show when={debug() && debug().hookCounts.context === 0}>
          <div style={{ color: "#e5a534", "font-size": "11px", "white-space": "pre-wrap", border, "border-radius": "6px", padding: "6px" }}>
            {ctx.t("log.hint")}
          </div>
        </Show>
        <div style={{ display: "flex", gap: "6px", "align-items": "center" }}>
          <button style={btn} onClick={() => void copyLog()}>
            {ctx.t("log.copy")}
          </button>
          <Show when={copied()}>
            <span style={{ color: "#4caf7d" }}>{ctx.t("log.copied")}</span>
          </Show>
        </div>
        <Show when={logs().length} fallback={<div style={muted}>{ctx.t("log.empty")}</div>}>
          <div style={{ border, "border-radius": "6px", padding: "8px", "max-height": "520px", overflow: "auto", display: "flex", "flex-direction": "column", gap: "2px" }}>
            <For each={[...logs()].reverse()}>
              {(l) => (
                <div style={{ "font-family": "monospace", "font-size": "11px", "white-space": "pre-wrap", "word-break": "break-word", color: l.level === "error" ? "#e5534b" : l.level === "warn" ? "#e5a534" : "inherit" }}>
                  {new Date(l.ts).toLocaleTimeString()} [{l.level}] {l.event}
                  {l.sessionID ? ` sid=${l.sessionID}` : ""}
                  {l.detail ? ` — ${l.detail}` : ""}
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
      "tab.context": "Context",
      "tab.wire": "Wire",
      "tab.log": "Log",
      "log.session": "This panel's session id",
      "log.captured": "Sessions with captured context",
      "log.empty": "No log entries yet. Send a message, then check whether context.hook / http.hook appear here.",
      "log.copy": "Copy log",
      "log.copied": "Copied",
      "log.server": "Server answering this panel",
      "log.instances": "Loaded plugin instances (location@id)",
      "log.target": "RPC target (this session's server)",
      "log.builtin": "desktop sidecar",
      "log.hint": "No context hook has fired on this session's server yet. The panel now sends RPC to the server that runs this session (shown above), not the desktop sidecar. If this stays 0 after sending a message, that server did not load the plugin (check its opencode.json plugins) or no model call has run since load. WebSocket-streaming providers bypass http hooks (wire stays empty) while context still captures.",
      banner: "Edits affect only what is sent to the model. Session history is never rewritten.",
      refresh: "Refresh",
      apply: "Apply",
      reset: "Reset",
      unapplied: "unapplied changes",
      turns: "Turns",
      tools: "Tools",
      system: "System",
      options: "Options (JSON)",
      current: "(current turn)",
      empty: "No turns captured yet. Send a new message in this session to trigger a model call — only live requests after the plugin loads are captured; existing history is not shown.",
      waiting: "Waiting for a model call… send a message in this session to start capturing.",
      nowire: "No wire requests captured yet.",
      lossless: "lossless",
      lossy: "lossy",
      headers: "Headers (redacted)",
    },
    zh: {
      "panel.title": "上下文编辑器",
      "tab.context": "上下文",
      "tab.wire": "请求原文",
      "tab.log": "日志",
      "log.session": "本面板的会话 id",
      "log.captured": "已捕获上下文的会话",
      "log.empty": "暂无日志。发一条消息后，看这里是否出现 context.hook / http.hook。",
      "log.copy": "复制日志",
      "log.copied": "已复制",
      "log.server": "应答本面板的 server",
      "log.instances": "已加载的插件实例（location@id）",
      "log.target": "RPC 目标（本会话所在 server）",
      "log.builtin": "桌面自带",
      "log.hint": "本会话所在 server 上还没有 context 钩子触发。面板现在把 RPC 发往跑本会话的 server（见上行），而非桌面自带 sidecar。若发消息后仍为 0，说明那个 server 没加载本插件（检查它的 opencode.json plugins），或加载后还没跑过模型调用。另：走 WebSocket 流式的 provider 不经过 http 钩子（wire 会空），但 context 仍会捕获。",
      banner: "编辑仅影响发送给模型的内容，不改写会话历史。",
      refresh: "刷新",
      apply: "应用",
      reset: "重置",
      unapplied: "有未应用的修改",
      turns: "对话轮次",
      tools: "工具",
      system: "System",
      options: "参数（JSON）",
      current: "（当前轮）",
      empty: "尚未捕获到轮次。请在该会话发送一条新消息触发模型调用——面板只捕获插件加载后的实时请求，已有历史不会自动显示。",
      waiting: "等待模型调用…请在会话中发送一条消息开始捕获。",
      nowire: "尚未捕获到线上请求。",
      lossless: "无损",
      lossy: "有损",
      headers: "请求头（已脱敏）",
    },
  },
  setup(ctx) {
    const tab: PanelTab = {
      id: "main",
      get title() {
        return ctx.t("panel.title")
      },
      // Pinned: listed first without needing to be opened, so the panel is always
      // visible in the side strip (a non-pinned tab stays hidden until opened via +).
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