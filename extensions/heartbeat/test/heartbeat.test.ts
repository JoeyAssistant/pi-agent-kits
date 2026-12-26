import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import heartbeat, { isJob, msUntilNext, parseAt, parseModel, readSettings } from "../index.js";

describe("schedule math", () => {
  it("parses HH:MM and rejects malformed times", () => {
    expect(parseAt("07:30")).toBe(450);
    expect(parseAt("7:05")).toBe(425);
    expect(parseAt("24:00")).toBeNull();
    expect(parseAt("07:60")).toBeNull();
    expect(parseAt("abc")).toBeNull();
  });
  it("next occurrence: later today, else tomorrow; respects weekdays", () => {
    const wed = new Date(2026, 11, 23, 7, 0, 0); // Wed
    expect(msUntilNext("07:30", [], wed)).toBe(30 * 60_000);
    expect(msUntilNext("07:00", [], wed)).toBe(24 * 60 * 60_000); // already passed → tomorrow
    expect(msUntilNext("07:30", [4], wed)).toBe(24 * 60 * 60_000 + 30 * 60_000); // Thu only
    const sat = new Date(2026, 11, 26, 8, 0, 0);
    expect(msUntilNext("09:00", [1], sat)).toBe(2 * 86_400_000 + 60 * 60_000); // Sat → Mon 09:00
  });
  it("settings + job validation", () => {
    expect(isJob({ name: "brief", at: "07:30", prompt: "x" })).toBe(true);
    expect(isJob({ name: "brief", at: "7:30", prompt: "" })).toBe(false);
    expect(readSettings({ enabled: false, retryMinutes: 3, jobs: [{ name: "a", at: "01:00", prompt: "p" }, { bad: 1 }] })).toEqual({ enabled: false, retryMinutes: 3, jobs: [{ name: "a", at: "01:00", prompt: "p" }] });
    expect(readSettings(null)).toEqual({});
    expect(parseModel("minimax-cn/MiniMax-M3")).toEqual({ provider: "minimax-cn", id: "MiniMax-M3" });
    expect(parseModel("nope")).toBeNull();
  });
});

describe("extension with fake pi", () => {
  let handlers: Record<string, Function[]>; let tools: Map<string, any>; let commands: Map<string, any>; let setModel: ReturnType<typeof vi.fn>; let sent: any[]; let settings: unknown; let current: any;
  const full = (m: any) => ({ ...m, name: m.id, input: ["text"], reasoning: true });
  const registry = { find: (p: string, id: string) => ({ provider: p, id, name: id, input: ["text"], reasoning: true }) };
  const emit = async (ev: string, payload: any = {}) => { for (const h of handlers[ev] ?? []) await h(payload, { isIdle: () => true, model: current, modelRegistry: registry }); };
  beforeEach(() => {
    handlers = {}; tools = new Map(); commands = new Map(); sent = []; settings = {}; current = full({ provider: "zai-coding-cn", id: "glm-5.4" });
    setModel = vi.fn().mockImplementation(async (m: any) => { current = m; return true; });
    heartbeat({
      on: (ev: string, h: Function) => { (handlers[ev] ??= []).push(h); },
      registerTool: (t: any) => tools.set(t.name, t), registerCommand: (n: string, c: any) => commands.set(n, c),
      getSettings: () => settings, setModel, sendMessage: (m: any, o: any) => sent.push({ m, o }),
    } as any);
  });
  afterEach(() => vi.useRealTimers());

  it("idle job: switches to the job model, triggers a run, restores the session model on settle", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 24, 7, 29, 50));
    settings = { heartbeat: { jobs: [{ name: "brief", at: "07:30", prompt: "生成晨报", model: "zai-coding-cn/glm-5.3-flash" }] } };
    await emit("session_start");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(setModel).toHaveBeenCalledWith(expect.objectContaining({ provider: "zai-coding-cn", id: "glm-5.3-flash", input: ["text"] }));
    expect(sent[0].m).toMatchObject({ customType: "heartbeat", content: "生成晨报", details: { origin: "agent:heartbeat", job: "brief" } });
    expect(sent[0].o).toEqual({ triggerTurn: true });
    await emit("agent_settled");
    expect(setModel).toHaveBeenLastCalledWith(expect.objectContaining({ provider: "zai-coding-cn", id: "glm-5.4", input: ["text"] }));
  });
  it("busy at fire time: retries after retryMinutes and then runs; disabled → nothing scheduled", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 24, 7, 29, 50));
    settings = { heartbeat: { retryMinutes: 1, jobs: [{ name: "brief", at: "07:30", prompt: "p" }] } };
    await emit("session_start");
    (handlers["agent_settled"] ?? []) && ((handlers as any)._x = 0);
    // make the first check busy
    const busyCtx = { isIdle: () => false, model: current, modelRegistry: registry };
    for (const h of handlers["session_start"] ?? []) await h({}, busyCtx);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(0); // still busy ctx
    for (const h of handlers["session_start"] ?? []) await h({}, { isIdle: () => true, model: current, modelRegistry: registry });
    await emit("agent_settled");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(1);
    settings = { heartbeat: { enabled: false, jobs: [{ name: "brief", at: "07:30", prompt: "p" }] } };
    sent.length = 0;
    for (const h of handlers["session_shutdown"] ?? []) await h({});
    await emit("session_start");
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(sent).toHaveLength(0);
  });
  it("/heartbeat command lists next runs and can trigger a job by name", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 24, 7, 0, 0));
    settings = { heartbeat: { jobs: [{ name: "brief", at: "07:30", prompt: "p" }] } };
    const cmd = commands.get("heartbeat");
    const said: string[] = [];
    const cctx = { isIdle: () => true, ui: { notify: (m: string) => said.push(m) } };
    await cmd.handler("", cctx);
    expect(said[0]).toContain("brief: 07:30 → 30 分钟后");
    await emit("session_start");
    await cmd.handler("run brief", cctx);
    expect(sent[0].m.details.job).toBe("brief");
    await cmd.handler("run nope", cctx);
    expect(said.at(-1)).toContain("没有名为");
    expect((await tools.get("heartbeat_next").execute("c", {}, undefined, undefined, {})).content[0].text).toContain("brief 07:30");
  });
});

