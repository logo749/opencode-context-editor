/**
 * Semantic editing policy. The policy is durable state; every model dispatch
 * re-assembles a fresh context from storage, so edits are declarative rules
 * replayed idempotently on each request — never accumulated mutations.
 *
 * All functions here are pure and SDK-free so they can be unit-tested directly.
 */

export interface Policy {
  /** Turn keys to exclude from the sent view. */
  readonly excludedTurns: readonly string[]
  /** Tool names to remove from the request. */
  readonly disabledTools: readonly string[]
  /** Generation option overrides (temperature, maxTokens, ... and provider options). */
  readonly options: Readonly<Record<string, unknown>>
  /** Whether the per-session note is auto-injected as the last system block. */
  readonly noteEnabled: boolean
  readonly updatedAt: number
}

export const emptyPolicy = (): Policy => ({
  excludedTurns: [],
  disabledTools: [],
  options: {},
  noteEnabled: true,
  updatedAt: 0,
})

/** Marker wrapping the injected note so the model (and the user) can identify it. */
export const NOTE_OPEN = "<session-note>"
export const NOTE_CLOSE = "</session-note>"

/**
 * Append the session note as the LAST system block (appending at the tail keeps
 * the preceding prefix byte-identical, so prefix caching is not invalidated).
 * Pure: returns a new array; empty/whitespace note or disabled => unchanged.
 */
export function withNote<T extends { type: string; text: string }>(system: readonly T[], note: string, enabled: boolean): T[] {
  if (!enabled || !note.trim()) return [...system]
  const part = { type: "text", text: `${NOTE_OPEN}\n${note.trim()}\n${NOTE_CLOSE}` } as unknown as T
  return [...system, part]
}

/**
 * Append several named notes as trailing system blocks, in the given order
 * (callers pass a stable sorted order). Each non-empty note becomes one block
 * tagged with its name; empty notes and a disabled master switch add nothing.
 */
export function withNotes<T extends { type: string; text: string }>(
  system: readonly T[],
  entries: ReadonlyArray<{ name: string; text: string }>,
  enabled: boolean,
): T[] {
  if (!enabled) return [...system]
  const blocks = entries
    .filter((e) => e.text.trim())
    .map((e) => ({ type: "text", text: `<session-note name="${e.name}">\n${e.text.trim()}\n${NOTE_CLOSE}` }) as unknown as T)
  return [...system, ...blocks]
}

/** Minimal shape of a semantic message as the context hook sees it. */
export interface SemanticMessage {
  readonly id?: string
  readonly role: string
  readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string; readonly [k: string]: unknown }>
  readonly [k: string]: unknown
}

export interface SemanticContext {
  system: Array<{ readonly type: string; readonly text: string; readonly [k: string]: unknown }>
  messages: SemanticMessage[]
  tools: Record<string, { description: string; input: unknown }>
  options: Record<string, unknown>
}

/** Stable FNV-1a hash, hex encoded. Dependency-free and deterministic. */
export function fnv1a(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, "0")
}

export const messageText = (m: SemanticMessage): string =>
  m.content.filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n")

/**
 * Turn identity: the stored message id when present, else a content hash.
 * Content-hash keys survive id changes; stale keys simply stop matching
 * (self-healing after compaction).
 */
export const turnKey = (m: SemanticMessage): string =>
  m.id ?? `h:${fnv1a(messageText(m))}:${messageText(m).length}`

export interface TurnInfo {
  readonly key: string
  readonly preview: string
  readonly tokens: number
  readonly parts: number
  readonly dropped: boolean
  /** The current turn — never excludable. */
  readonly current: boolean
}

export function listTurns(messages: readonly SemanticMessage[], policy: Policy): TurnInfo[] {
  const users = messages.filter((m) => m.role === "user")
  const lastKey = users.length ? turnKey(users[users.length - 1]) : undefined
  const excluded = new Set(policy.excludedTurns)
  return users.map((m) => {
    const key = turnKey(m)
    const text = messageText(m)
    return {
      key,
      preview: text.slice(0, 160) || "(non-text turn)",
      tokens: Math.ceil(text.length / 4),
      parts: m.content.length,
      dropped: excluded.has(key) && key !== lastKey,
      current: key === lastKey,
    }
  })
}

export interface ApplyResult {
  readonly messages: SemanticMessage[]
  readonly droppedMessages: number
  readonly removedTools: string[]
  readonly appliedOptions: string[]
}

/**
 * Apply the policy to a freshly assembled context.
 * A "turn" is one user message plus everything up to the next user message,
 * so tool-call/result pairs are never split. Guards: the current (last) user
 * turn is never dropped, and at least one user message must remain.
 */
export function applyPolicy(ctx: SemanticContext, policy: Policy): ApplyResult {
  const excluded = new Set(policy.excludedTurns)
  const users = ctx.messages.filter((m) => m.role === "user")
  const lastKey = users.length ? turnKey(users[users.length - 1]) : undefined

  const kept: SemanticMessage[] = []
  let skipping = false
  for (const m of ctx.messages) {
    if (m.role === "user") {
      const key = turnKey(m)
      skipping = excluded.has(key) && key !== lastKey
    }
    if (!skipping) kept.push(m)
  }

  // Fuse: never send a request without a user message.
  const messages = kept.some((m) => m.role === "user") ? kept : ctx.messages

  const removedTools: string[] = []
  for (const name of policy.disabledTools) {
    if (name in ctx.tools) {
      delete ctx.tools[name]
      removedTools.push(name)
    }
  }

  const appliedOptions: string[] = []
  for (const [k, v] of Object.entries(policy.options)) {
    if (v === undefined) continue
    ctx.options[k] = v
    appliedOptions.push(k)
  }

  return {
    messages,
    droppedMessages: ctx.messages.length - messages.length,
    removedTools,
    appliedOptions,
  }
}

/** Drop policy entries that no longer match anything in the live context. */
export function healPolicy(ctx: SemanticContext, policy: Policy): Policy {
  const alive = new Set(listTurns(ctx.messages, emptyPolicy()).map((t) => t.key))
  const toolNames = new Set(Object.keys(ctx.tools))
  const excludedTurns = policy.excludedTurns.filter((k) => alive.has(k))
  const disabledTools = policy.disabledTools.filter((t) => toolNames.has(t))
  if (excludedTurns.length === policy.excludedTurns.length && disabledTools.length === policy.disabledTools.length) {
    return policy
  }
  return { ...policy, excludedTurns, disabledTools, updatedAt: Date.now() }
}