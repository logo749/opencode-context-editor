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
    /** Everything the panel needs: policy, semantic turns/tools/system/options, wire capture list.
     *  The required/property sets below MUST mirror what the server getState handler actually
     *  returns (index.ts); diagnostics live in getLogs, not here. Verified by
     *  scripts/verify-rpc-contract.ts. */
    getState: {
      input: sessionInput,
      output: {
        type: "object",
        properties: {
          captured: { type: "boolean" },
          policy: {
            type: "object",
            properties: {
              excludedTurns: { type: "array", items: str },
              disabledTools: { type: "array", items: str },
              options: obj,
              updatedAt: { type: "number" },
            },
            required: ["excludedTurns", "disabledTools", "options", "updatedAt"],
          },
          system: { type: "array", items: { type: "object", properties: { text: str, tokens: { type: "number" } }, required: ["text", "tokens"] } },
          turns: {
            type: "array",
            items: {
              type: "object",
              properties: { key: str, preview: str, tokens: { type: "number" }, parts: { type: "number" }, dropped: { type: "boolean" }, current: { type: "boolean" } },
              required: ["key", "preview", "tokens", "parts", "dropped", "current"],
            },
          },
          tools: {
            type: "array",
            items: {
              type: "object",
              properties: { name: str, description: str, schema: obj },
              required: ["name", "description"],
            },
          },
          options: obj,
          requests: {
            type: "array",
            items: {
              type: "object",
              properties: {
                requestID: str, at: { type: "number" }, type: str, kind: str, model: str, agent: str,
                messages: { type: "number" }, tools: { type: "number" }, bytes: { type: "number" },
                body: { type: "boolean" }, truncated: { type: "boolean" }, format: str, assembledID: str,
              },
              required: ["requestID", "at", "type", "kind", "model", "agent", "messages", "tools", "bytes", "body", "truncated"],
            },
          },
          wire: { type: "array", items: obj },
          notes: { type: "array", items: { type: "object", properties: { name: str, text: str, enabled: { type: "boolean" }, bytes: { type: "number" }, path: str }, required: ["name", "text"] } },
          trend: { type: "array", items: obj },
          composition: obj,
          topConsumers: { type: "array", items: obj },
          headroom: obj,
        },
        required: ["captured", "policy", "system", "turns", "tools", "options", "wire", "requests", "notes", "trend", "topConsumers", "headroom"],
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
    /** Rename one named note file (content preserved). ok=false carries error. */
    renameNote: {
      input: {
        type: "object",
        properties: { sessionID: str, from: str, to: str },
        required: ["sessionID", "from", "to"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" }, name: str, error: str },
        required: ["ok", "name"],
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
    /** "What you see is what you send": re-serialize the EFFECTIVE semantic into the
     *  provider format and byte-compare against the captured outbound body. */
    compareWire: {
      input: {
        type: "object",
        properties: { sessionID: str, requestID: str },
        required: ["sessionID", "requestID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { compare: obj },
        required: ["compare"],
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