/**
 * Integration: the real extension entry (node.ts) against a fake ExtensionAPI.
 * Two fake pi processes talk to each other through real Unix sockets — no LLM involved.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { registerMesh } from "../node.js";
import { nodePaths } from "../config.js";
import { cleanup, rawClient, tmpHome, waitFor } from "./helpers.js";

function fakePi(opts: { cwd: string; flag?: string; settings?: unknown; mode?: string; sessionFile?: string | null; sessionName?: string; env?: NodeJS.ProcessEnv }) {
  const handlers = new Map<string, Array<(e: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const flags = new Map<string, any>();
  const sent: Array<{ msg: any; opts: any }> = [];
  const notices: Array<[string, string | undefined]> = [];
  const statuses: Array<[string, string | undefined]> = [];
  let activeTools = ["read", "bash", "edit", "write", "grep", "find", "ls", "peer_ask", "peer_tell", "peer_cancel", "peer_list"];
  const state = { idle: true, aborted: 0, branch: [] as any[] };
  /** Append a session entry, as pi does for every message. Ids are what `getLeafId()` hands out and what the run marker refers to. */
  const push = (message: any) => { const e = { id: `e${state.branch.length + 1}`, message }; state.branch = [...state.branch, e]; return e; };
  const ctx = {
    cwd: opts.cwd, mode: opts.mode ?? "tui", model: { provider: "zai-coding-cn", id: "glm-5.3" },
    isIdle: () => state.idle, abort: () => { state.aborted++; state.idle = true; },
    sessionManager: {
      getLeafId: () => (state.branch.at(-1)?.id as string | undefined) ?? null, getBranch: () => state.branch,
      getSessionFile: () => ("sessionFile" in opts ? opts.sessionFile : `/s/${opts.cwd.split("/").pop()}.jsonl`) ?? null,
      getSessionId: () => `id-${opts.cwd.split("/").pop()}`,
    },
    ui: { notify: (m: string, k?: string) => notices.push([m, k]), setStatus: (key: string, text?: string) => statuses.push([key, text]) },
  };
  const noop = () => {};
  const pi: any = {
    registerFlag: (n: string, o: any) => flags.set(n, o), getFlag: (_n: string) => opts.flag, getSettings: () => ({ mesh: opts.settings }),
    on: (ev: string, h: any) => { const a = handlers.get(ev) ?? []; a.push(h); handlers.set(ev, a); },
    registerTool: (t: any) => tools.set(t.name, t), registerCommand: (n: string, o: any) => commands.set(n, { name: n, ...o }),
    sendMessage: (msg: any, o: any) => { sent.push({ msg, opts: o ?? {} }); }, sendUserMessage: noop,
    getActiveTools: () => [...activeTools], setActiveTools: (a: string[]) => { activeTools = [...a]; },
    events: { on: () => noop, emit: noop }, appendEntry: noop, appendUsage: noop, setSessionName: noop, getSessionName: () => "", getThinkingLevel: () => "off", setThinkingLevel: noop,
    setModel: noop, getCommands: () => [], getAllTools: () => [], exec: async () => {}, getMcpServers: () => [], registerMessageRenderer: noop, registerEntryRenderer: noop,
    registerToolRenderer: noop, registerMarkdownTransformer: noop, registerProvider: noop, unregisterProvider: noop, registerVirtualModel: noop, unregisterVirtualModel: noop,
    registerMcpServer: noop, unregisterMcpServer: noop, registerShortcut: noop, setLabel: noop,
  };
  registerMesh(pi);
  const fire = async (ev: string, e: any = {}) => { const out = []; for (const h of handlers.get(ev) ?? []) out.push(await h(e, ctx)); return out; };
  /**
   * Simulate a run: the host delivers the custom message, then the run settles with a final assistant text.
   * `text` null = the run's first LLM call failed (error assistant message, no text).
   */
  const settleWith = async (text: string | null, aborted = false) => {
    const custom = sent.filter((s) => s.msg.customType === "mesh-inbound").at(-1);
    await fire("before_agent_start", { messageType: "custom", message: custom?.msg, systemPrompt: "SYS", systemPromptOptions: { sections: {} } });
    state.idle = false;
    push(text === null ? { role: "assistant", content: [], stopReason: "error", errorMessage: "provider: 401" } : { role: "assistant", content: [{ type: "text", text }] });
    state.idle = true;
    await fire("agent_settled", { type: "agent_settled", aborted });
  };
  return { pi, fire, tools, commands, flags, sent, notices, statuses, state, ctx, settleWith, push, get activeTools() { return activeTools; } };
}

