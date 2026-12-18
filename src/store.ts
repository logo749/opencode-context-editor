/**
 * Disk-primary store (Windows-first). The hook-firing process appends; any
 * process answering RPC reads the same per-user directory, so capture state
 * never depends on which process/instance is alive. Modeled on
 * opencode-prompt-logger: per-session ndjson + content-addressed body blobs,
 * messages/system deduplicated by hash, bounded reads.
 *
 * Root: %LOCALAPPDATA%\opencode\context-editor (per-user). CE_STORE_DIR overrides
 * for tests / non-Windows verification.
 */
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync, renameSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { createHash } from "node:crypto"
import { gunzipSync, inflateSync, brotliDecompressSync } from "node:zlib"
import { editNoteText } from "./policy.js"

export const STORE_ROOT =
  process.env.CE_STORE_DIR ??
  join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "opencode", "context-editor")

export const PREVIEW_BYTES = 2 * 1024 * 1024
export const FULL_BYTES = 16 * 1024 * 1024
export const WIRE_CAP = 32 * 1024 * 1024

const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex")

export function sessionDir(sid: string): string {
  const safe = sid.replace(/[^a-zA-Z0-9_-]/g, "_")
  return join(STORE_ROOT, "sessions", `${safe}-${sha(sid).slice(0, 8)}`)
}
function ensureSession(sid: string): string {
  const d = sessionDir(sid)
  mkdirSync(join(d, "bodies"), { recursive: true })
  return d
}
function appendLine(file: string, obj: unknown) {
  appendFileSync(file, JSON.stringify(obj) + "\n")
}
function readLines<T>(file: string): T[] {
  try {
    return readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l) as T
        } catch {
          return null
        }
      })
      .filter((x): x is T => x !== null)
  } catch {
    return []
  }
}

export interface SystemRec { v: 1; hash: string; system: Array<{ text: string; [k: string]: unknown }> }
export interface MessageRec { v: 1; hash: string; message: any }
export interface AssembledRec {
  type: "assembled"; requestID: string; at: number; kind: string; sessionID: string
  model: string; agent: string; tools: Array<{ name: string; description: string; schema?: unknown }>
  systemHash: string; messageHashes: string[]; bytes: number; options: Record<string, unknown>
  comp?: { system: number; tools: number; history: number; toolResults: number; total: number }
}
export interface HttpRec {
  type: "http"; requestID: string; assembledID: string; at: number; kind: string; sessionID: string
  url: string; model: string; format: string; lossless: boolean
  bodyEncoding: string; contentType: string; wireBytes: number; bodyHash: string
  headers: Record<string, string>; truncated: boolean
  summary: { systemBlocks: number; messages: number; tools: number; tokens: number }
}
export type RequestRec = AssembledRec | HttpRec | { type: "compaction"; requestID: string; at: number; kind: "compaction"; sessionID: string }

export function writeSystem(sid: string, system: Array<{ text: string; [k: string]: unknown }>): string {
  const d = ensureSession(sid)
  const hash = sha(JSON.stringify(system))
  const file = join(d, "systems.ndjson")
  const known = new Set(readLines<SystemRec>(file).map((r) => r.hash))
  if (!known.has(hash)) appendLine(file, { v: 1, hash, system })
  return hash
}
export function writeMessages(sid: string, messages: any[]): string[] {
  const d = ensureSession(sid)
  const file = join(d, "messages.ndjson")
  const known = new Set(readLines<MessageRec>(file).map((r) => r.hash))
  const hashes: string[] = []
  for (const m of messages) {
    const hash = sha(JSON.stringify(m))
    hashes.push(hash)
    if (!known.has(hash)) {
      appendLine(file, { v: 1, hash, message: m })
      known.add(hash)
    }
  }
  return hashes
}
export function writeBody(sid: string, bytes: Buffer, encoding: string): { hash: string; truncated: boolean } {
  const d = ensureSession(sid)
  const truncated = bytes.length > WIRE_CAP
  const blob = truncated ? bytes.subarray(0, WIRE_CAP) : bytes
  const hash = sha(blob)
  const file = join(d, "bodies", `${hash}.bin`)
  if (!existsSync(file)) writeFileSync(file, blob)
  return { hash, truncated }
}
export function recordAssembled(sid: string, rec: Omit<AssembledRec, "type" | "sessionID">) {
  appendLine(join(ensureSession(sid), "requests.ndjson"), { type: "assembled", sessionID: sid, ...rec })
}
export function recordHttp(sid: string, rec: Omit<HttpRec, "type" | "sessionID">) {
  appendLine(join(ensureSession(sid), "requests.ndjson"), { type: "http", sessionID: sid, ...rec })
}
export function recordCompaction(sid: string, requestID: string) {
  appendLine(join(ensureSession(sid), "requests.ndjson"), { type: "compaction", sessionID: sid, requestID, at: Date.now(), kind: "compaction" })
}
export function readRequests(sid: string): RequestRec[] {
  return readLines<RequestRec>(join(sessionDir(sid), "requests.ndjson"))
}
export function readSystem(sid: string, hash: string): SystemRec["system"] {
  return readLines<SystemRec>(join(sessionDir(sid), "systems.ndjson")).find((r) => r.hash === hash)?.system ?? []
}
export function readMessages(sid: string, hashes: string[]): any[] {
  const map = new Map(readLines<MessageRec>(join(sessionDir(sid), "messages.ndjson")).map((r) => [r.hash, r.message]))
  return hashes.map((h) => map.get(h)).filter((m) => m !== undefined)
}
export function readBody(sid: string, hash: string, encoding: string, maxBytes: number): { body: unknown; truncated: boolean; fullBytes: number; moreAvailable: boolean } {
  const file = join(sessionDir(sid), "bodies", `${hash}.bin`)
  let raw: Buffer
  try {
    raw = readFileSync(file)
  } catch {
    return { body: undefined, truncated: true, fullBytes: 0, moreAvailable: false }
  }
  let decoded: Buffer = raw
  try {
    if (encoding === "gzip") decoded = gunzipSync(raw)
    else if (encoding === "deflate") decoded = inflateSync(raw)
    else if (encoding === "br") decoded = brotliDecompressSync(raw)
  } catch {
    decoded = raw
  }
  const fullBytes = decoded.length
  const slice = decoded.subarray(0, maxBytes)
  const truncated = fullBytes > maxBytes
  let body: unknown
  try {
    body = JSON.parse(slice.toString("utf8"))
  } catch {
    body = { _raw: slice.toString("utf8") }
  }
  return { body, truncated, fullBytes, moreAvailable: truncated && maxBytes < FULL_BYTES }
}

