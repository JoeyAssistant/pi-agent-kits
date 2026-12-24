import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import modelSwitch from "../index.js";
import { isAllowed, needsConfirm, parseTarget, readSettings, ref, resolveTarget, usableModels, type ModelRef } from "../policy.js";

const catalog = [
  { provider: "zai-coding-cn", id: "glm-5.4" }, { provider: "zai-coding-cn", id: "glm-5.3" }, { provider: "zai-coding-cn", id: "glm-5.3-flash" },
  { provider: "minimax-cn", id: "MiniMax-M3" }, { provider: "minimax-cn", id: "MiniMax-M3.1-Flash" }, { provider: "minimax-cn", id: "MiniMax-M4" },
];
const find = (p: string, id: string) => catalog.find((m) => m.provider === p && m.id === id);

describe("policy", () => {
  it("parses provider/id and bare ids; rejects malformed input", () => {
    expect(parseTarget("minimax-cn/MiniMax-M4")).toEqual({ provider: "minimax-cn", id: "MiniMax-M4" });
    expect(parseTarget(" glm-5.3-flash ")).toEqual({ id: "glm-5.3-flash" });
    expect(parseTarget("a/b/c")).toEqual({ provider: "a", id: "b/c" });
    expect(parseTarget("/x")).toBeNull(); expect(parseTarget("x/")).toBeNull(); expect(parseTarget("")).toBeNull();
  });
  it("resolves exact refs, case-insensitive bare ids, and explains ambiguity/misses", () => {
    expect(resolveTarget("zai-coding-cn/glm-5.4", catalog, find)).toEqual({ ok: true, model: { provider: "zai-coding-cn", id: "glm-5.4" } });
    expect(resolveTarget("GLM-5.3-FLASH", catalog, find)).toMatchObject({ ok: true, model: { id: "glm-5.3-flash" } });
    expect(resolveTarget("minimax-cn/nope", catalog, find)).toMatchObject({ ok: false, error: expect.stringContaining("找不到模型 minimax-cn/nope") });
    expect(resolveTarget("mini", catalog, find)).toMatchObject({ ok: false, error: expect.stringContaining("不唯一") });
    expect(resolveTarget("zzz", catalog, find)).toMatchObject({ ok: false, error: expect.stringContaining("找不到模型") });
  });
  it("allowlist / confirm / settings parsing", () => {
    expect(isAllowed(catalog[0]!, undefined)).toBe(true);
    expect(isAllowed(catalog[0]!, ["ZAI-CODING-CN/GLM-5.4"])).toBe(true);
    expect(isAllowed(catalog[3]!, ["zai-coding-cn/glm-5.4"])).toBe(false);
    expect(needsConfirm(catalog[5]!, ["minimax-cn/MiniMax-M4"])).toBe(true);
    expect(readSettings({ allow: ["a/b", "bad", 3], confirm: ["c/d"] })).toEqual({ allow: ["a/b"], confirm: ["c/d"] });
    expect(readSettings("x")).toEqual({});
  });
  it("regression (#11): usableModels = the scope ∩ catalogue, or the whole catalogue without a scope", () => {
    const scope = [catalog[0]!, catalog[4]!];
    expect(usableModels(catalog, [])).toEqual(catalog);
    expect(usableModels(catalog, scope)).toEqual(scope);
    expect(usableModels(catalog, [{ provider: "zai-coding-cn", id: "GLM-5.4" }, { provider: "gone", id: "x" }])).toEqual([catalog[0]]); // case-insensitive; stale scope entries drop out
  });
});

