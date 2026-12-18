import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"

// Durable per-user store. The GUI may be served by a DIFFERENT process than the
// one whose hooks fire (desktop spawns several opencode servers; only some load
// the plugin). Disk is the cross-process bus: any process that loaded the plugin
// can read what another process wrote. Windows: %LOCALAPPDATA%\opencode\context-editor.
export const STORE_ROOT = process.env.CE_STORE_DIR
  ?? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "opencode", "context-editor")

const MAX_RECORDS = 400
const MAX_WIRE_BYTES = 256 * 1024 // cap stored wire body; full body re-fetchable live
const MAX_LOG = 500

export interface Policy { excludedTurns: string[]; disabledTools: string[]; options: Record<string, unknown>; noteEnabled?: boolean; updatedAt: number }
export interface NoteRec { name: string; text: string; enabled: boolean; bytes: number; path: string }
export interface AssembledRec {
  requestID: string; sessionID: string; at: number; model: string; agent?: string
  system: Array<{ text: string; tokens: number }>
  messages: any[]
  tools: Array<{ name: string; description: string; schema?: unknown }>
  options: Record<string, unknown>
  bytes: number
}
export interface CompactionRec { requestID: string; sessionID: string; at: number; kind: "compaction"; strategy?: string; messages?: any[]; bytes: number }
export interface WireRec {
  wireID: string; sessionID: string; assembledID?: string; at: number
  url: string; method: string; headers: Record<string, string>
  format: "anthropic" | "openai" | "gemini" | "unknown"; model: string
  body: any; lossless: boolean; wireBytes: number; truncated: boolean
}
export interface LogEntry { ts: number; level: "info" | "warn" | "error"; event: string; sessionID?: string; detail?: string }

const SAFE = /[^a-zA-Z0-9._-]/g
export function safeName(name: string): string {
  const cleaned = name.trim().replace(SAFE, "_").replace(/^_+|_+$/g, "").slice(0, 64)
  return cleaned || "default"
}

export class Store {
  readonly root: string
  constructor(root: string = STORE_ROOT) {
    this.root = root
    mkdirSync(root, { recursive: true })
  }
  private sessionDir(sid: string): string {
    const h = createHash("sha256").update(sid).digest("hex").slice(0, 8)
    const d = join(this.root, "sessions", `${safeName(sid)}-${h}`)
    mkdirSync(d, { recursive: true })
    return d
  }
  private requestsFile(sid: string): string { return join(this.sessionDir(sid), "requests.ndjson") }
  private policyFile(sid: string): string { return join(this.sessionDir(sid), "policy.json") }
  private notesDir(sid: string): string { const d = join(this.sessionDir(sid), "notes"); mkdirSync(d, { recursive: true }); return d }
  private noteFile(sid: string, name: string): string { return join(this.notesDir(sid), `${safeName(name)}.md`) }
  private metaFile(sid: string): string { return join(this.notesDir(sid), "_meta.json") }
  private logFile(): string { return join(this.root, "plugin.log.ndjson") }
  private metaFileGlobal(): string { return join(this.root, "instance.json") }

  appendRecord(sid: string, rec: AssembledRec | CompactionRec | WireRec): void {
    const f = this.requestsFile(sid)
    appendFileSync(f, JSON.stringify(rec) + "\n", "utf8")
    // trim to MAX_RECORDS lines occasionally
    try {
      const lines = readFileSync(f, "utf8").split("\n").filter(Boolean)
      if (lines.length > MAX_RECORDS + 50) writeFileSync(f, lines.slice(-MAX_RECORDS).join("\n") + "\n", "utf8")
    } catch {}
  }
  readRecords(sid: string): Array<AssembledRec | CompactionRec | WireRec> {
    const f = this.requestsFile(sid)
    if (!existsSync(f)) return []
    try {
      return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    } catch { return [] }
  }
  getRecord(sid: string, requestID: string): AssembledRec | CompactionRec | undefined {
    return this.readRecords(sid).find((r) => (r as any).requestID === requestID && (r as any).type !== "http") as any
  }
  getWire(sid: string, wireID: string): WireRec | undefined {
    return this.readRecords(sid).find((r) => (r as any).wireID === wireID) as any
  }

  getPolicy(sid: string): Policy {
    try {
      const p = JSON.parse(readFileSync(this.policyFile(sid), "utf8"))
      return { excludedTurns: p.excludedTurns ?? [], disabledTools: p.disabledTools ?? [], options: p.options ?? {}, noteEnabled: p.noteEnabled, updatedAt: p.updatedAt ?? 0 }
    } catch { return { excludedTurns: [], disabledTools: [], options: {}, updatedAt: 0 } }
  }
  setPolicy(sid: string, patch: Partial<Policy>): Policy {
    const cur = this.getPolicy(sid)
    const next: Policy = { ...cur, ...patch, updatedAt: Date.now() }
    writeFileSync(this.policyFile(sid), JSON.stringify(next, null, 2), "utf8")
    return next
  }

