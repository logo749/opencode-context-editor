// Contract check: run the REAL getState handler (via plugin.setup with a minimal fake ctx)
// and validate its return against the declared RPC output schema. Catches the class of bug
// where schema `required` / item fields drift from what the handler actually returns
// (rpc.invalid_output: Missing key ...). Run with an isolated store:
//   CE_STORE_DIR=$(mktemp -d) bun run scripts/verify-rpc-contract.ts
import * as store from "../src/store.js"
import plugin from "../src/index.js"
import { ContextEditor } from "../src/rpc.js"
import { semanticToWire } from "../src/predict.js"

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

// Case C: composition must reflect the CURRENT policy (post-policy), not the
// pre-policy comp stored at capture time; tool schema + http assembledID pass through.
const sid2 = "ses_contract_effective"
const sh2 = store.writeSystem(sid2, [{ text: "sys" }])
const mh2 = store.writeMessages(sid2, [
  { id: "u1", role: "user", content: [{ type: "text", text: "first question ".repeat(20) }] },
  { id: "a1", role: "assistant", content: [{ type: "text", text: "first answer ".repeat(20) }] },
  { id: "u2", role: "user", content: [{ type: "text", text: "second" }] },
  { id: "t1", role: "tool", content: [{ type: "tool-result", name: "read", result: "x".repeat(400) }] },
])
store.recordAssembled(sid2, {
  requestID: "ra", at: Date.now(), kind: "context", model: "test-model", agent: "build",
  tools: [{ name: "read", description: "read a file", schema: { type: "object" } }, { name: "edit", description: "edit" }],
  systemHash: sh2, messageHashes: mh2, bytes: 900, options: {},
})
store.recordHttp(sid2, {
  requestID: "wh", assembledID: "ra", at: Date.now(), kind: "primary", url: "https://x/v1/messages",
  model: "test-model", format: "anthropic", lossless: true, bodyEncoding: "", contentType: "application/json",
  wireBytes: 900, bodyHash: "h", headers: {}, truncated: false, summary: { systemBlocks: 1, messages: 4, tools: 2, tokens: 200 },
})
const before = await handlers.getState({ sessionID: sid2 })
await handlers.setPolicy({ sessionID: sid2, excludedTurns: ["u1"], disabledTools: ["read"], options: {} })
const after = await handlers.getState({ sessionID: sid2 })
const ec: string[] = []
validate(schema, after, "state", ec)
if (ec.length) fail("effective policy", ec)
if (!(after.composition.total < before.composition.total))
  fail("effective policy", [`expected post-policy total < pre-policy ${before.composition.total}, got ${after.composition.total}`])
if (!after.tools.some((t: any) => t.schema && typeof t.schema === "object"))
  fail("effective policy", ["expected tool schema passthrough"])
const httpMeta = after.requests.find((r: any) => r.type === "http")
if (!httpMeta || httpMeta.assembledID !== "ra") fail("effective policy", ["expected http meta assembledID=ra"])
console.log(`PASS effective policy: composition ${before.composition.total} -> ${after.composition.total}, schema + assembledID passthrough`)

// Case D: compareWire — predicted(effective semantic) vs captured body byte-compare,
// and the comparison must track the CURRENT policy (effective view), not the snapshot.
const sid3 = "ses_contract_compare"
const sh3 = store.writeSystem(sid3, [{ text: "sys" }])
const mh3 = store.writeMessages(sid3, [
  { id: "u1", role: "user", content: [{ type: "text", text: "question one" }] },
  { id: "a1", role: "assistant", content: [{ type: "text", text: "answer one" }] },
  { id: "u2", role: "user", content: [{ type: "text", text: "question two" }] },
])
const tools3 = [{ name: "read", description: "read", schema: { type: "object" } }]
store.recordAssembled(sid3, {
  requestID: "rc", at: Date.now(), kind: "context", model: "claude-x", agent: "build",
  tools: tools3, systemHash: sh3, messageHashes: mh3, bytes: 100, options: {},
})
const sem3 = { system: store.readSystem(sid3, sh3), messages: store.readMessages(sid3, mh3), tools: tools3, options: {}, model: "claude-x" }
const body3 = semanticToWire("anthropic", sem3 as any)
const bh3 = store.writeBody(sid3, Buffer.from(JSON.stringify(body3)), "")
store.recordHttp(sid3, {
  requestID: "wc", assembledID: "rc", at: Date.now(), kind: "primary", url: "https://x/v1/messages",
  model: "claude-x", format: "anthropic", lossless: true, bodyEncoding: "", contentType: "application/json",
  wireBytes: JSON.stringify(body3).length, bodyHash: bh3.hash, headers: {}, truncated: false,
  summary: { systemBlocks: 1, messages: 3, tools: 1, tokens: 10 },
})
const cmpSchema = (ContextEditor as any).methods.compareWire.output
const cmpBefore = (await handlers.compareWire({ sessionID: sid3, requestID: "rc" })).compare
const ed0: string[] = []
validate(cmpSchema, { compare: cmpBefore }, "compare", ed0)
if (ed0.length) fail("compare schema", ed0)
if (!cmpBefore.match) fail("compare match", ["expected match=true when captured body equals predicted effective semantic"])
await handlers.setPolicy({ sessionID: sid3, excludedTurns: ["u1"], disabledTools: [], options: {} })
const cmpAfter = (await handlers.compareWire({ sessionID: sid3, requestID: "rc" })).compare
if (cmpAfter.match) fail("compare effective", ["expected match=false after excluding a turn (effective view differs from captured body)"])
if (!(cmpAfter.counts.content > 0)) fail("compare effective", ["expected content diffs after policy change"])
console.log(`PASS compare: match=${cmpBefore.match} -> after-policy match=${cmpAfter.match} content=${cmpAfter.counts.content}`)
console.log("RPC contract OK")