export function readPolicy(sid: string): any | null {
  try {
    return JSON.parse(readFileSync(join(sessionDir(sid), "policy.json"), "utf8"))
  } catch {
    return null
  }
}
export function writePolicy(sid: string, p: unknown) {
  writeFileSync(join(ensureSession(sid), "policy.json"), JSON.stringify(p))
}

// Per-session notes: multiple named Markdown files outside the repo
// (opencode-notes style, extended to a notes/ directory). A legacy single
// note.md is migrated to notes/default.md on first access.
export const DEFAULT_NOTE = "default"
export function safeNoteName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim().slice(0, 64)
  return cleaned.length > 0 ? cleaned : DEFAULT_NOTE
}
export function notesDir(sid: string): string {
  return join(sessionDir(sid), "notes")
}
export function notePath(sid: string, name: string = DEFAULT_NOTE): string {
  return join(notesDir(sid), `${safeNoteName(name)}.md`)
}
function migrateLegacyNote(sid: string) {
  const legacy = join(sessionDir(sid), "note.md")
  const dir = notesDir(sid)
  const target = join(dir, `${DEFAULT_NOTE}.md`)
  // Migrate whenever the legacy file exists and no default note has claimed its
  // place yet — even if notes/ already holds other named notes.
  if (existsSync(legacy) && !existsSync(target)) {
    mkdirSync(dir, { recursive: true })
    try {
      renameSync(legacy, target)
    } catch {
      /* leave legacy in place if rename fails */
    }
  }
}
export function listNotes(sid: string): Array<{ name: string; path: string }> {
  migrateLegacyNote(sid)
  try {
    return readdirSync(notesDir(sid))
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.slice(0, -3))
      .sort()
      .map((name) => ({ name, path: join(notesDir(sid), `${name}.md`) }))
  } catch {
    return []
  }
}
export function readNote(sid: string, name: string = DEFAULT_NOTE): string {
  migrateLegacyNote(sid)
  try {
    return readFileSync(notePath(sid, name), "utf8")
  } catch {
    return ""
  }
}
export function writeNote(sid: string, name: string, text: string) {
  mkdirSync(notesDir(sid), { recursive: true })
  writeFileSync(notePath(sid, name), text, "utf8")
}
export function appendNote(sid: string, name: string, line: string): string {
  const cur = readNote(sid, name)
  const next = cur.length === 0 || cur.endsWith("\n") ? cur + line + "\n" : cur + "\n" + line + "\n"
  writeNote(sid, name, next)
  return next
}
/** Surgical middle-of-note edit (old→new). Only writes when the match is unambiguous. */
export function editNote(sid: string, name: string, oldText: string, newText: string, replaceAll = false) {
  const cur = readNote(sid, name)
  const r = editNoteText(cur, oldText, newText, replaceAll)
  if (r.ok) writeNote(sid, name, r.next)
  return r
}
export function deleteNote(sid: string, name: string): boolean {
  try {
    unlinkSync(notePath(sid, name))
    return true
  } catch {
    return false
  }
}
/** Rename a note file (content preserved). Refuses when the target name already
 *  exists or the source is missing, so a rename never clobbers another note. */
export function renameNote(sid: string, from: string, to: string): { ok: boolean; name: string; error?: string } {
  const src = safeNoteName(from)
  const dst = safeNoteName(to)
  if (dst === src) return { ok: true, name: src }
  if (!existsSync(notePath(sid, src))) return { ok: false, name: src, error: "source note not found" }
  if (existsSync(notePath(sid, dst))) return { ok: false, name: src, error: `a note named "${dst}" already exists` }
  const text = readNote(sid, src)
  writeNote(sid, dst, text)
  try {
    unlinkSync(notePath(sid, src))
  } catch {
    /* content already copied to dst; leave src if unlink fails */
  }
  return { ok: true, name: dst }
}

export function appendLog(entry: unknown) {
  mkdirSync(STORE_ROOT, { recursive: true })
  appendLine(join(STORE_ROOT, "logs.ndjson"), entry)
}
export function readLogs(cap: number): any[] {
  return readLines<any>(join(STORE_ROOT, "logs.ndjson")).slice(-cap)
}
export function appendInstance(rec: unknown) {
  mkdirSync(STORE_ROOT, { recursive: true })
  appendLine(join(STORE_ROOT, "instances.ndjson"), rec)
}
export function readInstances(cap: number): any[] {
  return readLines<any>(join(STORE_ROOT, "instances.ndjson")).slice(-cap)
}
export function capturedSessions(): string[] {
  try {
    return readdirSync(join(STORE_ROOT, "sessions"))
      .filter((d) => existsSync(join(STORE_ROOT, "sessions", d, "requests.ndjson")))
      .map((d) => d)
  } catch {
    return []
  }
}