describe("tool with fake pi", () => {
  let tools: Map<string, any>; let setModel: ReturnType<typeof vi.fn>; let sent: any[]; let notes: string[]; let settings: unknown; let current: any; let scope: Array<{ model: any }>;
  const ctx = () => ({ model: current, modelRegistry: { getAvailable: () => catalog, find }, scopedModels: scope, ui: { notify: (m: string) => notes.push(m) } });
  beforeEach(() => {
    tools = new Map(); setModel = vi.fn().mockImplementation(async (m: any) => { current = m; return true; }); sent = []; notes = []; settings = {}; current = { provider: "zai-coding-cn", id: "glm-5.4" }; scope = [];
    modelSwitch({ getSettings: () => settings, registerTool: (t: any) => tools.set(t.name, t), setModel, sendMessage: (m: any) => sent.push(m) } as any);
  });
  afterEach(() => vi.restoreAllMocks());
  const run = (model: string, reason = "测试") => tools.get("switch_model").execute("c", { model, reason }, undefined, undefined, ctx());

  it("switches by exact ref and by bare id, notifying and recording the switch", async () => {
    const r = await run("minimax-cn/MiniMax-M3.1-Flash", "任务简单，省额度");
    expect(setModel).toHaveBeenCalledWith({ provider: "minimax-cn", id: "MiniMax-M3.1-Flash" });
    expect(r.content[0].text).toContain("🔁 模型已切到 minimax-cn/MiniMax-M3.1-Flash（原因：任务简单，省额度）");
    expect(notes[0]).toContain("MiniMax-M3.1-Flash");
    expect(sent[0]).toMatchObject({ customType: "model-switch", details: { from: "zai-coding-cn/glm-5.4", to: "minimax-cn/MiniMax-M3.1-Flash" } });
    await run("glm-5.4", "回到主力");
    expect(setModel.mock.calls[1]![0]).toEqual({ provider: "zai-coding-cn", id: "glm-5.4" });
  });
  it("refuses: same model, unknown, ambiguous, not allowed, needs confirm, no credentials", async () => {
    current = { provider: "zai-coding-cn", id: "glm-5.4" };
    expect((await run("zai-coding-cn/glm-5.4")).content[0].text).toMatch(/已经是/);
    expect((await run("nope/x")).content[0].text).toMatch(/❌ 找不到模型/);
    expect((await run("mini")).content[0].text).toMatch(/❌ .*不唯一/);
    settings = { modelSwitch: { allow: ["zai-coding-cn/glm-5.4"] } };
    expect((await run("minimax-cn/MiniMax-M4")).content[0].text).toMatch(/不在允许范围/);
    settings = { modelSwitch: { confirm: ["minimax-cn/MiniMax-M4"] } };
    expect((await run("minimax-cn/MiniMax-M4")).content[0].text).toMatch(/需要用户确认/);
    settings = {};
    setModel.mockResolvedValueOnce(false);
    expect((await run("minimax-cn/MiniMax-M4")).content[0].text).toMatch(/未配置凭证/);
    expect(setModel).toHaveBeenCalledTimes(1);
  });
  it("regression (#11): with a model scope (--models / enabledModels) only scoped models are resolvable, like /model", async () => {
    scope = [{ model: catalog[0] }, { model: catalog[4] }]; // glm-5.4 · MiniMax-M3.1-Flash
    expect((await run("minimax-cn/MiniMax-M4")).content[0].text).toBe("❌ minimax-cn/MiniMax-M4 不在本会话的模型范围内（--models / enabledModels）。可用：zai-coding-cn/glm-5.4 · minimax-cn/MiniMax-M3.1-Flash");
    expect((await run("MiniMax-M4")).content[0].text).toMatch(/^❌ 找不到模型「MiniMax-M4」。可用：zai-coding-cn\/glm-5\.4 · minimax-cn\/MiniMax-M3\.1-Flash$/);
    expect((await run("nope/x")).content[0].text).toMatch(/❌ 找不到模型 nope\/x/); // not a real model: the plain error, not "out of scope"
    expect(setModel).not.toHaveBeenCalled();
    expect((await run("MiniMax-M3.1-Flash")).content[0].text).toMatch(/^🔁 模型已切到 minimax-cn\/MiniMax-M3\.1-Flash/);
    expect(setModel).toHaveBeenCalledTimes(1);
    expect(notes[0]).toContain("MiniMax-M3.1-Flash");
  });
  it("regression (#11): a scope that names nothing leaves nothing to switch to", async () => {
    scope = [{ model: { provider: "gone", id: "x" } }];
    expect((await run("minimax-cn/MiniMax-M4")).content[0].text).toMatch(/^❌ minimax-cn\/MiniMax-M4 不在本会话的模型范围内.*可用：$/);
    expect(setModel).not.toHaveBeenCalled();
  });
});
