/**
 * Integration: the real extension entry (node.ts) against a fake ExtensionAPI.
 * Two fake pi processes talk to each other through real Unix sockets — no LLM involved.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { registerMesh } from "../node.js";
import { nodePaths } from "../config.js";
import { cleanup, rawClient, tmpHome, waitFor } from "./helpers.js";

function fakePi(opts: { cwd: string; flag?: string; settings?: unknown; mode?: string }) {
  const handlers = new Map<string, Array<(e: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const flags = new Map<string, any>();
  const sent: Array<{ msg: any; opts: any }> = [];
  const notices: Array<[string, string | undefined]> = [];
  let activeTools = ["read", "bash", "edit", "write", "grep", "find", "ls", "peer_ask", "peer_tell", "peer_cancel", "peer_list"];
  const state = { idle: true, aborted: 0, branch: [] as any[] };
  const ctx = {
    cwd: opts.cwd, mode: opts.mode ?? "tui", model: { provider: "zai-coding-cn", id: "glm-5.3" },
    isIdle: () => state.idle, abort: () => { state.aborted++; state.idle = true; },
    sessionManager: { getBranch: () => state.branch },
    ui: { notify: (m: string, k?: string) => notices.push([m, k]), setStatus: () => {} },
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
  /** Simulate a run: the host would deliver the custom message, then settle with a final assistant text. */
  const settleWith = async (text: string, aborted = false) => {
    const custom = sent.filter((s) => s.msg.customType === "mesh-inbound").at(-1);
    await fire("before_agent_start", { messageType: "custom", message: custom?.msg, systemPrompt: "SYS" });
    state.idle = false;
    state.branch = [...state.branch, { message: { role: "assistant", content: [{ type: "text", text }] } }];
    state.idle = true;
    await fire("agent_settled", { type: "agent_settled", aborted });
  };
  return { pi, fire, tools, commands, flags, sent, notices, state, ctx, settleWith, get activeTools() { return activeTools; } };
}

const run = async (pi: ReturnType<typeof fakePi>, tool: string, args: Record<string, unknown>) => {
  const t = pi.tools.get(tool);
  expect(t, `tool ${tool} registered`).toBeTruthy();
  return t.execute("call", args, undefined, undefined, pi.ctx) as Promise<{ content: Array<{ type: string; text: string }> }>;
};
const textOf = (r: { content: Array<{ type: string; text: string }> }) => r.content.map((c) => c.text).join("\n");
const assistant = (text: string) => ({ message: { role: "assistant", content: [{ type: "text", text }] } });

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

  it("peer-originated run: custom message injected, tools narrowed then restored, peer system prompt appended", async () => {
    const B = fakePi({ cwd: "/w/alpha", flag: "alpha" });
    await B.fire("session_start");
    const before = B.activeTools;
    // human run → untouched
    expect(await B.fire("before_agent_start", { messageType: "user", prompt: "hi", systemPrompt: "SYS" })).toEqual([undefined]);
    expect(B.activeTools).toEqual(before);
    // peer ask arrives
    const p = nodePaths(home, "alpha");
    const c = await rawClient(p.sock, (await import("node:fs")).readFileSync(p.token, "utf8").trim());
    c.send({ type: "ask", id: "a1", message_id: "a1", from: "hub", text: "余额？" });
    expect(await c.next((m) => m.type === "receipt")).toMatchObject({ disposition: "started" });
    expect(B.sent).toHaveLength(1);
    expect(B.sent[0]!.msg).toMatchObject({ customType: "mesh-inbound", content: "[mesh from:hub] 余额？", details: { origin: "agent:hub", requestId: "a1", hop: 0, kind: "ask" } });
    expect(B.sent[0]!.opts).toEqual({ triggerTurn: true });
    const [res] = await B.fire("before_agent_start", { messageType: "custom", message: B.sent[0]!.msg, systemPrompt: "SYS" });
    expect(res.systemPrompt).toContain("SYS");
    expect(res.systemPrompt).toContain("<pi-mesh-peer from=\"hub\"");
    expect(B.activeTools).toEqual(["read", "grep", "find", "ls"]);
    B.state.branch = [{ message: { role: "user", content: [{ type: "text", text: "x" }] } }, assistant("87 万")];
    await B.fire("agent_settled", { type: "agent_settled", aborted: false });
    expect(await c.next((m) => m.type === "reply")).toMatchObject({ id: "a1", text: "87 万", status: "completed" });
    expect(B.activeTools).toEqual(before);
    c.close();
  });

  it("tool policy from settings: none → peer run has no tools; all → unchanged", async () => {
    const N = fakePi({ cwd: "/w/strict", flag: "strict", settings: { peerTools: "none" } });
    await N.fire("session_start");
    await N.fire("before_agent_start", { messageType: "custom", message: { customType: "mesh-inbound", details: { origin: "agent:x" } }, systemPrompt: "S" });
    expect(N.activeTools).toEqual([]);
    await N.fire("agent_settled", { aborted: false });
    const All = fakePi({ cwd: "/w/open", flag: "open", settings: { peerTools: "all" } });
    await All.fire("session_start");
    await All.fire("before_agent_start", { messageType: "custom", message: { customType: "mesh-inbound", details: { origin: "agent:x" } }, systemPrompt: "S" });
    expect(All.activeTools).toContain("bash");
  });

  it("abort: cancel from the peer aborts the run and the reply is canceled", async () => {
    const B = fakePi({ cwd: "/w/fin", flag: "fin" });
    await B.fire("session_start");
    const p = nodePaths(home, "fin");
    const c = await rawClient(p.sock, (await import("node:fs")).readFileSync(p.token, "utf8").trim());
    c.send({ type: "ask", id: "a1", message_id: "a1", from: "hub", text: "x" });
    await c.next((m) => m.type === "receipt");
    await B.fire("before_agent_start", { messageType: "custom", message: B.sent[0]!.msg, systemPrompt: "S" }); // the ask run begins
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

  it("late reply: a timed-out ask's answer is injected as [mesh late-reply] for the next turn", async () => {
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
    expect(late.opts).toEqual({ deliverAs: "nextTurn" });
    expect(A.notices.some(([m]) => m.includes("迟到回复"))).toBe(true);
    await B.fire("session_shutdown"); await A.fire("session_shutdown");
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

  it("error copy: asking an unknown peer tells the user how to fix it", async () => {
    const A = fakePi({ cwd: "/w/hub" });
    await A.fire("session_start");
    const r = await run(A, "peer_ask", { peer: "nobody", text: "x" });
    expect(textOf(r)).toMatch(/unknown_peer/);
    expect(textOf(r)).toMatch(/\/mesh status/);
  });
});
