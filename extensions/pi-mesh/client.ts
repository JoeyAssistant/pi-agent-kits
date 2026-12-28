/**
 * Client side: connect to a peer's inbox, authenticate, exchange messages.
 * One connection per request (Unix sockets are cheap); timed-out asks are parked in a
 * small background pool so a late reply can still be surfaced to the host.
 * Transient socket faults are retried exactly once; everything else fails fast with a code.
 */
import { createConnection, type Socket } from "node:net";
import { FrameParser, PROTOCOL_VERSION, decodeOutbound, encode, randomId, type ErrorMsg, type HelloMsg, type InboundMsg, type Limits, type OutboundMsg, type ReceiptMsg, type ReplyMsg, type StatusReplyMsg } from "./protocol.js";
import { MeshError, socketErrorCode, type ErrorCode } from "./errors.js";
import { type Registry, type NodeRecord } from "./registry.js";

type Log = (ev: string, data?: Record<string, unknown>) => void;
type Pred = (m: OutboundMsg) => boolean;
interface Waiter { pred: Pred; resolve: (m: OutboundMsg) => void; reject: (e: MeshError) => void; timer: NodeJS.Timeout }

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const asMeshError = (e: unknown, fallback: ErrorCode = "internal"): MeshError =>
  e instanceof MeshError ? e : new MeshError((e as NodeJS.ErrnoException)?.code ? socketErrorCode(e as NodeJS.ErrnoException) : fallback, String((e as Error)?.message ?? e));

export class PeerConnection {
  private readonly parser: FrameParser;
  private waiters: Waiter[] = [];
  private closed = false;
  private closeListeners: (() => void)[] = [];

  private constructor(readonly sock: Socket, readonly peer: string, private readonly limits: Limits, private readonly log: Log, private readonly onLate: (m: ReplyMsg) => void, private readonly onReplyDelivered?: (id: string) => void) {
    this.parser = new FrameParser(limits.maxLineBytes);
    sock.setNoDelay(true);
    sock.setEncoding("utf8"); sock.on("data", (d: string) => this.onData(d));
    sock.on("close", () => this.onClose());
    sock.on("error", () => this.onClose());
  }

