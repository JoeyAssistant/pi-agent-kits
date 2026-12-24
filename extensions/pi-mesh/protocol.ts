/**
 * pi-mesh protocol: wire types, validation, framing. Pure — no Node I/O.
 *
 * Wire format: JSON Lines over a Unix domain socket. Strict LF framing.
 * First line on every connection must be `auth`. Notifications never get a reply.
 */

/** Node name: lowercase, URL-safe, ≤ 64 chars (lives here so protocol.ts never imports config.ts). */
export const NAME_RE = /^[a-z][a-z0-9-]{0,63}$/;
/** Request / message ids: opaque, URL-safe, ≤ 64 chars. */
export const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const PROTOCOL_VERSION = 1;
export const CAPS = ["ask", "tell", "cancel", "status"] as const;
export const CUSTOM_TYPE = "mesh-inbound";

/** Tunable limits (defaults; overridable via settings `mesh.limits`). */
export interface Limits {
  maxLineBytes: number;
  firstLineMs: number;
  idleMs: number;
  maxConns: number;
  maxQueue: number;
  maxInflightPerPeer: number;
  ratePerMin: number;
  /** Sliding window of the per-sender rate limit. */
  rateWindowMs: number;
  hopLimit: number;
  dedupeMs: number;
  /** Hard caps on the dedupe / rate tables (a long-lived node must not grow them without bound). */
  maxSeen: number;
  maxRateKeys: number;
  maxTextBytes: number;
  connectMs: number;
  defaultAskWaitMs: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxLineBytes: 1024 * 1024,
  firstLineMs: 30_000,
  idleMs: 60_000,
  maxConns: 16,
  maxQueue: 20,
  maxInflightPerPeer: 4,
  ratePerMin: 10,
  rateWindowMs: 60_000,
  hopLimit: 2,
  dedupeMs: 20 * 60_000,
  maxSeen: 4096,
  maxRateKeys: 1024,
  maxTextBytes: 32 * 1024,
  connectMs: 300,
  defaultAskWaitMs: 120_000,
};

// ── Inbound (client → node) ─────────────────────────────────────────────────

/**
 * `name` is the sender's own node name. It lets the inbox bind every later `from` to this connection, so a socket
 * cannot rotate identities to dodge the rate / in-flight limits. Optional: a client that omits it stays anonymous
 * and is limited per connection instead.
 */
export interface AuthMsg { type: "auth"; token: string; name?: string }
export interface AskMsg {
  type: "ask"; id: string; message_id: string; from: string; text: string;
  hop?: number; context_id?: string; timeoutMs?: number;
}
export interface TellMsg {
  type: "tell"; id: string; message_id: string; from: string; text: string;
  hop?: number; context_id?: string;
}
export interface CancelMsg { type: "cancel"; id: string }
export interface StatusReqMsg { type: "status" }
export type InboundMsg = AuthMsg | AskMsg | TellMsg | CancelMsg | StatusReqMsg;

// ── Outbound (node → client) ────────────────────────────────────────────────

export interface HelloMsg { type: "hello"; name: string; protocolVersion: number; caps: string[] }
export type Disposition = "started" | "queued" | "canceled" | "handled";
export interface ReceiptMsg { type: "receipt"; id: string; disposition: Disposition; position?: number }
export type ReplyStatus = "completed" | "canceled" | "failed";
export interface ReplyMsg { type: "reply"; id: string; text: string; status: ReplyStatus; late?: boolean; ms?: number }
export interface ErrorMsg { type: "error"; code: string; id?: string; message?: string }
export interface StatusReplyMsg {
  type: "status"; name: string; idle: boolean; busy: boolean; queue: number;
  protocolVersion: number; caps: string[]; pid: number;
}
export type OutboundMsg = HelloMsg | ReceiptMsg | ReplyMsg | ErrorMsg | StatusReplyMsg;

// ── Validation ──────────────────────────────────────────────────────────────

