import { Rpc } from "@opencode/plugin/rpc"

const obj = { type: "object" } as const
const str = { type: "string" } as const
const num = { type: "number" } as const
const bool = { type: "boolean" } as const
const arr = (items: any) => ({ type: "array", items }) as const

export const ContextEditor = Rpc.define({
  id: "context-editor",
  methods: {
    getState: {
      input: { type: "object", properties: { sessionID: str }, required: ["sessionID"], additionalProperties: false },
      output: {
        type: "object",
        properties: {
          captured: bool,
          policy: {
            type: "object",
            properties: { excludedTurns: arr(str), disabledTools: arr(str), options: obj, updatedAt: num },
            required: ["excludedTurns", "disabledTools", "options", "updatedAt"],
          },
          system: arr({ type: "object", properties: { text: str, tokens: num }, required: ["text", "tokens"] }),
          turns: arr({ type: "object", properties: { key: str, preview: str, tokens: num, parts: num, dropped: bool, current: bool }, required: ["key", "preview", "tokens", "parts", "dropped", "current"] }),
          tools: arr({ type: "object", properties: { name: str, description: str, schema: obj }, required: ["name", "description"] }),
          options: obj,
          requests: arr({ type: "object", properties: { requestID: str, at: num, type: str, kind: str, model: str, agent: str, messages: num, tools: num, bytes: num, body: bool, truncated: bool, format: str, assembledID: str }, required: ["requestID", "at", "type", "kind", "model", "agent", "messages", "tools", "bytes", "body", "truncated"] }),
          wire: arr(obj),
          notes: arr({ type: "object", properties: { name: str, text: str, enabled: bool, bytes: num, path: str }, required: ["name", "text"] }),
          trend: arr(obj),
          composition: obj,
          topConsumers: arr(obj),
          headroom: obj,
        },
        required: ["captured", "policy", "system", "turns", "tools", "options", "wire", "requests", "notes", "trend", "topConsumers", "headroom"],
      },
    },
    setNote: {
      input: { type: "object", properties: { sessionID: str, name: str, text: str, enabled: bool }, required: ["sessionID"], additionalProperties: false },
      output: { type: "object", properties: { note: obj }, required: ["note"] },
    },
    deleteNote: {
      input: { type: "object", properties: { sessionID: str, name: str }, required: ["sessionID", "name"], additionalProperties: false },
      output: { type: "object", properties: { ok: bool }, required: ["ok"] },
    },
    renameNote: {
      input: { type: "object", properties: { sessionID: str, from: str, to: str }, required: ["sessionID", "from", "to"], additionalProperties: false },
      output: { type: "object", properties: { ok: bool, name: str, error: str }, required: ["ok", "name"] },
    },
    setPolicy: {
      input: { type: "object", properties: { sessionID: str, excludedTurns: arr(str), disabledTools: arr(str), options: obj }, required: ["sessionID", "excludedTurns", "disabledTools", "options"], additionalProperties: false },
      output: { type: "object", properties: { policy: obj }, required: ["policy"] },
    },
    getWire: {
      input: { type: "object", properties: { sessionID: str, wireID: str, maxBytes: num }, required: ["sessionID", "wireID"], additionalProperties: false },
      output: { type: "object", properties: { snapshot: obj }, required: ["snapshot"] },
      errors: { not_found: { type: "object", properties: { wireID: str }, required: ["wireID"], additionalProperties: false } },
    },
    getRecord: {
      input: { type: "object", properties: { sessionID: str, requestID: str }, required: ["sessionID", "requestID"], additionalProperties: false },
      output: { type: "object", properties: { record: obj }, required: ["record"] },
      errors: { not_found: { type: "object", properties: { requestID: str }, required: ["requestID"], additionalProperties: false } },
    },
    // Diagnostics are fetched on demand (Logs tab), not part of the 2s poll.
    getLogs: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "object", properties: { logs: arr(obj), debug: obj }, required: ["logs", "debug"] },
    },
  },
  events: {
    changed: { schema: { type: "object", properties: { sessionID: str }, required: ["sessionID"], additionalProperties: false } },
  },
})