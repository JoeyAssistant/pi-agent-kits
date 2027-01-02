import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createConnection } from "node:net";
import { existsSync, statSync } from "node:fs";
import { Inbox, type InboxController, type InboxRequest, type TellRequest } from "../inbox.js";
import { nodePaths } from "../config.js";
import { cleanup, fastLimits, rawClient, sleep, tmpHome, waitFor, type RawClient } from "./helpers.js";

class FakeController implements InboxController {
  idle = true;
  started: InboxRequest[] = [];
  tells: TellRequest[] = [];
  aborted = 0;
  /** Simulate a host whose ctx went stale (e.g. after /reload): the controller throws instead of answering. */
  throwIdle = false;
  throwInfo = false;
  isIdle() { if (this.throwIdle) throw new Error("stale ctx: session is gone"); return this.idle; }
  startAsk(req: InboxRequest) { this.started.push(req); this.idle = false; }
  startTell(req: TellRequest) { this.tells.push(req); }
  abortCurrent() { this.aborted++; this.idle = true; return true; }
  info() { if (this.throwInfo) throw new Error("stale ctx: session is gone"); return { cwd: "/fake", model: "fake/m" }; }
}

describe("Inbox", () => {
  let home!: string; let sock!: string; let token!: string; let ctl!: FakeController; let inbox!: Inbox; let events!: string[];
  const clients: RawClient[] = [];
  const limits = fastLimits();

  beforeEach(async () => {
    home = tmpHome(); events = []; ctl = new FakeController(); token = "t".repeat(32);
    sock = nodePaths(home, "n").sock;
    inbox = new Inbox({ sock, token, name: "n", limits, controller: ctl, log: (ev) => events.push(ev) });
    await inbox.listen();
  });
  afterEach(async () => { for (const c of clients.splice(0)) c.close(); await inbox.close(); cleanup(home); });

  const client = async (tok = token) => { const c = await rawClient(sock, tok); clients.push(c); return c; };
  const ask = (c: RawClient, id: string, from = "hub", text = "hi", extra: Record<string, unknown> = {}) => c.send({ type: "ask", id, message_id: id, from, text, ...extra });
  const tell = (c: RawClient, id: string, from = "hub", text = "note", extra: Record<string, unknown> = {}) => c.send({ type: "tell", id, message_id: id, from, text, ...extra });
  /** Simulate the host: the run finishes and the host is idle again. */
  const settle = (text: string, aborted = false, peerRun = true) => { ctl.idle = true; inbox.hostSettled({ peerRun, text, aborted }); };

  it("requires auth: wrong token and non-auth first line both fail; socket is 0600", async () => {
    await expect(rawClient(sock, "wrong")).rejects.toThrow();
    const s = createConnection(sock);
    await new Promise<void>((r) => s.on("connect", () => r()));
    const got = await new Promise<any>((r) => { s.on("data", (d) => r(JSON.parse(d.toString().split("\n")[0] ?? ""))); s.write('{"type":"status"}\n'); });
    expect(got).toMatchObject({ type: "error", code: "unauthorized" });
    expect(existsSync(sock)).toBe(true);
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    s.destroy();
  });

  it("handshake: hello carries name, version and caps; status reports idle", async () => {
    const c = await client();
    c.send({ type: "status" });
    expect(await c.next((m) => m.type === "status")).toMatchObject({ name: "n", idle: true, busy: false, queue: 0, protocolVersion: 1, model: "fake/m" });
  });

  it("ask when idle: receipt started, controller starts, settled → reply; inflight cleared", async () => {
    const c = await client();
    ask(c, "a1", "hub", "今天几号");
    expect(await c.next((m) => m.type === "receipt")).toMatchObject({ id: "a1", disposition: "started" });
    expect(ctl.started).toHaveLength(1);
    expect(ctl.started[0]).toMatchObject({ id: "a1", from: "hub", text: "今天几号", hop: 0 });
    expect(inbox.busy).toBe(true);
    settle("87 万");
    expect(await c.next((m) => m.type === "reply")).toMatchObject({ id: "a1", text: "87 万", status: "completed" });
    expect(inbox.busy).toBe(false);
    expect(inbox.stats().inflight).toEqual({});
    expect(events).toContain("ask_started");
  });

  it("empty final text is reported as failed, not completed", async () => {
    const c = await client();
    ask(c, "a1"); await c.next((m) => m.type === "receipt");
    settle("   ");
    expect(await c.next((m) => m.type === "reply")).toMatchObject({ id: "a1", status: "failed" });
  });

  it("ask while busy is queued with a position, then runs after settle (FIFO), asks and tells share the queue", async () => {
    const c1 = await client(); const c2 = await client(); const c3 = await client();
    ask(c1, "a1"); await c1.next((m) => m.type === "receipt");
    ask(c2, "a2", "delta");
    expect(await c2.next((m) => m.type === "receipt")).toMatchObject({ id: "a2", disposition: "queued", position: 1 });
    tell(c3, "t1", "beta");
    expect(await c3.next((m) => m.type === "receipt")).toMatchObject({ id: "t1", disposition: "queued", position: 2 });
    expect(ctl.started).toHaveLength(1);
    expect(ctl.tells).toHaveLength(0);
    settle("one");
    expect(await c1.next((m) => m.type === "reply")).toMatchObject({ id: "a1" });
    expect(await c2.next((m) => m.type === "receipt")).toMatchObject({ id: "a2", disposition: "started" });
    expect(ctl.started).toHaveLength(2);
    settle("two");
    expect(await c2.next((m) => m.type === "reply")).toMatchObject({ id: "a2", text: "two" });
    expect(await c3.next((m) => m.type === "receipt")).toMatchObject({ id: "t1", disposition: "handled" });
    expect(ctl.tells).toHaveLength(1);
    // tell run settles (no current ask) → nothing to reply, queue empty
    settle("", false, true);
    expect(inbox.stats().queue).toBe(0);
  });

  it("a queued tell still runs after the requester closes its socket on the queued receipt", async () => {
    // What the real client does (client.ts tellPeer: finally { conn.close() }): the socket is gone before the tell is admitted.
    const c1 = await client(); const c2 = await client();
    ask(c1, "a1"); await c1.next((m) => m.type === "receipt");
    tell(c2, "t1", "beta");
    expect(await c2.next((m) => m.type === "receipt")).toMatchObject({ id: "t1", disposition: "queued", position: 1 });
    c2.close();
    await sleep(20);
    settle("one");
    expect(await c1.next((m) => m.type === "reply")).toMatchObject({ id: "a1" });
    await waitFor(() => ctl.tells.length === 1);
    expect(ctl.tells[0]).toMatchObject({ id: "t1", from: "beta", text: "note" });
    expect(events).toContain("tell_started");
    expect(inbox.stats().queue).toBe(0);
  });

  it("a non-peer run settling while an ask is still pending inside the host is ignored (no misattributed reply)", async () => {
    const c = await client();
    ask(c, "a1"); await c.next((m) => m.type === "receipt");
    // host was actually busy with a human run; that run settles first
    ctl.idle = true;
    inbox.hostSettled({ peerRun: false, text: "human answer", aborted: false });
    expect(c.lines).toHaveLength(0);
    expect(inbox.busy).toBe(true);
    // now the ask's run settles
    settle("peer answer");
    expect(await c.next((m) => m.type === "reply")).toMatchObject({ id: "a1", text: "peer answer" });
  });

  it("a human run settling admits queued work", async () => {
    ctl.idle = false; // host busy with a human run
    const c = await client();
    ask(c, "a1");
    expect(await c.next((m) => m.type === "receipt")).toMatchObject({ disposition: "queued", position: 1 });
    ctl.idle = true;
    inbox.hostSettled({ peerRun: false, text: "", aborted: false });
    expect(await c.next((m) => m.type === "receipt")).toMatchObject({ id: "a1", disposition: "started" });
    expect(ctl.started).toHaveLength(1);
    settle("done");
    expect(await c.next((m) => m.type === "reply")).toMatchObject({ text: "done" });
  });

  it("queue is bounded: overflow gets queue_full", async () => {
    const c0 = await client(); ask(c0, "a0"); await c0.next((m) => m.type === "receipt");
    for (let i = 1; i <= limits.maxQueue; i++) { const c = await client(); ask(c, `q${i}`, `p${i}`); await c.next((m) => m.type === "receipt"); }
    const cx = await client(); ask(cx, "qx", "px");
    expect(await cx.next((m) => m.type === "error")).toMatchObject({ id: "qx", code: "queue_full" });
  });

  it("cancel: running → abort + canceled receipt + canceled reply; queued → removed; unknown → not_found", async () => {
    const c1 = await client(); const c2 = await client(); const c3 = await client();
    ask(c1, "a1"); await c1.next((m) => m.type === "receipt");
    ask(c2, "a2"); await c2.next((m) => m.type === "receipt");
    tell(c3, "t1"); await c3.next((m) => m.type === "receipt");
    c2.send({ type: "cancel", id: "a2" });
    expect(await c2.next((m) => m.type === "receipt")).toMatchObject({ id: "a2", disposition: "canceled" });
    c3.send({ type: "cancel", id: "t1" });
    expect(await c3.next((m) => m.type === "receipt")).toMatchObject({ id: "t1", disposition: "canceled" });
    expect(inbox.queueLength).toBe(0);
    expect(inbox.stats().inflight).toEqual({ "anon#1": 1 }); // a1 (on the first connection) still running
    c1.send({ type: "cancel", id: "a1" });
    expect(await c1.next((m) => m.type === "receipt")).toMatchObject({ id: "a1", disposition: "canceled" });
    expect(ctl.aborted).toBe(1);
    expect(inbox.stats().inflight).toEqual({});
    expect(await c1.next((m) => m.type === "reply")).toMatchObject({ id: "a1", status: "canceled" }); // terminal reply is immediate
    settle("", true); // the aborted run settles afterwards; nothing left to do
    c1.send({ type: "cancel", id: "zzz" });
    expect(await c1.next((m) => m.type === "error")).toMatchObject({ id: "zzz", code: "not_found" });
  });

  it("admission: duplicate message_id, hop limit, per-peer inflight cap, rate limit", async () => {
    const c = await client();
    ask(c, "a1", "hub", "x", { message_id: "same" }); await c.next((m) => m.type === "receipt");
    ask(c, "a2", "hub", "x", { message_id: "same" });
    expect(await c.next((m) => m.type === "error")).toMatchObject({ id: "a2", code: "duplicate" });
    ask(c, "a3", "hub", "x", { hop: 2 });
    expect(await c.next((m) => m.type === "error")).toMatchObject({ id: "a3", code: "hop_limit_exceeded" });
    // inflight for hub: a1 running (1) + 2 queued = cap 3 → 4th from hub rejected
    for (const id of ["a4", "a5"]) { ask(c, id, "hub", "x"); await c.next((m) => m.type === "receipt"); }
    ask(c, "a6", "hub", "x");
    expect(await c.next((m) => m.type === "error")).toMatchObject({ id: "a6", code: "too_many_inflight" });
  });

  it("rate limit: buckets are per connection identity; two authenticated peers are independent", async () => {
    const ctl2 = new FakeController();
    const sock2 = nodePaths(home, "r").sock;
    const inbox2 = new Inbox({ sock: sock2, token, name: "r", limits: fastLimits({ ratePerMin: 3, maxQueue: 10 }), controller: ctl2, log: () => {} });
    await inbox2.listen();
    try {
      const c = await rawClient(sock2, token, "x"); clients.push(c);
      const seen: string[] = [];
      for (let i = 1; i <= 5; i++) { c.send({ type: "tell", id: `t${i}`, message_id: `m${i}`, from: "x", text: "n" }); const m = await c.next((x: any) => x.type === "receipt" || x.type === "error"); seen.push(m.type === "error" ? m.code : m.disposition); }
      expect(seen).toEqual(["handled", "handled", "handled", "rate_limited", "rate_limited"]);
      const c2 = await rawClient(sock2, token, "y"); clients.push(c2); // a genuinely different peer
      c2.send({ type: "tell", id: "ty", message_id: "my", from: "y", text: "n" });
      expect(await c2.next((m: any) => m.type === "receipt")).toMatchObject({ disposition: "handled" });
    } finally { await inbox2.close(); }
  });

  it("regression (#5): rotating `from` on one connection buys nothing — same rate bucket, same in-flight cap", async () => {
    const ctl2 = new FakeController();
    const sock2 = nodePaths(home, "s").sock;
    const inbox2 = new Inbox({ sock: sock2, token, name: "s", limits: fastLimits({ ratePerMin: 3, rateWindowMs: 300, maxQueue: 10, maxInflightPerPeer: 2 }), controller: ctl2, log: () => {} });
    await inbox2.listen();
    try {
      const c = await rawClient(sock2, token); clients.push(c); // legacy client: no name at auth
      const seen: string[] = [];
      for (let i = 1; i <= 5; i++) {
        c.send({ type: "tell", id: `t${i}`, message_id: `m${i}`, from: `alias${i}`, text: "n" });
        const m = await c.next((x: any) => x.type === "receipt" || x.type === "error");
        seen.push(m.type === "error" ? m.code : m.disposition);
      }
      expect(seen).toEqual(["handled", "handled", "handled", "rate_limited", "rate_limited"]);
      expect(inbox2.stats().rateKeys).toBe(1); // five aliases, one bucket
      expect(inbox2.stats().seen).toBe(3); // only the admitted ones are remembered

      // in-flight cap: host busy, two asks queued under two different names, the third is refused
      await sleep(350); // let the rate window lapse, so the refusals below come from the in-flight cap
      ctl2.idle = false;
      for (const [id, from] of [["a1", "x"], ["a2", "y"]] as const) {
        c.send({ type: "ask", id, message_id: id, from, text: "q" });
        expect(await c.next((m: any) => m.type === "receipt" || m.type === "error")).toMatchObject({ id, disposition: "queued" });
      }
      expect(inbox2.stats().inflight).toEqual({ "anon#1": 2 }); // two aliases, one bucket
      c.send({ type: "ask", id: "a3", message_id: "a3", from: "z", text: "q" });
      expect(await c.next((m: any) => m.type === "receipt" || m.type === "error")).toMatchObject({ id: "a3", code: "too_many_inflight" });
    } finally { await inbox2.close(); }
  });

  it("regression (#5): a connection that authenticated as `hub` cannot speak as anybody else", async () => {
    const c = await rawClient(sock, token, "hub"); clients.push(c);
    tell(c, "t1", "hub");
    expect(await c.next((m) => m.type === "receipt")).toMatchObject({ id: "t1", disposition: "handled" });
    ask(c, "a1", "delta");
    expect(await c.next((m) => m.type === "error")).toMatchObject({ id: "a1", code: "unauthorized" });
    expect(events).toContain("from_mismatch");
    await waitFor(() => inbox.stats().conns === 0); // the impersonating connection is dropped
  });

  it("regression (#5): an auth name that is this node's own, or that verifyPeer refuses, is rejected", async () => {
    const authAs = async (name: string, target = sock) => {
      const s = createConnection(target);
      await new Promise<void>((r) => s.on("connect", () => r()));
      s.write(JSON.stringify({ type: "auth", token, name }) + "\n");
      const m = await new Promise<any>((r) => s.once("data", (d) => r(JSON.parse(d.toString().split("\n")[0] ?? ""))));
      s.destroy();
      return m;
    };
    expect(await authAs("n")).toMatchObject({ type: "error", code: "unauthorized" }); // "n" is this inbox
    expect(events).toContain("auth_name_rejected");

    const ctl2 = new FakeController();
    const sock2 = nodePaths(home, "v").sock;
    const inbox2 = new Inbox({ sock: sock2, token, name: "v", limits, controller: ctl2, log: () => {}, verifyPeer: (n) => n === "hub" });
    await inbox2.listen();
    try {
      expect(await authAs("mallory", sock2)).toMatchObject({ type: "error", code: "unauthorized" });
      expect(await authAs("hub", sock2)).toMatchObject({ type: "hello", name: "v" });
    } finally { await inbox2.close(); }
  });

  it("regression (#5): the dedupe / rate tables expire and stay capped (a long-lived node must not grow them)", async () => {
    const ctl2 = new FakeController();
    const sock2 = nodePaths(home, "g").sock;
    const lim = fastLimits({ dedupeMs: 300, rateWindowMs: 300, ratePerMin: 1000, maxQueue: 10, maxSeen: 8, maxRateKeys: 2 });
    const inbox2 = new Inbox({ sock: sock2, token, name: "g", limits: lim, controller: ctl2, log: () => {} });
    await inbox2.listen();
    try {
      const c = await rawClient(sock2, token); clients.push(c);
      for (let i = 0; i < 20; i++) { c.send({ type: "tell", id: `t${i}`, message_id: `m${i}`, from: `p${i}`, text: "n" }); await c.next((m: any) => m.type === "receipt" || m.type === "error"); }
      expect(inbox2.stats().seen).toBeLessThanOrEqual(8); // hard cap, whatever the alias rotation
      expect(inbox2.stats().rateKeys).toBeLessThanOrEqual(2);
      await sleep(400);
      c.send({ type: "tell", id: "tlast", message_id: "mlast", from: "x", text: "n" });
      await c.next((m: any) => m.type === "receipt");
      expect(inbox2.stats().seen).toBe(1); // every expired entry was collected
      expect(inbox2.stats().rateKeys).toBe(1);
      c.send({ type: "tell", id: "tdup", message_id: "mlast", from: "x", text: "n" });
      expect(await c.next((m: any) => m.type === "receipt" || m.type === "error")).toMatchObject({ code: "duplicate" }); // still deduped inside the window
    } finally { await inbox2.close(); }
  });

  it("protocol robustness: garbage closes, oversize line closes, oversize text keeps the connection, half packet + CRLF ok, max conns", async () => {
    const auth = async () => { const s = createConnection(sock); await new Promise<void>((r) => s.on("connect", () => r())); s.write(JSON.stringify({ type: "auth", token }) + "\n"); await new Promise<void>((r) => s.once("data", () => r())); return s; };
    const first = (s: any) => new Promise<any>((r) => s.once("data", (d: Buffer) => r(JSON.parse(d.toString().split("\n")[0] ?? ""))));

    const s = await auth();
    s.write("not json\n"); expect((await first(s)).code).toBe("protocol_error");
    await new Promise<void>((r) => s.on("close", () => r()));

    const s2 = await auth();
    s2.write("x".repeat(limits.maxLineBytes + 10) + "\n");
    expect((await first(s2)).code).toBe("line_too_long");
    await new Promise<void>((r) => s2.on("close", () => r()));

    const s3 = await auth();
    const big = JSON.stringify({ type: "tell", id: "t", message_id: "m", from: "hub", text: "y".repeat(limits.maxTextBytes + 1) });
    s3.write(big.slice(0, 50)); await sleep(20); s3.write(big.slice(50) + "\n");
    expect((await first(s3)).code).toBe("text_too_long");
    s3.write(JSON.stringify({ type: "status" }) + "\r\n");
    expect((await first(s3)).type).toBe("status"); // survives non-fatal errors
    s3.destroy();

    const conns: RawClient[] = [];
    for (let i = 0; i < limits.maxConns; i++) conns.push(await client());
    await expect(client()).rejects.toThrow(); // overloaded → destroyed before hello
    for (const c of conns) c.close();
  });

  it("a requester that disconnects while queued is skipped on drain", async () => {
    const c1 = await client(); ask(c1, "a1"); await c1.next((m) => m.type === "receipt");
    const c2 = await client(); ask(c2, "a2"); await c2.next((m) => m.type === "receipt");
    c2.close();
    await sleep(50);
    settle("one");
    await sleep(20);
    expect(ctl.started.map((r) => r.id)).toEqual(["a1"]);
    expect(inbox.stats().inflight).toEqual({});
  });

  it("regression: a CJK ask split across two TCP writes mid-character arrives intact (setEncoding, no per-chunk decode)", async () => {
    const c = await client();
    const text = "请帮我看一下今天的比赛 schedule，谢谢";
    const line = JSON.stringify({ type: "ask", id: "a1", message_id: "a1", from: "hub", text }) + "\n";
    const buf = Buffer.from(line, "utf8");
    // Find the byte offset of the first CJK char and split one byte into it (3-byte sequence).
    const cut = buf.indexOf(Buffer.from("请", "utf8")) + 1;
    c.sock.write(buf.subarray(0, cut));
    await sleep(15);
    c.sock.write(buf.subarray(cut));
    await waitFor(() => ctl.started.length === 1);
    expect(ctl.started[0]!.text).toBe(text);
    expect(ctl.started[0]!.text.includes("\uFFFD")).toBe(false);
  });

  it("regression: stop() (session switch / shutdown) fails the backlog with `aborted` and never starts another run", async () => {
    const a = await client(); const b = await client();
    await ask(a, "a1"); await waitFor(() => ctl.started.length === 1);
    const bReply = new Promise<any>((r) => b.sock.on("data", (d) => { for (const l of d.toString().split("\n")) { if (l) { const m = JSON.parse(l); if (m.id === "a2" && m.type === "error") r(m); } } }));
    await ask(b, "a2");
    await waitFor(() => (events as string[]).includes("ask_queued"));
    expect(inbox.stop()).toBeUndefined();
    settle("done for a1");
    const m = await bReply;
    expect(m).toMatchObject({ type: "error", code: "aborted", id: "a2" });
    expect(ctl.started.map((r) => r.id)).toEqual(["a1"]);
    expect(events).toContain("queue_failed");
  });

  it("startAsk throwing fails that request but keeps the inbox alive", async () => {
    ctl.startAsk = () => { throw new Error("boom"); };
    const c = await client(); ask(c, "a1");
    expect(await c.next((m) => m.type === "receipt")).toMatchObject({ disposition: "started" });
    expect(await c.next((m) => m.type === "reply")).toMatchObject({ id: "a1", status: "failed" });
    expect(inbox.busy).toBe(false);
    expect(events).toContain("start_failed");
  });

  it("regression (#4): a controller throwing inside the data callback (stale ctx) gets `internal`, the socket is dropped, the inbox keeps serving", async () => {
    ctl.throwIdle = true;
    const c = await client();
    ask(c, "a1");
    expect(await c.next((m) => m.type === "error")).toMatchObject({ id: "a1", code: "internal" });
    await waitFor(() => inbox.stats().conns === 0); // connection dropped, nothing leaked
    expect(inbox.stats().inflight).toEqual({});
    expect(events).toContain("data_handler_failed");
    ctl.throwIdle = false;
    const c2 = await client(); ask(c2, "a2");
    expect(await c2.next((m) => m.type === "receipt")).toMatchObject({ id: "a2", disposition: "started" });
    expect(ctl.started.map((r) => r.id)).toEqual(["a2"]);
    ctl.throwInfo = true;
    const c3 = await client(); c3.send({ type: "status" });
    expect(await c3.next((m) => m.type === "error")).toMatchObject({ code: "internal" });
    await waitFor(() => inbox.stats().conns === 1); // only c2's connection is left; the running ask is untouched
    expect(inbox.busy).toBe(true);
  });

  it("close(): pending asks and tells get session_replaced, socket removed, idempotent", async () => {
    const c1 = await client(); const c2 = await client();
    ask(c1, "a1"); await c1.next((m) => m.type === "receipt");
    tell(c2, "t1"); await c2.next((m) => m.type === "receipt");
    await inbox.close();
    expect(await c1.next((m) => m.type === "error")).toMatchObject({ id: "a1", code: "session_replaced" });
    expect(await c2.next((m) => m.type === "error")).toMatchObject({ id: "t1", code: "session_replaced" });
    expect(existsSync(sock)).toBe(false);
    expect(inbox.listening).toBe(false);
    await inbox.close();
    await expect(client()).rejects.toThrow();
  });

  it("refuses socket paths that exceed the macOS sun_path limit", async () => {
    const deep = `${home}/${"d".repeat(60)}/${"e".repeat(60)}/x.sock`;
    const bad = new Inbox({ sock: deep, token, name: "x", limits, controller: ctl, log: () => {} });
    await expect(bad.listen()).rejects.toThrow(/too long/);
  });
});