export type ParseResult = { ok: true; msg: InboundMsg } | { ok: false; code: "protocol_error" | "text_too_long"; message: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string";

/** Validate one decoded JSON line. Unknown fields are tolerated (forward compatibility). */
export function parseInbound(raw: string, limits: Limits): ParseResult {
  let v: unknown;
  try { v = JSON.parse(raw); } catch (e) { return { ok: false, code: "protocol_error", message: `invalid JSON: ${(e as Error).message}` }; }
  if (!isObj(v)) return { ok: false, code: "protocol_error", message: "expected a JSON object" };
  switch (v.type) {
    case "auth":
      if (!str(v.token) || !v.token) return { ok: false, code: "protocol_error", message: "auth requires token" };
      if (v.name !== undefined && !NAME_RE.test(v.name as string)) return { ok: false, code: "protocol_error", message: `auth name must match ${NAME_RE.source}` };
      return { ok: true, msg: v.name === undefined ? { type: "auth", token: v.token } : { type: "auth", token: v.token, name: v.name as string } };
    case "ask":
    case "tell": {
      if (!ID_RE.test(v.id as string) || !ID_RE.test(v.message_id as string)) return { ok: false, code: "protocol_error", message: `${v.type} id/message_id must match ${ID_RE.source}` };
      if (!NAME_RE.test(v.from as string)) return { ok: false, code: "protocol_error", message: `${v.type} from must match ${NAME_RE.source}` };
      for (const k of ["id", "message_id", "from", "text"]) {
        if (!str(v[k]) || !(v[k] as string).length) return { ok: false, code: "protocol_error", message: `${v.type} requires ${k}` };
      }
      if (Buffer.byteLength(v.text as string, "utf8") > limits.maxTextBytes) return { ok: false, code: "text_too_long", message: `text exceeds ${limits.maxTextBytes} bytes` };
      if (v.hop !== undefined && !(Number.isInteger(v.hop) && (v.hop as number) >= 0)) return { ok: false, code: "protocol_error", message: "hop must be a non-negative integer" };
      if (v.context_id !== undefined && !str(v.context_id)) return { ok: false, code: "protocol_error", message: "context_id must be a string" };
      const base = { id: v.id as string, message_id: v.message_id as string, from: v.from as string, text: v.text as string, hop: v.hop as number | undefined, context_id: v.context_id as string | undefined };
      if (v.type === "ask") {
        if (v.timeoutMs !== undefined && !(Number.isInteger(v.timeoutMs) && (v.timeoutMs as number) > 0)) return { ok: false, code: "protocol_error", message: "timeoutMs must be a positive integer" };
        return { ok: true, msg: { type: "ask", ...base, timeoutMs: v.timeoutMs as number | undefined } };
      }
      return { ok: true, msg: { type: "tell", ...base } };
    }
    case "cancel":
      if (!str(v.id)) return { ok: false, code: "protocol_error", message: "cancel requires id" };
      return { ok: true, msg: { type: "cancel", id: v.id } };
    case "status":
      return { ok: true, msg: { type: "status" } };
    default:
      return { ok: false, code: "protocol_error", message: `unknown type ${JSON.stringify(v.type)}` };
  }
}

// ── Framing ─────────────────────────────────────────────────────────────────

export interface FrameResult { lines: string[]; overflow: boolean }

/**
 * Accumulates chunks and yields complete LF-terminated lines. CRLF is normalized.
 * `overflow` turns true once the unterminated buffer exceeds `maxLineBytes`.
 */
export class FrameParser {
  private buf = "";
  constructor(private readonly maxLineBytes: number) {}

  push(chunk: string): FrameResult {
    this.buf += chunk.replace(/\r\n/g, "\n");
    const lines: string[] = [];
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (line.length) lines.push(line);
    }
    return { lines, overflow: Buffer.byteLength(this.buf, "utf8") > this.maxLineBytes };
  }

  /** Bytes buffered without a terminator. */
  get pendingBytes(): number { return Buffer.byteLength(this.buf, "utf8"); }
  reset(): void { this.buf = ""; }
}

/** Encode an outbound or inbound message as one wire line. */
export function encode(msg: unknown): string { return JSON.stringify(msg) + "\n"; }

/** Loose decode of a node → client line; null if not a JSON object with a known type. */
export function decodeOutbound(line: string): OutboundMsg | null {
  try {
    const v = JSON.parse(line) as Record<string, unknown>;
    if (!v || typeof v !== "object" || typeof v.type !== "string") return null;
    return v as unknown as OutboundMsg;
  } catch { return null; }
}

// ── Identity ────────────────────────────────────────────────────────────────

export function randomId(prefix = ""): string {
  const rand = Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString("hex");
  return `${prefix}${Date.now().toString(36)}_${rand}`;
}