  // ---- multi-note ----
  private readMeta(sid: string): Record<string, { enabled: boolean }> {
    try { return JSON.parse(readFileSync(this.metaFile(sid), "utf8")) ?? {} } catch { return {} }
  }
  private writeMeta(sid: string, m: Record<string, { enabled: boolean }>): void {
    writeFileSync(this.metaFile(sid), JSON.stringify(m, null, 2), "utf8")
  }
  listNotes(sid: string): NoteRec[] {
    const dir = this.notesDir(sid)
    const meta = this.readMeta(sid)
    let files: string[] = []
    try { files = readdirSync(dir).filter((f) => f.endsWith(".md")) } catch {}
    return files.sort().map((f) => {
      const name = f.slice(0, -3)
      const p = join(dir, f)
      let text = ""
      try { text = readFileSync(p, "utf8") } catch {}
      return { name, text, enabled: meta[name]?.enabled ?? true, bytes: Buffer.byteLength(text, "utf8"), path: p }
    })
  }
  getNote(sid: string, name?: string): NoteRec | undefined {
    const all = this.listNotes(sid)
    if (!all.length) return undefined
    if (!name) return all[0]
    return all.find((n) => n.name === safeName(name))
  }
  setNote(sid: string, name: string | undefined, text: string | undefined, enabled: boolean | undefined): NoteRec {
    const target = safeName(name ?? this.getNote(sid)?.name ?? "default")
    const p = this.noteFile(sid, target)
    if (text !== undefined) writeFileSync(p, text, "utf8")
    else if (!existsSync(p)) writeFileSync(p, "", "utf8")
    const meta = this.readMeta(sid)
    const cur = meta[target] ?? { enabled: true }
    if (enabled !== undefined) cur.enabled = enabled
    meta[target] = cur
    this.writeMeta(sid, meta)
    const body = readFileSync(p, "utf8")
    return { name: target, text: body, enabled: cur.enabled, bytes: Buffer.byteLength(body, "utf8"), path: p }
  }
  deleteNote(sid: string, name: string): boolean {
    const target = safeName(name)
    const p = this.noteFile(sid, target)
    let ok = false
    try { if (existsSync(p)) { rmSync(p); ok = true } } catch {}
    const meta = this.readMeta(sid)
    if (meta[target]) { delete meta[target]; this.writeMeta(sid, meta) }
    return ok
  }
  renameNote(sid: string, from: string, to: string): { ok: boolean; name: string; error?: string } {
    const src = safeName(from)
    const dst = safeName(to)
    if (src === dst) return { ok: true, name: dst }
    const sp = this.noteFile(sid, src)
    const dp = this.noteFile(sid, dst)
    if (!existsSync(sp)) return { ok: false, name: src, error: "source not found" }
    if (existsSync(dp)) return { ok: false, name: dst, error: "target exists" }
    try {
      renameSync(sp, dp)
      const meta = this.readMeta(sid)
      if (meta[src]) { meta[dst] = meta[src]; delete meta[src]; this.writeMeta(sid, meta) }
      return { ok: true, name: dst }
    } catch (e) { return { ok: false, name: src, error: String(e) } }
  }
  /** Enabled notes concatenated, for injection into outgoing messages. */
  enabledNotesText(sid: string): string {
    return this.listNotes(sid).filter((n) => n.enabled && n.text.trim()).map((n) => `## ${n.name}\n${n.text}`).join("\n\n")
  }

  log(e: Omit<LogEntry, "ts">): void {
    try {
      appendFileSync(this.logFile(), JSON.stringify({ ts: Date.now(), ...e }) + "\n", "utf8")
      const lines = readFileSync(this.logFile(), "utf8").split("\n").filter(Boolean)
      if (lines.length > MAX_LOG + 50) writeFileSync(this.logFile(), lines.slice(-MAX_LOG).join("\n") + "\n", "utf8")
    } catch {}
  }
  readLog(limit = 200): LogEntry[] {
    try {
      const lines = readFileSync(this.logFile(), "utf8").split("\n").filter(Boolean)
      return lines.slice(-limit).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    } catch { return [] }
  }
  writeInstance(meta: Record<string, unknown>): void {
    try { writeFileSync(this.metaFileGlobal(), JSON.stringify({ ...meta, ts: Date.now() }, null, 2), "utf8") } catch {}
  }
  readInstance(): Record<string, unknown> | undefined {
    try { return JSON.parse(readFileSync(this.metaFileGlobal(), "utf8")) } catch { return undefined }
  }
  listCapturedSessions(): string[] {
    try {
      const d = join(this.root, "sessions")
      return readdirSync(d).filter((n) => existsSync(join(d, n, "requests.ndjson")))
    } catch { return [] }
  }
}

export const WIRE_CAP = MAX_WIRE_BYTES