  /** Connect, authenticate and handshake. Retries once on transient socket errors. `selfName` is sent with the auth line so the peer can pin every later `from` to this connection. */
  static async connect(sockPath: string, peer: string, token: string, limits: Limits, log: Log, onLate: (m: ReplyMsg) => void, selfName?: string, onReplyDelivered?: (id: string) => void): Promise<PeerConnection> {
    let last: MeshError | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      let conn: PeerConnection | null = null;
      try {
        const sock = await dial(sockPath, limits.connectMs);
        conn = new PeerConnection(sock, peer, limits, log, onLate, onReplyDelivered);
        conn.sock.write(encode(selfName ? { type: "auth", token, name: selfName } : { type: "auth", token }));
        const first = await conn.wait((m) => m.type === "hello" || m.type === "error", 3000, "handshake");
        if (first.type === "error") throw new MeshError((first as ErrorMsg).code as ErrorCode, (first as ErrorMsg).message);
        const h = first as HelloMsg;
        if (h.protocolVersion !== PROTOCOL_VERSION) throw new MeshError("version_unsupported", `${peer} speaks protocol v${h.protocolVersion}, we speak v${PROTOCOL_VERSION}`);
        log("connected", { peer, attempt });
        return conn;
      } catch (e) {
        conn?.destroy();
        last = asMeshError(e, "offline");
        if (!last.transient || attempt === 1) break;
        await sleep(200);
      }
    }
    throw last ?? new MeshError("internal", "connect failed");
  }

  get alive(): boolean { return !this.closed && !this.sock.destroyed; }

  /** Run `fn` once this connection closes (it may already have). */
  whenClosed(fn: () => void): void { if (this.closed) fn(); else this.closeListeners.push(fn); }

  send(msg: InboundMsg): void { if (this.alive) this.sock.write(encode(msg)); }

  /** Resolve with the next outbound message matching `pred`, or reject with MeshError("timeout"). */
  wait(pred: Pred, ms: number, what = "response"): Promise<OutboundMsg> {
    if (!this.alive) return Promise.reject(new MeshError("offline", `${this.peer} connection closed`));
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        pred, resolve, reject,
        timer: setTimeout(() => { this.waiters = this.waiters.filter((w) => w !== waiter); reject(new MeshError("timeout", `waiting for ${what} from ${this.peer}`)); }, ms),
      };
      this.waiters.push(waiter);
    });
  }

  close(): void { if (this.closed) return; this.closed = true; this.failAll(new MeshError("aborted")); try { this.sock.end(); } catch { /* ignore */ } }
  destroy(): void { if (this.closed) return; this.closed = true; this.failAll(new MeshError("aborted")); try { this.sock.destroy(); } catch { /* ignore */ } }

  private onData(d: string): void {
    try {
      const r = this.parser.push(d);
      for (const line of r.lines) { const m = decodeOutbound(line); if (m) this.route(m); }
      if (r.overflow) { this.failAll(new MeshError("line_too_long")); this.sock.destroy(); }
    } catch (e) {
      // Never throw out of a socket callback: fail the waiters, drop the connection, keep the process alive.
      this.log("data_handler_failed", { peer: this.peer, message: String(e) });
      this.failAll(new MeshError("internal", String(e)));
      this.destroy();
    }
  }

  private route(m: OutboundMsg): void {
    const i = this.waiters.findIndex((w) => w.pred(m));
    if (i >= 0) { const w = this.waiters.splice(i, 1)[0]; if (!w) return; clearTimeout(w.timer); w.resolve(m); return; }
    if (m.type !== "reply") return;
    try { this.onLate(m as ReplyMsg); }
    catch (e) { this.log("late_reply_failed", { peer: this.peer, id: (m as ReplyMsg).id, message: String(e) }); }
    finally { this.onReplyDelivered?.((m as ReplyMsg).id); }
  }

  private onClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new MeshError("offline", `${this.peer} closed the connection`));
    for (const fn of this.closeListeners) { try { fn(); } catch { /* a listener must not break teardown */ } }
    this.closeListeners = [];
  }
  private failAll(e: MeshError): void { for (const w of this.waiters.splice(0)) { clearTimeout(w.timer); w.reject(e); } }
}

function dial(path: string, ms: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = createConnection(path);
    const t = setTimeout(() => { s.destroy(); reject(Object.assign(new Error("connect timeout"), { code: "ETIMEDOUT" })); }, ms);
    s.once("connect", () => { clearTimeout(t); resolve(s); });
    s.once("error", (e) => { clearTimeout(t); reject(e); });
  });
}

// ── Directory & operations ──────────────────────────────────────────────────

export interface PeerInfo { name: string; online: boolean; sock: string; record: NodeRecord; status?: StatusReplyMsg; error?: string }

export interface DirectoryOptions {
  registry: Registry;
  /** Read the peer's token material (same user, 0600 file). Called per connection so rotation is honoured. */
  tokenFor: (peer: string) => string;
  limits: Limits;
  selfName: string;
  log: Log;
  /** Called when a reply arrives for an ask that already timed out. */
  onLateReply: (peer: string, m: ReplyMsg) => void;
  /**
   * Called when a parked (timed-out) ask can no longer receive its reply: the peer
   * went away, or the pool evicted it. The ask is lost until the caller re-sends it.
   */
  onParkedLost?: (peer: string, id: string, reason: "offline" | "evicted") => void;
}

/** Parked connections are kept until their reply arrives or the peer goes away; there is no time limit. Only this many are kept at once. */
const BG_POOL_MAX = 32;

export class PeerDirectory {
  private bg: { conn: PeerConnection; ids: Set<string> }[] = [];
  constructor(private readonly o: DirectoryOptions) {}

  get selfName(): string { return this.o.selfName; }
  get limits(): Limits { return this.o.limits; }
  isParked(conn: PeerConnection): boolean { return this.bg.some((b) => b.conn === conn); }