const run = async (pi: ReturnType<typeof fakePi>, tool: string, args: Record<string, unknown>) => {
  const t = pi.tools.get(tool);
  expect(t, `tool ${tool} registered`).toBeTruthy();
  return t.execute("call", args, undefined, undefined, pi.ctx) as Promise<{ content: Array<{ type: string; text: string }> }>;
};
const textOf = (r: { content: Array<{ type: string; text: string }> }) => r.content.map((c) => c.text).join("\n");
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const tokenOf = (home: string, name: string) => readFileSync(nodePaths(home, name).token, "utf8").trim();

describe("extension entry (node.ts) with a fake pi", () => {
  let home!: string;
  beforeEach(() => { home = tmpHome(); process.env.PI_MESH_HOME = home; });
  afterEach(() => { delete process.env.PI_MESH_HOME; cleanup(home); });

  it("registers a flag, four tools and /mesh; client mode by default (no record, no socket)", async () => {
    const A = fakePi({ cwd: "/w/hub" });
    expect(A.flags.has("mesh-name")).toBe(true);
    expect([...A.tools.keys()].sort()).toEqual(["peer_ask", "peer_cancel", "peer_list", "peer_tell"]);
    expect(A.commands.has("mesh")).toBe(true);
    await A.fire("session_start");
    expect(existsSync(nodePaths(home, "hub").record)).toBe(false);
    expect(existsSync(nodePaths(home, "hub").sock)).toBe(false);
    const r = await run(A, "peer_list", {});
    expect(textOf(r)).toMatch(/没有发现其他节点/);
  });

  it("flag → node mode: record written, socket listening, status answers", async () => {
    const B = fakePi({ cwd: "/w/alpha", flag: "alpha" });
    await B.fire("session_start");
    const p = nodePaths(home, "alpha");
    expect(existsSync(p.record)).toBe(true);
    const c = await rawClient(p.sock, (await import("node:fs")).readFileSync(p.token, "utf8").trim());
    c.send({ type: "status" });
    expect(await c.next((m) => m.type === "status")).toMatchObject({ name: "alpha", idle: true, pid: process.pid });
    c.close();
    await B.fire("session_shutdown");
    expect(existsSync(p.record)).toBe(false);
    expect(existsSync(p.sock)).toBe(false);
  });

  it("peer-originated run: custom message injected, tools narrowed then restored, peer prompt patched as one section", async () => {
    const B = fakePi({ cwd: "/w/alpha", flag: "alpha" });
    await B.fire("session_start");
    const before = B.activeTools;
    // human run → untouched
    expect(await B.fire("before_agent_start", { messageType: "user", prompt: "hi", systemPrompt: "SYS", systemPromptOptions: { sections: {} } })).toEqual([undefined]);
    expect(B.activeTools).toEqual(before);
    // peer ask arrives
    const p = nodePaths(home, "alpha");
    const c = await rawClient(p.sock, (await import("node:fs")).readFileSync(p.token, "utf8").trim());
    c.send({ type: "ask", id: "a1", message_id: "a1", from: "hub", text: "余额？" });
    expect(await c.next((m) => m.type === "receipt")).toMatchObject({ disposition: "started" });
    expect(B.sent).toHaveLength(1);
    expect(B.sent[0]!.msg).toMatchObject({ customType: "mesh-inbound", content: "[mesh from:hub] 余额？", details: { origin: "agent:hub", requestId: "a1", hop: 0, kind: "ask" } });
    expect(B.sent[0]!.opts).toEqual({ triggerTurn: true });
    const opts = { sections: { rules: "R" } };
    const [res] = await B.fire("before_agent_start", { messageType: "custom", message: B.sent[0]!.msg, systemPrompt: "SYS", systemPromptOptions: opts });
    expect(res).toBeUndefined(); // no whole-prompt override → the prefix before the peer section stays cacheable
    expect(opts.sections).toEqual({ rules: "R", "pi-mesh-peer": expect.stringContaining('<request from="hub" kind="ask"/>') });
    expect(B.activeTools).toEqual(["read", "grep", "find", "ls"]);
    B.push({ role: "user", content: [{ type: "text", text: "x" }] }); B.push(assistant("87 万"));
    await B.fire("agent_settled", { type: "agent_settled", aborted: false });
    expect(await c.next((m) => m.type === "reply")).toMatchObject({ id: "a1", text: "87 万", status: "completed" });
    expect(B.activeTools).toEqual(before);
    c.close();
  });

  it("tool policy from settings: none → peer run has no tools; all → unchanged", async () => {
    const N = fakePi({ cwd: "/w/strict", flag: "strict", settings: { peerTools: "none" } });
    await N.fire("session_start");
    await N.fire("before_agent_start", { messageType: "custom", message: { customType: "mesh-inbound", details: { origin: "agent:x" } }, systemPrompt: "S", systemPromptOptions: { sections: {} } });
    expect(N.activeTools).toEqual([]);
    await N.fire("agent_settled", { aborted: false });
    const All = fakePi({ cwd: "/w/open", flag: "open", settings: { peerTools: "all" } });
    await All.fire("session_start");
    await All.fire("before_agent_start", { messageType: "custom", message: { customType: "mesh-inbound", details: { origin: "agent:x" } }, systemPrompt: "S", systemPromptOptions: { sections: {} } });
    expect(All.activeTools).toContain("bash");
  });

  it("abort: cancel from the peer aborts the run and the reply is canceled", async () => {
    const B = fakePi({ cwd: "/w/fin", flag: "fin" });
    await B.fire("session_start");
    const p = nodePaths(home, "fin");
    const c = await rawClient(p.sock, (await import("node:fs")).readFileSync(p.token, "utf8").trim());
    c.send({ type: "ask", id: "a1", message_id: "a1", from: "hub", text: "x" });
    await c.next((m) => m.type === "receipt");
    await B.fire("before_agent_start", { messageType: "custom", message: B.sent[0]!.msg, systemPrompt: "S", systemPromptOptions: { sections: {} } }); // the ask run begins
    c.send({ type: "cancel", id: "a1" });
    expect(await c.next((m) => m.type === "receipt")).toMatchObject({ disposition: "canceled" });
    expect(B.state.aborted).toBe(1);
    await B.fire("agent_settled", { aborted: true });
    expect(await c.next((m) => m.type === "reply")).toMatchObject({ id: "a1", status: "canceled" });
    c.close();
  });

  it("shutdown fails pending requests with session_replaced and deregisters", async () => {
    const B = fakePi({ cwd: "/w/fin", flag: "fin" });
    await B.fire("session_start");
    const p = nodePaths(home, "fin");
    const c = await rawClient(p.sock, (await import("node:fs")).readFileSync(p.token, "utf8").trim());
    c.send({ type: "ask", id: "a1", message_id: "a1", from: "hub", text: "x" });
    await c.next((m) => m.type === "receipt");
    await B.fire("session_shutdown");
    expect(await c.next((m) => m.type === "error")).toMatchObject({ id: "a1", code: "session_replaced" });
    expect(existsSync(p.record)).toBe(false);
  });

  it("name collision: a second process with the same name stays in client mode and warns", async () => {
    const A = fakePi({ cwd: "/w/fin", flag: "fin" });
    await A.fire("session_start");
    const p = nodePaths(home, "fin");
    const recordBefore = (await import("node:fs")).readFileSync(p.record, "utf8");
    const B = fakePi({ cwd: "/w/fin2", flag: "fin" });
    await B.fire("session_start");
    expect(B.notices.some(([m, k]) => k === "warning" && /已被/.test(m))).toBe(true);
    expect((await import("node:fs")).readFileSync(p.record, "utf8")).toBe(recordBefore); // A still owns the name
    // A's socket still serves
    const c = await rawClient(p.sock, (await import("node:fs")).readFileSync(p.token, "utf8").trim());
    c.send({ type: "status" });
    expect(await c.next((m) => m.type === "status")).toMatchObject({ name: "fin" });
    c.close();
    await A.fire("session_shutdown");
    await B.fire("session_shutdown");
  });

  it("two fake pi nodes end-to-end: A.peer_ask → B answers → A gets the text", async () => {
    const B = fakePi({ cwd: "/w/alpha", flag: "alpha" });
    const A = fakePi({ cwd: "/w/hub" });
    await B.fire("session_start"); await A.fire("session_start");
    const p = A.tools.get("peer_ask").execute("c1", { peer: "alpha", text: "2+2?" }, undefined, undefined, A.ctx) as Promise<any>;
    await waitFor(() => B.sent.length === 1);
    expect(B.sent[0]!.msg.content).toBe("[mesh from:hub] 2+2?");
    await B.settleWith("4");
    const r = await p;
    expect(textOf(r)).toBe("4");
    const list = await run(A, "peer_list", {});
    expect(textOf(list)).toMatch(/alpha\s+在线\s+空闲/);
    const tell = await run(A, "peer_tell", { peer: "alpha", text: "赛程更新" });
    expect(textOf(tell)).toMatch(/已送达 alpha（对方空闲，已开始处理）/);
    expect(B.sent.at(-1)!.opts).toEqual({ triggerTurn: true });
    await B.fire("session_shutdown"); await A.fire("session_shutdown");
  });

  it("no-ask-back: while answering hub, alpha refuses to ask hub; hop increments otherwise", async () => {
    const B = fakePi({ cwd: "/w/alpha", flag: "alpha" });
    const A = fakePi({ cwd: "/w/hub" });
    await B.fire("session_start"); await A.fire("session_start");
    const ask = A.tools.get("peer_ask").execute("c1", { peer: "alpha", text: "q" }, undefined, undefined, A.ctx) as Promise<any>;
    await waitFor(() => B.sent.length === 1);
    const back = await run(B, "peer_ask", { peer: "hub", text: "why?" });
    expect(textOf(back)).toMatch(/不能反问/);
    const selfList = await run(B, "peer_list", {});
    expect(textOf(selfList)).not.toMatch(/alpha\s+在线/); // excludes itself
    await B.settleWith("done");
    expect(textOf(await ask)).toBe("done");
    await B.fire("session_shutdown"); await A.fire("session_shutdown");
  });

  it("late reply: a timed-out ask's answer arrives as [mesh late-reply] and triggers a turn", async () => {
    const B = fakePi({ cwd: "/w/alpha", flag: "alpha" });
    const A = fakePi({ cwd: "/w/hub", settings: { limits: { defaultAskWaitMs: 1 } } });
    await B.fire("session_start"); await A.fire("session_start");
    // settings limits are read at session_start; defaultAskWaitMs=1 → times out immediately once the receipt arrives
    const ask = A.tools.get("peer_ask").execute("c1", { peer: "alpha", text: "slow" }, undefined, undefined, A.ctx) as Promise<any>;
    await waitFor(() => B.sent.length === 1);
    const r = await ask;
    expect(textOf(r)).toMatch(/未在限定时间内回复/);
    await B.settleWith("finally");
    await waitFor(() => A.sent.some((s) => s.msg.customType === "mesh-late-reply"));
    const late = A.sent.find((s) => s.msg.customType === "mesh-late-reply")!;
    expect(late.msg.content).toContain("[mesh late-reply from:alpha");
    expect(late.msg.content).toContain("finally");
    expect(late.opts).toEqual({ deliverAs: "followUp", triggerTurn: true });
    expect(A.notices.some(([m]) => m.includes("迟到回复"))).toBe(true);
    await B.fire("session_shutdown"); await A.fire("session_shutdown");
  });

  it("regression (#4): a late reply whose injection throws (pi inactive after /reload) is logged, never propagated", async () => {
    const B = fakePi({ cwd: "/w/alpha", flag: "alpha" });
    const A = fakePi({ cwd: "/w/hub", settings: { limits: { defaultAskWaitMs: 1 } } });
    await B.fire("session_start"); await A.fire("session_start");
    const ask = A.tools.get("peer_ask").execute("c1", { peer: "alpha", text: "slow" }, undefined, undefined, A.ctx) as Promise<any>;
    await waitFor(() => B.sent.length === 1);
    expect(textOf(await ask)).toMatch(/未在限定时间内回复/); // timed out → connection parked
    // the reply arrives on the parked connection inside a socket "data" callback; pi.sendMessage now throws
    const logFile = `${home}/logs/hub.log`;
    const logHas = (s: string) => { try { return readFileSync(logFile, "utf8").includes(s); } catch { return false; } };
    const send = A.pi.sendMessage;
    A.pi.sendMessage = () => { throw new Error("assertActive: extension is no longer active"); };
    try {
      await B.settleWith("finally");
      await waitFor(() => logHas("late_reply_failed")); // the write reaches A after settleWith returns, so keep the stub until here
      expect(logHas("assertActive")).toBe(true);
    } finally { A.pi.sendMessage = send; }
    expect(A.notices.some(([m]) => m.includes("迟到回复"))).toBe(false); // the user is not told about a reply that never landed
    // both nodes keep working afterwards (A's default wait is 1 ms, so this ask passes its own waitSec)
    const again = A.tools.get("peer_ask").execute("c2", { peer: "alpha", text: "again", waitSec: 5 }, undefined, undefined, A.ctx) as Promise<any>;
    await waitFor(() => B.sent.length === 2);
    await B.settleWith("ok");
    expect(textOf(await again)).toBe("ok");
    await B.fire("session_shutdown"); await A.fire("session_shutdown");
  });

  it("regression (#6): a peer run whose LLM call failed (no assistant text) replies `failed`, never the previous turn's answer", async () => {
    const B = fakePi({ cwd: "/w/fin", flag: "fin" });
    await B.fire("session_start");
    // an earlier human turn, already answered
    B.push({ role: "user", content: [{ type: "text", text: "上一个问题" }] });
    B.push(assistant("上一轮的答案"));
    const p = nodePaths(home, "fin");
    const c = await rawClient(p.sock, tokenOf(home, "fin"));
    c.send({ type: "ask", id: "a1", message_id: "a1", from: "hub", text: "这一次的问题" });
    await c.next((m) => m.type === "receipt");
    await B.settleWith(null); // first LLM call fails: error assistant message without text
    expect(await c.next((m) => m.type === "reply")).toMatchObject({ id: "a1", status: "failed", text: "" });
    // a run that does produce text after the marker gets exactly that text
    c.send({ type: "ask", id: "a2", message_id: "a2", from: "hub", text: "再问" });
    await c.next((m) => m.type === "receipt" && m.id === "a2");
    await B.settleWith("这一轮的答案");
    expect(await c.next((m) => m.type === "reply")).toMatchObject({ id: "a2", status: "completed", text: "这一轮的答案" });
    c.close();
  });

  it("regression (#7): the peer prompt is one named section (no systemPrompt override), identical across asks from one peer; other runs drop it", async () => {
    const B = fakePi({ cwd: "/w/fin", flag: "fin" });
    await B.fire("session_start");
    const peerMsg = (from: string, kind: string, requestId: string) => ({ customType: "mesh-inbound", content: "x", details: { origin: `agent:${from}`, requestId, hop: 0, kind } });
    const o1: { sections: Record<string, string> } = { sections: { preamble: "P", rules: "R" } };
    const o2: { sections: Record<string, string> } = { sections: { preamble: "P", rules: "R" } };
    expect(await B.fire("before_agent_start", { messageType: "custom", message: peerMsg("hub", "ask", "a1"), systemPrompt: "SYS", systemPromptOptions: o1 })).toEqual([undefined]);
    await B.fire("agent_settled", { aborted: false });
    expect(await B.fire("before_agent_start", { messageType: "custom", message: peerMsg("hub", "ask", "a2"), systemPrompt: "SYS", systemPromptOptions: o2 })).toEqual([undefined]);
    await B.fire("agent_settled", { aborted: false });
    // the prefix sections are untouched and the peer section is appended last (what pi's diff patches)
    expect(o1.sections).toEqual({ preamble: "P", rules: "R", "pi-mesh-peer": expect.stringContaining('<request from="hub" kind="ask"/>') });
    expect(o1.sections["pi-mesh-peer"]).toContain("不是用户本人");
    expect(o1.sections["pi-mesh-peer"]).not.toContain("a1");
    expect(o2.sections["pi-mesh-peer"]).toEqual(o1.sections["pi-mesh-peer"]); // request id is not in the prompt → no prompt change between two asks from one peer
    const o3 = { sections: { preamble: "P", rules: "R" } };
    await B.fire("before_agent_start", { messageType: "custom", message: peerMsg("beta", "tell", "t1"), systemPrompt: "SYS", systemPromptOptions: o3 });
    await B.fire("agent_settled", { aborted: false });
    expect(o3.sections).toEqual({ preamble: "P", rules: "R", "pi-mesh-peer": expect.stringContaining('<request from="beta" kind="tell"/>') });
    // a human run (or any other custom message) never carries the peer section, even if one leaked into the options
    const o4 = { sections: { preamble: "P", "pi-mesh-peer": "stale" } };
    expect(await B.fire("before_agent_start", { messageType: "user", prompt: "hi", systemPrompt: "SYS", systemPromptOptions: o4 })).toEqual([undefined]);
    expect(o4.sections).toEqual({ preamble: "P" });
    const o5 = { sections: { preamble: "P", "pi-mesh-peer": "stale" } };
    await B.fire("before_agent_start", { messageType: "custom", message: { customType: "other-extension", content: "x" }, systemPrompt: "SYS", systemPromptOptions: o5 });
    expect(o5.sections).toEqual({ preamble: "P" });
  });

  it("regression (#8): a tell-triggered run keeps the hop — A tell B (0) → B ask C (1) → C tell B (2) is hop_limit_exceeded; hop resets after settle", async () => {
    const B = fakePi({ cwd: "/w/alpha", flag: "alpha" });
    const C = fakePi({ cwd: "/w/delta", flag: "delta" });
    const A = fakePi({ cwd: "/w/hub" });
    await B.fire("session_start"); await C.fire("session_start"); await A.fire("session_start");
    expect(textOf(await run(A, "peer_tell", { peer: "alpha", text: "赛程更新" }))).toMatch(/已送达 alpha/);
    expect(B.sent[0]!.msg.details.hop).toBe(0);
    // B's tell-run asks C: hop 1 (before the fix a tell run had no hop and this was 0)
    const ask = run(B, "peer_ask", { peer: "delta", text: "q" });
    await waitFor(() => C.sent.length === 1);
    expect(C.sent[0]!.msg.details.hop).toBe(1);
    // C's run tells B back: hop 2 → B's inbox refuses (limit 2), so the loop cannot continue through tells
    expect(textOf(await run(C, "peer_tell", { peer: "alpha", text: "loop" }))).toMatch(/hop_limit_exceeded/);
    await C.settleWith("from C");
    expect(textOf(await ask)).toBe("from C");
    await B.settleWith("noted");
    // B's run settled → its next ask starts a new chain at hop 0
    const ask2 = run(B, "peer_ask", { peer: "delta", text: "q2" });
    await waitFor(() => C.sent.length === 2);
    expect(C.sent[1]!.msg.details.hop).toBe(0);
    await C.settleWith("ok");
    expect(textOf(await ask2)).toBe("ok");
    await B.fire("session_shutdown"); await C.fire("session_shutdown"); await A.fire("session_shutdown");
  });

  it("/mesh commands: status, doctor, start, stop, unknown", async () => {
    const A = fakePi({ cwd: "/w/hub" });
    await A.fire("session_start");
    const cmd = A.commands.get("mesh");
    await cmd.handler("", A.ctx);
    expect(A.sent.at(-1)!.msg).toMatchObject({ customType: "mesh-status" });
    expect(A.sent.at(-1)!.msg.content).toMatch(/客户端模式/);
    await cmd.handler("doctor", A.ctx);
    expect(A.sent.at(-1)!.msg.content).toMatch(/pi-mesh doctor[\s\S]*socket\s+—/);
    await cmd.handler("start", A.ctx);
    expect(existsSync(nodePaths(home, "hub").record)).toBe(true);
    await cmd.handler("status", A.ctx);
    expect(A.sent.at(-1)!.msg.content).toMatch(/节点「hub」在线/);
    await cmd.handler("start other", A.ctx);
    expect(A.notices.at(-1)?.[0]).toMatch(/已是节点/);
    await cmd.handler("stop", A.ctx);
    expect(existsSync(nodePaths(home, "hub").record)).toBe(false);
    await cmd.handler("bogus", A.ctx);
    expect(A.notices.at(-1)?.[1]).toBe("warning");
    expect(cmd.getArgumentCompletions("st")!.map((x: any) => x.value).sort()).toEqual(["start", "status", "stop"]);
    expect(cmd.getArgumentCompletions("status x")).toBeNull();
  });

  it("/mesh ask from a client node reaches a node and prints the answer", async () => {
    const B = fakePi({ cwd: "/w/alpha", flag: "alpha" });
    const A = fakePi({ cwd: "/w/hub" });
    await B.fire("session_start"); await A.fire("session_start");
    const cmd = A.commands.get("mesh");
    const h = cmd.handler("ask alpha 房贷余额？", A.ctx);
    await waitFor(() => B.sent.length === 1);
    await B.settleWith("87 万");
    await h;
    expect(A.sent.at(-1)!.msg.content).toContain("87 万");
    expect(A.sent.at(-1)!.msg.content).toContain("问 alpha：房贷余额？");
  });

  it("regression (#5): a node refuses an auth that claims its own name or a dead node's name", async () => {
    const B = fakePi({ cwd: "/w/alpha", flag: "alpha" });
    await B.fire("session_start");
    const p = nodePaths(home, "alpha");
    const tok = tokenOf(home, "alpha");
    const authAs = async (name: string) => {
      const s = createConnection(p.sock);
      await new Promise<void>((r) => s.on("connect", () => r()));
      s.write(JSON.stringify({ type: "auth", token: tok, name }) + "\n");
      const m = await new Promise<any>((r) => s.once("data", (d) => r(JSON.parse(d.toString().split("\n")[0] ?? ""))));
      s.destroy();
      return m;
    };
    // a record left behind by a process that is gone: nobody may speak for it
    writeFileSync(nodePaths(home, "ghost").record, JSON.stringify({ name: "ghost", instanceId: "x", pid: 999_999, startedAt: new Date().toISOString(), sock: nodePaths(home, "ghost").sock, cwd: "/gone", protocolVersion: 1, caps: [] }));
    expect(await authAs("alpha")).toMatchObject({ type: "error", code: "unauthorized" }); // its own name
    expect(await authAs("ghost")).toMatchObject({ type: "error", code: "unauthorized" }); // a dead node's name
    expect(await authAs("hub")).toMatchObject({ type: "hello", name: "alpha" }); // a client-mode peer with no record is fine
    await B.fire("session_shutdown");
  });

  it("error copy: asking an unknown peer tells the user how to fix it", async () => {
    const A = fakePi({ cwd: "/w/hub" });
    await A.fire("session_start");
    const r = await run(A, "peer_ask", { peer: "nobody", text: "x" });
    expect(textOf(r)).toMatch(/unknown_peer/);
    expect(textOf(r)).toMatch(/\/mesh status/);
  });

  // ── registration: a session's own node switch ──────────────────────────────

  const LIVENESS = Symbol.for("@agegr/pi-web/session-liveness/v1");
  const mesh = (pi: ReturnType<typeof fakePi>) => pi.commands.get("mesh");

  it("/mesh start remembers the session; the same session opened again comes up as that node by itself", async () => {
    const file = join(home, "s-fin.jsonl");
    writeFileSync(file, "");
    const A = fakePi({ cwd: "/w/alpha", sessionFile: file });
    await A.fire("session_start", {});
    expect(existsSync(nodePaths(home, "alpha").sock)).toBe(false); // a client until told
    await mesh(A).handler("start", A.ctx);
    expect(A.notices.pop()?.[0]).toContain("已记住这条会话");
    expect(JSON.parse(readFileSync(join(home, "registrations.json"), "utf8"))[file].name).toBe("alpha");
    await A.fire("session_shutdown"); // the process that registered it goes away

    const B = fakePi({ cwd: "/w/alpha", sessionFile: file }); // …the session is opened again, with no flag
    await B.fire("session_start", {});
    expect(B.notices.some(([m]) => m.includes("节点「alpha」在线"))).toBe(true);
    expect(B.statuses.at(-1)?.[1]).toContain("节点「alpha」在线"); // and in the status bar, where pi-web reads it
    expect(existsSync(nodePaths(home, "alpha").sock)).toBe(true);
    const status = B.sent.filter((s) => s.msg.customType === "mesh-status").at(-1);
    await mesh(B).handler("", B.ctx);
    expect(B.sent.filter((s) => s.msg.customType === "mesh-status").at(-1)?.msg.content).toContain("已记住这条会话");
    expect(status).toBeUndefined();
    await B.fire("session_shutdown");
  });

  it("a restart race: the name still held by the previous process, the new one waits for it and comes up", async () => {
    const file = join(home, "s-race.jsonl");
    writeFileSync(file, "");
    const A = fakePi({ cwd: "/w/alpha", sessionFile: file });
    await A.fire("session_start", {});
    await mesh(A).handler("start alpha", A.ctx);
    expect(existsSync(nodePaths(home, "alpha").sock)).toBe(true);
    // The host restarts: B is started while A is still shutting down…
    const B = fakePi({ cwd: "/w/alpha", sessionFile: file });
    const started = B.fire("session_start", {});
    await new Promise((r) => setTimeout(r, 500));
    expect(B.notices.some(([m]) => m.includes("已被 pid"))).toBe(false); // quiet while it waits
    await A.fire("session_shutdown"); // …and lets go
    await started;
    expect(B.notices.some(([m]) => m.includes("节点「alpha」在线"))).toBe(true);
    expect(JSON.parse(readFileSync(nodePaths(home, "alpha").record, "utf8")).pid).toBe(process.pid);
    await B.fire("session_shutdown");
  }, 15_000);

  it("/mesh stop forgets the session: opening it again leaves it a client", async () => {
    const file = join(home, "s-fb.jsonl");
    writeFileSync(file, "");
    const A = fakePi({ cwd: "/w/beta", sessionFile: file });
    await A.fire("session_start", {});
    await mesh(A).handler("start beta", A.ctx);
    await mesh(A).handler("stop", A.ctx);
    expect(A.notices.pop()?.[0]).toContain("不再自动上线");
    expect(existsSync(join(home, "registrations.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "registrations.json"), "utf8"))).toEqual({});
    await A.fire("session_shutdown");
    const B = fakePi({ cwd: "/w/beta", sessionFile: file });
    await B.fire("session_start", {});
    expect(existsSync(nodePaths(home, "beta").sock)).toBe(false);
    expect(B.notices.some(([m]) => m.includes("已上线"))).toBe(false);
  });

  it("a name another session holds is refused before anything starts; a session without a file cannot be remembered", async () => {
    const a = join(home, "s-a.jsonl"), b = join(home, "s-b.jsonl");
    writeFileSync(a, ""); writeFileSync(b, "");
    const A = fakePi({ cwd: "/w/a", sessionFile: a });
    await A.fire("session_start", {});
    await mesh(A).handler("start delta", A.ctx);
    const B = fakePi({ cwd: "/w/b", sessionFile: b });
    await B.fire("session_start", {});
    await mesh(B).handler("start delta", B.ctx);
    const refusal = B.notices.pop()?.[0] ?? "";
    expect(refusal).toContain("已属于另一条会话");
    expect(B.statuses.at(-1)?.[1]).toContain("已属于另一条会话"); // the reason a host can show
    expect(refusal).toContain("s-a.jsonl");
    expect(existsSync(join(home, "nodes", "delta.sock"))).toBe(true); // A's socket, untouched
    expect(Object.keys(JSON.parse(readFileSync(join(home, "registrations.json"), "utf8")))).toEqual([a]);
    await A.fire("session_shutdown");

    const C = fakePi({ cwd: "/w/c", sessionFile: null }); // not saved yet
    await C.fire("session_start", {});
    await mesh(C).handler("start health", C.ctx);
    expect(C.notices.pop()?.[0]).toContain("还没有保存");
    expect(C.statuses.at(-1)?.[1]).toContain("还没有保存");
  });

  it("a directory's settings are no node switch; a registration of a session whose file is gone is dropped", async () => {
    const gone = join(home, "s-gone.jsonl");
    const A = fakePi({ cwd: "/w/alpha", sessionFile: join(home, "s-here.jsonl"), settings: { enabled: true, name: "alpha" } });
    writeFileSync(join(home, "registrations.json"), JSON.stringify({ [gone]: { name: "beta", at: "t" } }));
    writeFileSync(join(home, "s-here.jsonl"), "");
    await A.fire("session_start", {});
    expect(existsSync(nodePaths(home, "alpha").sock)).toBe(false); // settings alone: still a client
    expect(JSON.parse(readFileSync(join(home, "registrations.json"), "utf8"))).toEqual({}); // pruned: that file is gone
  });

  it("under pi-web a registered node reports itself alive (Symbol.for registry), and stops doing so when it goes down", async () => {
    const registered: Array<{ name: string; isActive(): boolean }> = [];
    let dropped = 0;
    (globalThis as unknown as Record<PropertyKey, unknown>)[LIVENESS] = {
      version: 1,
      register: (p: { name: string; isActive(): boolean }) => { registered.push(p); return () => { dropped++; }; },
      hasActiveProvider: () => registered.some((p) => p.isActive()),
    };
    try {
      const file = join(home, "s-live.jsonl");
      writeFileSync(file, "");
      const A = fakePi({ cwd: "/w/alpha", sessionFile: file });
      await A.fire("session_start", {});
      expect(registered).toHaveLength(0);
      await mesh(A).handler("start alpha", A.ctx);
      expect(registered).toHaveLength(1);
      expect(registered[0]).toMatchObject({ name: "pi-mesh" });
      expect(registered[0]?.isActive()).toBe(true);
      await mesh(A).handler("stop", A.ctx);
      expect(dropped).toBe(1);
      expect(registered[0]?.isActive()).toBe(false);
      await mesh(A).handler("start alpha", A.ctx);
      expect(registered).toHaveLength(2);
      await A.fire("session_shutdown");
      expect(dropped).toBe(2);
    } finally {
      delete (globalThis as unknown as Record<PropertyKey, unknown>)[LIVENESS];
    }
  });
});
