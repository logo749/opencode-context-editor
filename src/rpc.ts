import { Rpc } from "@opencode/plugin/rpc"

const obj = { type: "object" } as const
const str = { type: "string" } as const

const sessionInput = {
  type: "object",
  properties: { sessionID: str },
  required: ["sessionID"],
  additionalProperties: false,
} as const

export const ContextEditor = Rpc.define({
  id: "context-editor",
  methods: {
    /** Everything the panel needs: policy, semantic turns/tools/system/options, wire capture list. */
    getState: {
      input: sessionInput,
      output: {
        type: "object",
        properties: {
          captured: { type: "boolean" },
          policy: obj,
          turns: { type: "array", items: obj },
          tools: { type: "array", items: obj },
          system: { type: "array", items: obj },
          options: obj,
          wire: { type: "array", items: obj },
          requests: { type: "array", items: obj },
          notes: { type: "array", items: obj },
        },
        required: ["captured", "policy", "turns", "tools", "system", "options", "wire", "requests", "notes"],
      },
    },
    /** Read/replace one named per-session note; enabled toggles the master auto-inject switch. */
    setNote: {
      input: {
        type: "object",
        properties: { sessionID: str, name: str, text: str, enabled: { type: "boolean" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { note: obj },
        required: ["note"],
      },
    },
    /** Remove one named note file. */
    deleteNote: {
      input: {
        type: "object",
        properties: { sessionID: str, name: str },
        required: ["sessionID", "name"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      },
    },
    /** Replace the session policy. Server validates, heals stale keys, protects the current turn. */
    setPolicy: {
      input: {
        type: "object",
        properties: {
          sessionID: str,
          excludedTurns: { type: "array", items: str },
          disabledTools: { type: "array", items: str },
          options: obj,
        },
        required: ["sessionID", "excludedTurns", "disabledTools", "options"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { policy: obj },
        required: ["policy"],
      },
    },
    /** One captured wire request in full: redacted headers, raw body, IR summary. Bounded read. */
    getWire: {
      input: {
        type: "object",
        properties: { sessionID: str, wireID: str, maxBytes: { type: "number" } },
        required: ["sessionID", "wireID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { snapshot: obj },
        required: ["snapshot"],
      },
      errors: {
        not_found: {
          type: "object",
          properties: { wireID: str },
          required: ["wireID"],
          additionalProperties: false,
        },
      },
    },
    /** One assembled request reconstructed from hashes: system, messages, tools, options. */
    getRecord: {
      input: {
        type: "object",
        properties: { sessionID: str, requestID: str },
        required: ["sessionID", "requestID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { record: obj },
        required: ["record"],
      },
      errors: {
        not_found: {
          type: "object",
          properties: { requestID: str },
          required: ["requestID"],
          additionalProperties: false,
        },
      },
    },
    /** Live diagnostic log + capture debug snapshot, for locating capture issues in the panel. */
    getLogs: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: { logs: { type: "array", items: obj }, debug: obj },
        required: ["logs", "debug"],
      },
    },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        properties: { sessionID: str },
        required: ["sessionID"],
        additionalProperties: false,
      },
    },
  },
})