import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:net";
import { readFileSync } from "node:fs";
import { askPeer, cancelPeer, PeerConnection, PeerDirectory, tellPeer, type PeerInfo } from "../client.js";
import { Inbox, type InboxController, type InboxRequest, type TellRequest } from "../inbox.js";
import { ensureToken, nodePaths } from "../config.js";
import { Registry, makeRecord } from "../registry.js";
import { MeshError } from "../errors.js";
import { cleanup, fastLimits, sleep, tmpHome, version, waitFor } from "./helpers.js";

class FakeController implements InboxController {
  idle = true; started: InboxRequest[] = []; tells: TellRequest[] = []; aborted = 0;
  isIdle() { return this.idle; }
  startAsk(req: InboxRequest) { this.started.push(req); this.idle = false; }
  startTell(req: TellRequest) { this.tells.push(req); }
  abortCurrent() { this.aborted++; this.idle = true; return true; }
  info() { return { cwd: "/fake" }; }
}
/** Host run finishes; the host is idle again. */
const settleNow = (inbox: Inbox, ctl: FakeController, text: string, aborted = false, peerRun = true) => { ctl.idle = true; inbox.hostSettled({ peerRun, text, aborted }); }

describe("client ↔ inbox integration", () => {
  let home!: string; let registry!: Registry; let dir!: PeerDirectory; let ctl!: FakeController; let inbox!: Inbox; let late!: Array<{ peer: string; text: string }>;
  const limits = fastLimits({ defaultAskWaitMs: 600, ratePerMin: 50 });

  beforeEach(async () => {
    home = tmpHome(); late = []; ctl = new FakeController();
    registry = new Registry(home);
    const p = nodePaths(home, "alpha");
    const token = ensureToken(p.token);
    inbox = new Inbox({ sock: p.sock, token, name: "alpha", limits, controller: ctl, log: () => {} });
    await inbox.listen();
    registry.write(makeRecord({ name: "alpha", sock: p.sock, cwd: "/fin" }));
    dir = new PeerDirectory({ registry, limits, selfName: "hub", log: () => {}, tokenFor: (peer) => readFileSync(nodePaths(home, peer).token, "utf8").trim(), onLateReply: (peer, m) => late.push({ peer, text: m.text }) });
  });
  afterEach(async () => { dir.closeAll(); await inbox.close(); cleanup(home); });

  it("askPeer: answered end-to-end with receipt then reply", async () => {
    const progress: string[] = [];
    const p = askPeer(dir, "alpha", "房贷余额？", { onUpdate: (t) => progress.push(t) });
    await waitFor(() => ctl.started.length === 1);
    expect(ctl.started[0]).toMatchObject({ from: "hub", text: "房贷余额？", hop: 0 });
    settleNow(inbox, ctl, "87 万");
    const r = await p;
    expect(r).toMatchObject({ status: "answered", peer: "alpha", text: "87 万" });
    expect(r.id).toMatch(/^a_/);
  });

  it("askPeer: queued behind a busy node, runs after settle", async () => {
    ctl.idle = false; // pretend busy with a non-mesh run
    const p = askPeer(dir, "alpha", "x");
    await waitFor(() => inbox.queueLength === 1);
    expect(ctl.started).toHaveLength(0);
    // the human run settles; the inbox drains once idle
    settleNow(inbox, ctl, "", false, false);
    await waitFor(() => ctl.started.length === 1);
    settleNow(inbox, ctl, "done");
    expect(await p).toMatchObject({ status: "answered", text: "done", position: 1 });
  });

  it("askPeer: timeout parks the connection; a late reply is surfaced via onLateReply", async () => {
    const p = askPeer(dir, "alpha", "slow", { waitMs: 200 });
    await waitFor(() => ctl.started.length === 1);
    const r = await p;
    expect(r.status).toBe("timeout");
    expect(dir.isParked((dir as any).bg[0].conn)).toBe(true);
    settleNow(inbox, ctl, "better late than never");
    await waitFor(() => late.length === 1);
    expect(late[0]).toEqual({ peer: "alpha", text: "better late than never" });
  });

  it("askPeer: a parked ask carries no timer of its own — the only way out is its reply or the peer going away", async () => {
    const p = askPeer(dir, "alpha", "slow", { waitMs: 200 });
    expect((await p).status).toBe("timeout");
    expect((dir as any).bg.length).toBe(1);
    // A parked entry used to arm a 10-minute close timer; nothing may be pending on its behalf now.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      vi.advanceTimersByTime(24 * 60 * 60_000);
      expect((dir as any).bg.length).toBe(1);
      expect(dir.isParked((dir as any).bg[0].conn)).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("askPeer: once a parked reply is delivered the parked entry is released; a parked ask whose peer goes away is reported lost, never silently dropped", async () => {
    const lost: { peer: string; id: string; reason: string }[] = [];
    (dir as any).o.onParkedLost = (peer: string, id: string, reason: string) => lost.push({ peer, id, reason });
    const p = askPeer(dir, "alpha", "slow", { waitMs: 200 });
    const r = await p;
    expect(r.status).toBe("timeout");
    expect((dir as any).bg.length).toBe(1);
    settleNow(inbox, ctl, "done");
    await waitFor(() => late.length === 1);
    expect((dir as any).bg.length).toBe(0);

    const q = await askPeer(dir, "alpha", "slow again", { waitMs: 200 });
    expect(q.status).toBe("timeout");
    expect((dir as any).bg.length).toBe(1);
    await inbox.close(); // the peer goes away
    await waitFor(() => lost.length === 1);
    expect(lost[0]).toMatchObject({ peer: "alpha", id: q.id, reason: "offline" });
    expect((dir as any).bg.length).toBe(0);
  });

  it("askPeer: abort signal sends cancel and reports canceled", async () => {
    const ac = new AbortController();
    const p = askPeer(dir, "alpha", "x", { signal: ac.signal, waitMs: 5000 });
    await waitFor(() => ctl.started.length === 1);
    ac.abort();
    const r = await p;
    expect(r.status).toBe("canceled");
    expect(ctl.aborted).toBe(1);
    settleNow(inbox, ctl, "", true);
  });

  it("askPeer: unknown peer / offline peer / wrong token fail fast with codes", async () => {
    expect(await askPeer(dir, "ghost", "x")).toMatchObject({ status: "error", code: "unknown_peer" });
    registry.write(makeRecord({ name: "offline", sock: nodePaths(home, "offline").sock, cwd: "/" }));
    ensureToken(nodePaths(home, "offline").token);
    expect(await askPeer(dir, "offline", "x")).toMatchObject({ status: "error", code: "offline" });
    const badDir = new PeerDirectory({ registry, limits, selfName: "hub", log: () => {}, tokenFor: () => "0".repeat(64), onLateReply: () => {} });
    expect(await askPeer(badDir, "alpha", "x")).toMatchObject({ status: "error", code: "unauthorized" });
  });

  it("tellPeer: handled when idle, queued when busy; cancelPeer on running/unknown", async () => {
    expect(await tellPeer(dir, "alpha", "hi")).toMatchObject({ status: "handled" });
    expect(ctl.tells).toHaveLength(1);
    ctl.idle = false; // host busy with a human run
    expect(await tellPeer(dir, "alpha", "hi2")).toMatchObject({ status: "queued" });
    settleNow(inbox, ctl, "", false, false); // human run settles → queued tell is delivered
    expect(ctl.tells).toHaveLength(2);
    settleNow(inbox, ctl, "", false, true); // tell run settles
    const p = askPeer(dir, "alpha", "x", { waitMs: 5000 });
    await waitFor(() => ctl.started.length === 1);
    expect(await cancelPeer(dir, "alpha", ctl.started[0]!.id)).toMatchObject({ status: "canceled" });
    expect((await p).status).toBe("canceled");
    settleNow(inbox, ctl, "", true); // the aborted run settles afterwards
    expect(await cancelPeer(dir, "alpha", "nope")).toMatchObject({ status: "not_found" });
  });

  it("PeerDirectory.list reports online peers with status and offline peers with a hint", async () => {
    registry.write(makeRecord({ name: "ghost", sock: nodePaths(home, "ghost").sock, cwd: "/" }));
    const peers: PeerInfo[] = await dir.list("hub");
    expect(peers.find((p) => p.name === "alpha")).toMatchObject({ online: true, status: { idle: true, name: "alpha" } });
    expect(peers.find((p) => p.name === "ghost")).toMatchObject({ online: false });
  });

  it("PeerConnection: version mismatch → version_unsupported; server closing mid-handshake → offline; no retry storms", async () => {
    const srv = createServer((s) => { s.once("data", () => s.write(JSON.stringify({ type: "hello", name: "old", protocolVersion: 99, caps: [] }) + "\n")); });
    const p1 = nodePaths(home, "v99").sock; await new Promise<void>((r) => srv.listen(p1, () => r()));
    await expect(PeerConnection.connect(p1, "v99", "t", limits, () => {}, () => {})).rejects.toMatchObject({ code: "version_unsupported" });
    srv.close();

    let attempts = 0;
    const srv2 = createServer((s) => { attempts++; s.destroy(); });
    const p2 = nodePaths(home, "rude").sock; await new Promise<void>((r) => srv2.listen(p2, () => r()));
    await expect(PeerConnection.connect(p2, "rude", "t", limits, () => {}, () => {})).rejects.toBeInstanceOf(MeshError);
    expect(attempts).toBe(1); // offline is not transient → exactly one attempt
    srv2.close();
  });

  it("regression (#5): the auth line carries our own node name, so the peer can pin `from` to this connection", async () => {
    const firsts: any[] = [];
    const srv = createServer((s) => { s.once("data", (d) => { firsts.push(JSON.parse(d.toString().split("\n")[0] ?? "")); s.write(JSON.stringify({ type: "hello", name: "named", protocolVersion: version, caps: [] }) + "\n"); }); });
    const p = nodePaths(home, "named").sock; await new Promise<void>((r) => srv.listen(p, () => r()));
    try {
      const named = await PeerConnection.connect(p, "named", "tok", limits, () => {}, () => {}, "hub");
      expect(firsts[0]).toEqual({ type: "auth", token: "tok", name: "hub" });
      named.close();
      const legacy = await PeerConnection.connect(p, "named", "tok", limits, () => {}, () => {});
      expect(firsts[1]).toEqual({ type: "auth", token: "tok" }); // no name → the peer treats us as an anonymous connection
      legacy.close();
    } finally { srv.close(); }
  });

  it("connection drop while waiting → offline error result (never a hang)", async () => {
    const p = askPeer(dir, "alpha", "x", { waitMs: 5000 });
    await waitFor(() => ctl.started.length === 1);
    await inbox.close();
    expect(await p).toMatchObject({ status: "error", code: "offline" });
  });

  it("regression (#4): an onLateReply that throws is caught and logged — never an unhandled error from the socket callback", async () => {
    const events: string[] = [];
    const bad = new PeerDirectory({
      registry, limits, selfName: "hub", log: (ev) => events.push(ev),
      tokenFor: (peer) => readFileSync(nodePaths(home, peer).token, "utf8").trim(),
      onLateReply: () => { throw new Error("assertActive: extension is no longer active"); },
    });
    const p = askPeer(bad, "alpha", "slow", { waitMs: 100 });
    await waitFor(() => ctl.started.length === 1);
    expect((await p).status).toBe("timeout"); // connection parked
    settleNow(inbox, ctl, "too late");
    await waitFor(() => events.includes("late_reply_failed"));
    bad.closeAll();
  });
});