  async list(exclude?: string, withStatus = true): Promise<PeerInfo[]> {
    const peers = await this.o.registry.list(exclude);
    return Promise.all(peers.map(async (p): Promise<PeerInfo> => {
      const base: PeerInfo = { name: p.name, online: p.online, sock: p.record.sock, record: p.record, error: p.error };
      if (!p.online || !withStatus) return base;
      let conn: PeerConnection | null = null;
      try {
        conn = await this.connectRecord(p.record);
        conn.send({ type: "status" });
        const st = await conn.wait((m) => m.type === "status", 2000, "status");
        return { ...base, status: st as StatusReplyMsg };
      } catch (e) { return { ...base, online: false, error: asMeshError(e).message }; }
      finally { conn?.close(); }
    }));
  }

  record(name: string): NodeRecord {
    const r = this.o.registry.get(name);
    if (!r) throw new MeshError("unknown_peer", `no node named ${name}`);
    return r;
  }

  async connectRecord(r: NodeRecord): Promise<PeerConnection> {
    try {
      return await PeerConnection.connect(r.sock, r.name, this.o.tokenFor(r.name), this.o.limits, this.o.log, (m) => this.o.onLateReply(r.name, m), this.o.selfName, (id) => this.unparkById(id));
    }
    catch (e) { throw asMeshError(e, "offline"); }
  }

  async connect(name: string): Promise<PeerConnection> { return this.connectRecord(this.record(name)); }

  /**
   * Keep a timed-out ask's connection so its late reply can be surfaced. Kept until the
   * reply arrives or the peer goes away — never closed on a timer, since a long task may
   * answer hours later. When the pool is full the oldest parked ask is evicted and
   * reported through `onParkedLost`, so the caller can re-send instead of waiting forever.
   */
  park(conn: PeerConnection, id: string): void {
    if (this.bg.length >= BG_POOL_MAX) {
      const old = this.bg.shift();
      if (old) {
        old.conn.close();
        for (const oldId of old.ids) this.o.onParkedLost?.(old.conn.peer, oldId, "evicted");
      }
    }
    const entry = { conn, ids: new Set([id]) };
    this.bg.push(entry);
    conn.whenClosed(() => {
      if (!this.bg.includes(entry)) return;
      this.bg = this.bg.filter((b) => b !== entry);
      for (const lost of entry.ids) this.o.onParkedLost?.(conn.peer, lost, "offline");
    });
  }

  /** A parked ask's reply arrived: forget it, and close the connection when it carried nothing else. */
  unparkById(id: string): void {
    const entry = this.bg.find((b) => b.ids.has(id));
    if (!entry) return;
    entry.ids.delete(id);
    if (entry.ids.size === 0) { this.bg = this.bg.filter((b) => b !== entry); entry.conn.close(); }
  }

  closeAll(): void { for (const b of this.bg) b.conn.close(); this.bg = []; }
}

// ── Operations ──────────────────────────────────────────────────────────────

export interface AskOptions { waitMs?: number; signal?: AbortSignal; onUpdate?: (text: string, details: Record<string, unknown>) => void; contextId?: string; hop?: number }
export type AskStatus = "answered" | "queued" | "timeout" | "canceled" | "error";
export interface AskResult { status: AskStatus; peer: string; id: string; text?: string; position?: number; code?: ErrorCode; message?: string; ms: number }

export interface TellResult { status: "handled" | "queued" | "error"; peer: string; id: string; code?: ErrorCode; message?: string }
export interface CancelResult { status: "canceled" | "not_found" | "error"; peer: string; id: string; code?: ErrorCode; message?: string }

const errAsk = (peer: string, id: string, e: unknown, t0: number): AskResult => {
  const me = asMeshError(e);
  return { status: "error", peer, id, code: me.code, message: me.message, ms: Date.now() - t0 };
};