describe("job scoping", () => {
  it("prefers <cwd>/.pi/heartbeat.json over global settings", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 24, 7, 29, 50));
    const handlers: Record<string, Function[]> = {}; const sent: any[] = [];
    const dir = mkdtempSync(join(tmpdir(), "hb-")); mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(join(dir, ".pi", "heartbeat.json"), JSON.stringify({ jobs: [{ name: "repo-job", at: "07:30", prompt: "repo" }] }));
    heartbeat({
      on: (ev: string, h: Function) => { (handlers[ev] ??= []).push(h); },
      registerTool: () => {}, registerCommand: () => {},
      getSettings: () => ({ heartbeat: { jobs: [{ name: "global-job", at: "07:30", prompt: "global" }] } }),
      setModel: async () => true, sendMessage: (m: any) => sent.push(m),
    } as any);
    await handlers["session_start"]![0]!({}, { isIdle: () => true, cwd: dir, model: { provider: "x", id: "y" } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent[0].details.job).toBe("repo-job");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("catch-up after sleep", () => {
  it("fires a job whose slot already passed today (machine was asleep)", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 24, 9, 0, 0)); // 09:00, 07:30 already passed
    const handlers: Record<string, Function[]> = {}; const sent: any[] = [];
    const dir = mkdtempSync(join(tmpdir(), "hb-cu-"));
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(join(dir, ".pi", "heartbeat.json"), JSON.stringify({ jobs: [{ name: "brief", at: "07:30", prompt: "p" }] }));
    process.env.PI_CODING_AGENT_DIR = dir; // state file lives here → fresh, nothing ran today
    heartbeat({
      on: (ev: string, h: Function) => { (handlers[ev] ??= []).push(h); },
      registerTool: () => {}, registerCommand: () => {},
      getSettings: () => ({}), setModel: async () => true, sendMessage: (m: any) => sent.push(m),
    } as any);
    await handlers["session_start"]![0]!({}, { isIdle: () => true, cwd: dir, model: { provider: "x", id: "y" } });
    expect(sent).toHaveLength(1);
    expect(sent[0].content).toBe("p");
    // and it must not fire again on the next session_start (already ran today)
    sent.length = 0;
    await handlers["session_start"]![0]!({}, { isIdle: () => true, cwd: dir, model: { provider: "x", id: "y" } });
    expect(sent).toHaveLength(0);
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PI_CODING_AGENT_DIR;
  });
});
