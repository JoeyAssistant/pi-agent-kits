/**
 * Inbox: the node's Unix-socket server and request state machine.
 *
 * Guarantees:
 * - Exactly one peer-originated run at a time. Asks and tells share one bounded FIFO queue;
 *   every peer run is started by the inbox while the host is idle, so a settled peer run
 *   always maps to the request the inbox expects (no reply misattribution).
 * - Every accepted message gets a receipt; every failure gets an error with a stable code.
 * - A cancel aborts the running ask or removes a queued one; either way the requester gets a terminal reply/receipt.
 * - Malformed input never kills the process: auth, framing, size and rate limits are enforced per connection,
 *   and nothing may throw out of the socket data callback (a throwing controller is contained and logged).
 *
 * The host (pi glue) provides an `InboxController` and reports run completion via `hostSettled`.
 * This class has no dependency on pi, so it is fully testable with a fake controller.
 */
import { createServer, type Server, type Socket } from "node:net";
import { chmodSync, existsSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { ensureDir } from "./config.js";
import { FrameParser, CAPS, encode, parseInbound, type Limits, type AskMsg, type TellMsg, type OutboundMsg, type ReplyStatus } from "./protocol.js";

export interface InboxRequest {
  id: string; message_id: string; from: string; text: string; hop: number; context_id?: string; timeoutMs?: number; receivedAt: number;
  /** Rate / in-flight bucket of this request: the connection's proven identity, never the self-reported `from`. */
  ident: string;
}
export interface TellRequest { id: string; message_id: string; from: string; text: string; hop: number; context_id?: string; ident: string }

export interface InboxController {
  isIdle(): boolean;
  /** Start a run for a peer ask. Only called when idle and nothing is current. Must take effect synchronously. */
  startAsk(req: InboxRequest): void;
  /** Deliver a tell as its own run. Only called when idle and nothing is current. */
  startTell(req: TellRequest): void;
  /** Abort the current run. Returns true if a run was aborted. */
  abortCurrent(): boolean;
  info(): { model?: string; cwd: string; session?: string | null };
}

export interface SettleOutcome { peerRun: boolean; text: string; aborted: boolean }

export interface InboxOptions {
  sock: string;
  name: string;
  limits: Limits;
  controller: InboxController;
  log: (ev: string, data?: Record<string, unknown>) => void;
  /** Optional check of a name claimed at auth (e.g. it must not be this node's own name or a dead record's). */
  /** May probe: resolves to whether a connection may claim `name`. */
  verifyPeer?: (name: string) => boolean | Promise<boolean>;
}

interface Conn {
  sock: Socket;
  id: number;
  parser: FrameParser;
  authed: boolean;
  /** The auth line is in and the name is being checked; later lines wait. */
  authPending?: boolean;
  /** Name proven at auth time; undefined for a legacy client that sent none. Never set from a message's `from`. */
  peer?: string;
  /** Ask ids this connection is waiting on (running or queued). Keeps the socket alive past idle. */
  readonly pending: Set<string>;
  firstLineTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
}

type AskEntry = { kind: "ask"; req: InboxRequest & { sock: Socket } };
type TellEntry = { kind: "tell"; req: TellRequest & { sock: Socket } };
type Entry = AskEntry | TellEntry;
type Current = InboxRequest & { sock: Socket; startedAt: number };

export class Inbox {
  private server: Server | null = null;
  private readonly conns = new Map<Socket, Conn>();
  private current: Current | null = null;
  private queue: Entry[] = [];
  private readonly inflight = new Map<string, number>();
  private readonly seen = new Map<string, number>();
  private readonly rate = new Map<string, number[]>();
  private nextConnId = 1;
  private closed = false;
  /** Set when the host is switching/shutting down: stop admitting, fail the backlog so requesters never hang. */
  private stopping = false;

  constructor(private readonly o: InboxOptions) {}

  get busy(): boolean { return this.current !== null; }
  get hasCurrent(): boolean { return this.current !== null; }
  get queueLength(): number { return this.queue.length; }
  get listening(): boolean { return this.server?.listening === true; }
  stats(): { busy: boolean; queue: number; conns: number; inflight: Record<string, number>; seen: number; rateKeys: number } {
    return { busy: this.busy, queue: this.queue.length, conns: this.conns.size, inflight: Object.fromEntries(this.inflight), seen: this.seen.size, rateKeys: this.rate.size };
  }

  async listen(): Promise<void> {
    // macOS limits sun_path to 104 bytes; keep homes shallow and names short.
    if (Buffer.byteLength(this.o.sock, "utf8") > 100) throw new Error(`socket path too long (${this.o.sock.length} bytes, max 100): ${this.o.sock}`);
    ensureDir(dirname(this.o.sock));
    if (existsSync(this.o.sock)) rmSync(this.o.sock, { force: true });
    this.server = createServer((sock) => this.onConn(sock));
    this.server.on("error", (e) => this.o.log("server_error", { message: String(e) }));
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.o.sock, () => {
        try { chmodSync(this.o.sock, 0o600); } catch { /* best effort */ }
        this.o.log("listening", { sock: this.o.sock });
        resolve();
      });
    });
  }

  /** Close the inbox: fail every pending request with `session_replaced`, end connections, remove the socket. Idempotent. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const pending: Array<{ id: string; sock: Socket }> = [...(this.current ? [this.current] : []), ...this.queue.map((e) => e.req)];
    for (const p of pending) this.send(p.sock, { type: "error", id: p.id, code: "session_replaced", message: "node is shutting down or switching session" });
    for (const [sock, c] of this.conns) { clearTimeout(c.firstLineTimer); clearTimeout(c.idleTimer); sock.destroy(); }
    this.conns.clear();
    this.queue = [];
    this.current = null;
    this.inflight.clear();
    const srv = this.server;
    this.server = null;
    if (srv) await new Promise<void>((res) => srv.close(() => res()));
    try { rmSync(this.o.sock, { force: true }); } catch { /* ignore */ }
    this.o.log("inbox_closed");
  }

  /**
   * The host reports that a run settled.
   * - peer run with a current ask → reply to the requester, then admit the next queued entry
   * - non-peer run while an ask is still pending inside the host → wait for that ask's run
   * - no current ask (e.g. a tell run or a human run finished) → admit the next queued entry
   */
  hostSettled(outcome: SettleOutcome): void {
    if (!this.current) { this.drain(); return; }
    if (this.stopping) { this.abandonCurrent(outcome); return; }
    if (!outcome.peerRun) { this.o.log("settled_ignored", { reason: "non-peer run settled while ask pending", id: this.current.id }); return; }
    const cur = this.current;
    this.current = null;
    this.decr(cur.ident);
    this.forgetPending(cur.sock, cur.id);
    const status: ReplyStatus = outcome.aborted ? "canceled" : (outcome.text.trim() ? "completed" : "failed");
    this.o.log("settled_reply", { id: cur.id, from: cur.from, status, ms: Date.now() - cur.startedAt, bytes: outcome.text.length });
    this.send(cur.sock, { type: "reply", id: cur.id, text: outcome.text, status, ms: Date.now() - cur.startedAt });
    this.drain();
  }

  // ── internals ────────────────────────────────────────────────────────────

  private send(sock: Socket, msg: OutboundMsg): void {
    if (!sock || sock.destroyed) return;
    try { sock.write(encode(msg)); } catch { /* ignore */ }
  }

  private fail(sock: Socket, code: string, id?: string, message?: string): void {
    this.send(sock, { type: "error", code, id, message });
  }

  private idle(): boolean { return !this.current && this.o.controller.isIdle(); }

  private inc(ident: string): void { this.inflight.set(ident, (this.inflight.get(ident) ?? 0) + 1); }
  private decr(ident: string): void { const n = (this.inflight.get(ident) ?? 1) - 1; if (n <= 0) this.inflight.delete(ident); else this.inflight.set(ident, n); }
  private forgetPending(sock: Socket, id: string): void { this.conns.get(sock)?.pending.delete(id); }

  /** Rate / in-flight identity of a connection: the name proven at auth, else the connection itself. */
  private ident(conn: Conn): string { return conn.peer ?? `anon#${conn.id}`; }

  /** Drop expired dedupe / rate entries. Runs on every admission: O(n), and n is bounded by the caps below. */
  private sweep(now: number): void {
    const { dedupeMs, rateWindowMs } = this.o.limits;
    for (const [k, t] of this.seen) if (now - t >= dedupeMs) this.seen.delete(k);
    for (const [k, w] of this.rate) if (!w.some((t) => now - t < rateWindowMs)) this.rate.delete(k);
  }

  /** Hard caps: evict the oldest entries (a Map iterates in insertion order) so a long-lived node never grows these maps without bound. */
  private cap(): void {
    this.trim(this.seen, this.o.limits.maxSeen);
    this.trim(this.rate, this.o.limits.maxRateKeys);
  }

  private trim<T>(m: Map<string, T>, max: number): void {
    while (m.size > max) { const k = m.keys().next().value; if (k === undefined) break; m.delete(k); }
  }

  /** Host is about to switch session or exit: settle the in-flight ask, fail the rest, never start another run. */
  stop(): void {
    if (this.stopping || this.closed) return;
    this.stopping = true;
    if (!this.current) this.failQueued();
  }

  private abandonCurrent(outcome: SettleOutcome): void {
    const cur = this.current;
    this.current = null;
    if (cur) {
      this.decr(cur.ident); this.forgetPending(cur.sock, cur.id);
      const status: ReplyStatus = outcome.aborted ? "canceled" : (outcome.peerRun && outcome.text.trim() ? "completed" : "failed");
      this.send(cur.sock, { type: "reply", id: cur.id, text: outcome.text, status, ms: Date.now() - cur.startedAt });
    }
    this.failQueued();
  }

  private failQueued(): void {
    let n = 0;
    while (this.queue.length) {
      const e = this.queue.shift()!;
      if (e.kind === "ask") this.decr(e.req.ident);
      if (!e.req.sock.destroyed) { this.fail(e.req.sock, "aborted", e.req.id); n++; }
    }
    if (n) this.o.log("queue_failed", { reason: "stopping", n });
  }

  /** Admit queued entries while idle, FIFO. Ask requesters that vanished are skipped; a tell runs regardless — the requester closes its socket as soon as it has the "queued" receipt. */
  private drain(): void {
    if (this.stopping) return;
    while (this.queue.length && !this.current && this.o.controller.isIdle()) {
      const entry = this.queue.shift()!;
      if (entry.kind === "ask" && entry.req.sock.destroyed) { this.decr(entry.req.ident); continue; }
      if (entry.kind === "ask") {
        this.send(entry.req.sock, { type: "receipt", id: entry.req.id, disposition: "started" });
        this.startCurrent(entry.req);
      } else {
        try {
          this.o.controller.startTell(entry.req);
          this.send(entry.req.sock, { type: "receipt", id: entry.req.id, disposition: "handled" });
          this.o.log("tell_started", { id: entry.req.id, from: entry.req.from });
        } catch (e) {
          this.o.log("tell_failed", { id: entry.req.id, message: String(e) });
          this.fail(entry.req.sock, "internal", entry.req.id);
        }
      }
    }
  }

  private startCurrent(req: InboxRequest & { sock: Socket }): void {
    this.current = { ...req, startedAt: Date.now() };
    try {
      this.o.controller.startAsk(req);
      this.o.log("ask_started", { id: req.id, from: req.from, hop: req.hop });
    } catch (e) {
      this.o.log("start_failed", { id: req.id, message: String(e) });
      this.send(req.sock, { type: "reply", id: req.id, text: "", status: "failed", ms: 0 });
      this.current = null;
      this.decr(req.ident);
    }
  }

  // ── connection handling ───────────────────────────────────────────────────

  private onConn(sock: Socket): void {
    if (this.closed || this.conns.size >= this.o.limits.maxConns) {
      this.fail(sock, "overloaded", undefined, "too many connections");
      sock.destroy();
      return;
    }
    const conn: Conn = { sock, id: this.nextConnId++, parser: new FrameParser(this.o.limits.maxLineBytes), authed: false, pending: new Set() };
    this.conns.set(sock, conn);
    conn.firstLineTimer = setTimeout(() => { this.fail(sock, "first_line_timeout"); sock.destroy(); }, this.o.limits.firstLineMs);
    this.touchIdle(conn);
    sock.setNoDelay(true);
    sock.setEncoding("utf8"); sock.on("data", (d: string) => this.onData(conn, d));
    const cleanup = () => {
      clearTimeout(conn.firstLineTimer); clearTimeout(conn.idleTimer);
      this.conns.delete(sock);
      // Only asks go with their connection (the reply needs it); queued tells outlive it.
      this.queue = this.queue.filter((e) => { if (e.req.sock === sock && e.kind === "ask") { this.decr(e.req.ident); return false; } return true; });
    };
    sock.on("close", cleanup);
    sock.on("error", cleanup);
    this.o.log("conn_open", { conns: this.conns.size });
  }

  /** End an authenticated connection that has no outstanding request after `idleMs` of silence. */
  private touchIdle(conn: Conn): void {
    clearTimeout(conn.idleTimer);
    conn.idleTimer = setTimeout(() => { if (conn.authed && conn.pending.size === 0) conn.sock.end(); }, this.o.limits.idleMs);
  }

  /** `sock.setEncoding("utf8")` upstream: `d` is a string; never decode per chunk (CJK split → U+FFFD). */
  private onData(conn: Conn, d: string): void {
    try {
      const r = conn.parser.push(d);
      for (const line of r.lines) {
        if (line.length > this.o.limits.maxLineBytes) { this.fail(conn.sock, "line_too_long", undefined, `line exceeds ${this.o.limits.maxLineBytes} bytes`); conn.sock.destroy(); return; }
        this.handleLine(conn, line);
        if (conn.sock.destroyed) return;
      }
      if (r.overflow) { this.fail(conn.sock, "line_too_long", undefined, `line exceeds ${this.o.limits.maxLineBytes} bytes`); conn.sock.destroy(); }
    } catch (e) { this.blowUp(conn, e); }
  }

  /**
   * Nothing may throw out of a socket callback (a stale host ctx, a failing controller…): one throw would take the
   * whole pi process down. Fail the requester with `internal`, drop the connection, keep serving.
   */
  private blowUp(conn: Conn, e: unknown, id?: string): void {
    try { this.o.log("data_handler_failed", { id, message: String(e) }); } catch { /* ignore */ }
    try { this.fail(conn.sock, "internal", id, "internal error"); } catch { /* ignore */ }
    try { conn.sock.destroy(); } catch { /* ignore */ }
  }

  private handleLine(conn: Conn, line: string): void {
    const parsed = parseInbound(line, this.o.limits);
    if (!parsed.ok) {
      this.fail(conn.sock, parsed.code, undefined, parsed.message);
      if (parsed.code === "protocol_error") conn.sock.end();
      return;
    }
    const msg = parsed.msg;
    if (conn.authPending) return; // the auth line's name is being probed; a well-behaved client waits for hello anyway
    if (!conn.authed) {
      if (msg.type !== "auth") { this.fail(conn.sock, "handshake", undefined, "first message must be auth"); conn.sock.end(); return; }
      const name = msg.name;
      conn.authPending = true;
      // The name is what later `from` fields are pinned to: refuse our own, and let the host say which names a live peer may hold.
      const accepted = async (): Promise<boolean> => name === undefined ? true : name !== this.o.name && (this.o.verifyPeer ? await this.o.verifyPeer(name) : true);
      accepted().then((ok) => {
        conn.authPending = false;
        if (conn.sock.destroyed) return;
        if (!ok) {
          this.o.log("auth_name_rejected", { name });
          this.fail(conn.sock, "handshake", undefined, "auth name is not an acceptable peer name");
          conn.sock.end();
          return;
        }
        if (name !== undefined) conn.peer = name;
        conn.authed = true;
        clearTimeout(conn.firstLineTimer);
        this.send(conn.sock, { type: "hello", name: this.o.name, caps: [...CAPS] });
        this.touchIdle(conn);
      }, (e) => {
        conn.authPending = false;
        this.fail(conn.sock, "internal", undefined, String(e));
        conn.sock.end();
      });
      return;
    }
    this.touchIdle(conn);
    const id = "id" in msg ? msg.id : undefined;
    try {
      switch (msg.type) {
        case "auth": return this.fail(conn.sock, "protocol_error", undefined, "already authenticated");
        case "ask": return this.onAsk(conn, msg);
        case "tell": return this.onTell(conn, msg);
        case "cancel": return this.onCancel(conn, msg.id);
        case "status": return this.onStatus(conn);
      }
    } catch (e) { this.blowUp(conn, e, id); }
  }

  // ── request admission ─────────────────────────────────────────────────────

  /** Common admission checks; records side effects only when admitted. */
  private admit(conn: Conn, msg: AskMsg | TellMsg): { code: "duplicate" | "rate_limited" | "hop_limit_exceeded" | "too_many_inflight" | "queue_full"; message?: string } | null {
    const now = Date.now();
    this.sweep(now);
    const ident = this.ident(conn);
    const seenAt = this.seen.get(msg.message_id);
    if (seenAt !== undefined && now - seenAt < this.o.limits.dedupeMs) return { code: "duplicate" };
    if ((msg.hop ?? 0) >= this.o.limits.hopLimit) return { code: "hop_limit_exceeded", message: `hop ${msg.hop} >= ${this.o.limits.hopLimit}` };
    if (msg.type === "ask" && (this.inflight.get(ident) ?? 0) >= this.o.limits.maxInflightPerPeer) return { code: "too_many_inflight", message: `${this.inflight.get(ident)} in flight` };
    const window = this.rate.get(ident) ?? [];
    const recent = window.filter((t) => now - t < this.o.limits.rateWindowMs);
    if (recent.length >= this.o.limits.ratePerMin) { this.rate.set(ident, recent); return { code: "rate_limited", message: `${recent.length}/${Math.round(this.o.limits.rateWindowMs / 60_000)}min` }; }
    if (!this.idle() && this.queue.length >= this.o.limits.maxQueue) return { code: "queue_full", message: `${this.queue.length} queued` };
    this.seen.set(msg.message_id, now);
    recent.push(now);
    this.rate.set(ident, recent);
    this.cap(); // after the insert, so `size <= max` holds between calls
    return null;
  }

  /** A connection that proved a name at auth may not speak as anybody else. */
  private fromMismatch(conn: Conn, msg: AskMsg | TellMsg): boolean {
    if (!conn.peer || msg.from === conn.peer) return false;
    this.o.log("from_mismatch", { id: msg.id, claimed: msg.from, authed: conn.peer });
    this.fail(conn.sock, "handshake", msg.id, `from must be the name given in the auth line (${conn.peer})`);
    conn.sock.end();
    return true;
  }

  private onAsk(conn: Conn, msg: AskMsg): void {
    if (this.fromMismatch(conn, msg)) return;
    if (this.stopping) return this.fail(conn.sock, "aborted", msg.id, "node is stopping");
    const denied = this.admit(conn, msg);
    if (denied) { this.o.log("ask_denied", { id: msg.id, from: msg.from, code: denied.code }); return this.fail(conn.sock, denied.code, msg.id, denied.message); }
    const req: InboxRequest & { sock: Socket } = { id: msg.id, message_id: msg.message_id, from: msg.from, text: msg.text, hop: msg.hop ?? 0, context_id: msg.context_id, timeoutMs: msg.timeoutMs, receivedAt: Date.now(), ident: this.ident(conn), sock: conn.sock };
    this.inc(req.ident);
    conn.pending.add(msg.id);
    if (this.idle()) {
      this.send(conn.sock, { type: "receipt", id: msg.id, disposition: "started" });
      this.startCurrent(req);
    } else {
      this.queue.push({ kind: "ask", req });
      this.send(conn.sock, { type: "receipt", id: msg.id, disposition: "queued", position: this.queue.length });
      this.o.log("ask_queued", { id: msg.id, from: msg.from, position: this.queue.length });
    }
  }

  private onTell(conn: Conn, msg: TellMsg): void {
    if (this.fromMismatch(conn, msg)) return;
    if (this.stopping) return this.fail(conn.sock, "aborted", msg.id, "node is stopping");
    const denied = this.admit(conn, msg);
    if (denied) { this.o.log("tell_denied", { id: msg.id, from: msg.from, code: denied.code }); return this.fail(conn.sock, denied.code, msg.id, denied.message); }
    const req: TellRequest & { sock: Socket } = { id: msg.id, message_id: msg.message_id, from: msg.from, text: msg.text, hop: msg.hop ?? 0, context_id: msg.context_id, ident: this.ident(conn), sock: conn.sock };
    if (this.idle()) {
      try {
        this.o.controller.startTell(req);
        this.send(conn.sock, { type: "receipt", id: msg.id, disposition: "handled" });
        this.o.log("tell_started", { id: msg.id, from: msg.from });
      } catch (e) {
        this.o.log("tell_failed", { id: msg.id, message: String(e) });
        this.fail(conn.sock, "internal", msg.id);
      }
    } else {
      this.queue.push({ kind: "tell", req });
      this.send(conn.sock, { type: "receipt", id: msg.id, disposition: "queued", position: this.queue.length });
      this.o.log("tell_queued", { id: msg.id, from: msg.from, position: this.queue.length });
    }
  }

  private onCancel(conn: Conn, id: string): void {
    if (this.current && this.current.id === id) {
      let aborted = false;
      try { aborted = this.o.controller.abortCurrent(); } catch { aborted = false; }
      if (!aborted) { this.fail(conn.sock, "internal", id, "abort failed"); return; }
      // Terminal for the requester right away; the run winds down and the next settled call only drains.
      const cur = this.current;
      this.current = null;
      this.decr(cur.ident);
      this.forgetPending(cur.sock, id);
      this.send(conn.sock, { type: "receipt", id, disposition: "canceled" });
      this.send(cur.sock, { type: "reply", id, text: "", status: "canceled", ms: Date.now() - cur.startedAt });
      this.o.log("cancel_running", { id });
      return;
    }
    const idx = this.queue.findIndex((e) => e.req.id === id);
    if (idx >= 0) {
      const e = this.queue.splice(idx, 1)[0];
      if (e) {
        if (e.kind === "ask") this.decr(e.req.ident);
        this.forgetPending(e.req.sock, id);
        this.send(conn.sock, { type: "receipt", id, disposition: "canceled" });
        this.o.log("cancel_queued", { id });
        return;
      }
    }
    this.fail(conn.sock, "not_found", id);
  }

  private onStatus(conn: Conn): void {
    const info = this.o.controller.info();
    this.send(conn.sock, { type: "status", name: this.o.name, idle: this.idle(), busy: this.busy, queue: this.queue.length, caps: [...CAPS], session: info.session ?? null, ...(info.model ? { model: info.model } : {}) } as OutboundMsg);
  }
}