export async function askPeer(dir: PeerDirectory, peer: string, text: string, opts: AskOptions = {}): Promise<AskResult> {
  const t0 = Date.now();
  const id = randomId("a_");
  let conn: PeerConnection;
  try { conn = await dir.connect(peer); } catch (e) { return errAsk(peer, id, e, t0); }

  try {
    conn.send({ type: "ask", id, message_id: id, from: dir.selfName, text, hop: opts.hop ?? 0, context_id: opts.contextId });
    const first = await conn.wait((m) => "id" in m && m.id === id && (m.type === "receipt" || m.type === "error"), 5000, "receipt");
    if (first.type === "error") { const e = first as ErrorMsg; return { status: "error", peer, id, code: e.code as ErrorCode, message: e.message, ms: Date.now() - t0 }; }
    const rc = first as ReceiptMsg;
    if (rc.disposition === "canceled") return { status: "canceled", peer, id, ms: Date.now() - t0 };
    const position = rc.position;
    const waitMs = opts.waitMs ?? dir.limits.defaultAskWaitMs;
    const started = Date.now();
    const beat = setInterval(() => opts.onUpdate?.(`⏳ 等待 ${peer} · ${((Date.now() - started) / 1000).toFixed(0)}s${position ? ` · 队列第 ${position} 位` : ""}`, { elapsedMs: Date.now() - started, position }), 5000);

    const abort = new Promise<"aborted">((resolve) => {
      if (!opts.signal) return;
      if (opts.signal.aborted) return resolve("aborted");
      opts.signal.addEventListener("abort", () => resolve("aborted"), { once: true });
    });

    try {
      const outcome = await Promise.race([conn.wait((m) => m.type === "reply" && m.id === id, waitMs, "reply"), abort]);
      if (outcome === "aborted") {
        conn.send({ type: "cancel", id });
        await conn.wait((m) => "id" in m && m.id === id && (m.type === "reply" || (m.type === "receipt" && (m as ReceiptMsg).disposition === "canceled") || m.type === "error"), 3000, "cancel").catch(() => null);
        return { status: "canceled", peer, id, ms: Date.now() - t0 };
      }
      const reply = outcome as ReplyMsg;
      if (reply.status === "canceled") return { status: "canceled", peer, id, position, ms: Date.now() - t0 };
      if (reply.status === "failed") return { status: "error", peer, id, position, code: "internal" as ErrorCode, message: `${peer} could not produce a reply`, ms: Date.now() - t0 };
      return { status: "answered", peer, id, text: reply.text, position, ms: Date.now() - t0 };
    } catch (e) {
      const me = asMeshError(e);
      if (me.code === "timeout") { dir.park(conn, id); return { status: "timeout", peer, id, position, ms: Date.now() - t0 }; }
      throw me;
    } finally { clearInterval(beat); }
  } catch (e) { return errAsk(peer, id, e, t0); }
  finally { if (conn.alive && !dir.isParked(conn)) conn.close(); }
}

export async function tellPeer(dir: PeerDirectory, peer: string, text: string, opts: { contextId?: string; hop?: number } = {}): Promise<TellResult> {
  const id = randomId("t_");
  let conn: PeerConnection;
  try { conn = await dir.connect(peer); } catch (e) { const me = asMeshError(e); return { status: "error", peer, id, code: me.code, message: me.message }; }
  try {
    conn.send({ type: "tell", id, message_id: id, from: dir.selfName, text, hop: opts.hop ?? 0, context_id: opts.contextId });
    const first = await conn.wait((m) => "id" in m && m.id === id && (m.type === "receipt" || m.type === "error"), 5000, "receipt");
    if (first.type === "error") { const e = first as ErrorMsg; return { status: "error", peer, id, code: e.code as ErrorCode, message: e.message }; }
    return { status: (first as ReceiptMsg).disposition === "handled" ? "handled" : "queued", peer, id };
  } catch (e) { const me = asMeshError(e); return { status: "error", peer, id, code: me.code, message: me.message }; }
  finally { conn.close(); }
}

export async function cancelPeer(dir: PeerDirectory, peer: string, id: string): Promise<CancelResult> {
  let conn: PeerConnection;
  try { conn = await dir.connect(peer); } catch (e) { const me = asMeshError(e); return { status: "error", peer, id, code: me.code, message: me.message }; }
  try {
    conn.send({ type: "cancel", id });
    const first = await conn.wait((m) => "id" in m && m.id === id && (m.type === "receipt" || m.type === "error"), 3000, "cancel");
    if (first.type === "error") { const e = first as ErrorMsg; return { status: e.code === "not_found" ? "not_found" : "error", peer, id, code: e.code as ErrorCode, message: e.message }; }
    return { status: "canceled", peer, id };
  } catch (e) { const me = asMeshError(e); return { status: "error", peer, id, code: me.code, message: me.message }; }
  finally { conn.close(); }
}
