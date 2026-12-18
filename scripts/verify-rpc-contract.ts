// Contract check: run the REAL getState handler (via plugin.setup with a minimal fake ctx)
// and validate its return against the declared RPC output schema. Catches the class of bug
// where schema `required` / item fields drift from what the handler actually returns
// (rpc.invalid_output: Missing key ...). Run with an isolated store:
//   CE_STORE_DIR=$(mktemp -d) bun run scripts/verify-rpc-contract.ts
import * as store from "../src/store.js"
import plugin from "../src/index.js"
import { ContextEditor } from "../src/rpc.js"

type Schema = any
function validate(schema: Schema, value: any, path: string, errs: string[]): void {
  if (schema == null) return
  const t = schema.type
  if (t === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) { errs.push(`${path}: expected object, got ${value === null ? "null" : typeof value}`); return }
    for (const k of schema.required ?? []) if (!(k in value)) errs.push(`${path}: missing required key "${k}"`)
    for (const [k, sub] of Object.entries(schema.properties ?? {})) if (k in value) validate(sub, value[k], `${path}.${k}`, errs)
    return
  }
  if (t === "array") {
    if (!Array.isArray(value)) { errs.push(`${path}: expected array`); return }
    value.forEach((v, i) => validate(schema.items, v, `${path}[${i}]`, errs))
    return
  }
  if (t === "string" && typeof value !== "string") errs.push(`${path}: expected string`)
  if (t === "number" && typeof value !== "number") errs.push(`${path}: expected number`)
  if (t === "boolean" && typeof value !== "boolean") errs.push(`${path}: expected boolean`)
}

let handlers: any
const ctx: any = {
  location: { directory: process.cwd() },
  app: { version: "contract-test" },
  session: { hook: async () => () => {} },
  storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
  tool: {},
  rpc: {
    register: async (_schema: any, h: any) => { handlers = h; return { events: { emit: async () => {} } } },
  },
}
await (plugin as any).setup(ctx)
if (!handlers?.getState) { console.error("FAIL: setup did not register getState"); process.exit(1) }

const schema = (ContextEditor as any).methods.getState.output
const fail = (label: string, errs: string[]) => { console.error(`FAIL ${label}:\n` + errs.join("\n")); process.exit(1) }

// Case A: empty session (no captures) — the exact path that produced invalid_output on desktop.
const emptySid = "ses_contract_empty"
const a = await handlers.getState({ sessionID: emptySid })
const ea: string[] = []
validate(schema, a, "state", ea)
if (ea.length) fail("empty session", ea)
if (a.captured !== false) fail("empty session", ["expected captured=false"])
console.log("PASS empty session: schema satisfied, captured=false")

// Case B: seeded captured session — exercises turns/tools/requests/notes item schemas + composition.
const sid = "ses_contract_full"
const systemHash = store.writeSystem(sid, [{ text: "you are a test" }])
const messageHashes = store.writeMessages(sid, [
  { id: "m1", role: "user", content: [{ type: "text", text: "hello" }] },
  { id: "m2", role: "assistant", content: [{ type: "text", text: "hi there" }] },
])
store.recordAssembled(sid, {
  requestID: "req1", at: Date.now(), kind: "context", model: "test-model", agent: "build",
  tools: [{ name: "read", description: "read a file" }],
  systemHash, messageHashes, bytes: 128, options: { temperature: 0.2 },
  comp: { system: 4, tools: 6, history: 8, toolResults: 0, total: 18 },
})
store.writeNote(sid, "default", "remember this")
const b = await handlers.getState({ sessionID: sid })
const eb: string[] = []
validate(schema, b, "state", eb)
if (eb.length) fail("seeded session", eb)
if (b.captured !== true || b.turns.length < 1 || b.requests.length < 1 || b.notes.length < 1)
  fail("seeded session", ["expected captured=true with turns/requests/notes populated"])
if (!b.composition || typeof b.composition !== "object") fail("seeded session", ["expected composition object when comp present"])
console.log("PASS seeded session: schema satisfied, captured=true, turns/requests/notes/composition populated")
console.log("RPC contract OK")
