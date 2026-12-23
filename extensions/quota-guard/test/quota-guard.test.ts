import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import quotaGuard from "../index.js";
import { fetchGlmQuota, loadApiKey } from "../quota.js";
import { DEFAULT_RULES, parseGlmQuota, readSettings, remainingFor, resolveRules, shouldSwitch } from "../policy.js";

const sample = {
  code: 200, msg: "操作成功", success: true,
  data: { level: "pro", limits: [
    { type: "TIME_LIMIT", unit: 5, number: 1, usage: 1000, currentValue: 31, remaining: 969, percentage: 3, nextResetTime: 1800410423998, usageDetails: [{ modelCode: "search-prime", usage: 11 }] },
    { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 59, nextResetTime: 1798048059455 },
    { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 80, nextResetTime: 1798164023984 },
  ] },
};

describe("policy", () => {
  it("parses the GLM quota into normalized limits", () => {
    const r = parseGlmQuota(sample, 123);
    expect(r.level).toBe("pro");
    expect(r.fetchedAt).toBe(123);
    expect(r.limits.map((l) => [l.kind, l.window])).toEqual([["tools", "monthly"], ["tokens", "window5h"], ["tokens", "weekly"]]);
    expect(r.limits[2]).toMatchObject({ usedPct: 80, remainingPct: 20 });
    expect(r.limits[0]).toMatchObject({ total: 1000, used: 31, remaining: 969 });
  });

  it("defaults to Bob's policy: GLM weekly ≤ 20% → MiniMax-M4", () => {
    expect(DEFAULT_RULES).toEqual([{ provider: "zai-coding-cn", limit: "weekly", threshold: 20, switchTo: { provider: "minimax-cn", model: "MiniMax-M4" } }]);
    expect(resolveRules(readSettings(null))).toEqual(DEFAULT_RULES);
    expect(resolveRules(readSettings({ rules: "nope" }))).toEqual(DEFAULT_RULES);
  });

  it("user rules override the matching default and keep unspecified fields", () => {
    const rules = resolveRules(readSettings({ rules: [{ threshold: 35 }] }));
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ threshold: 35, limit: "weekly", switchTo: { provider: "minimax-cn", model: "MiniMax-M4" } });
    const two = resolveRules(readSettings({ rules: [{ provider: "zai-coding-cn", limit: "window5h", threshold: 10, switchTo: { model: "MiniMax-M3" } }] }));
    expect(two).toHaveLength(2);
    expect(two.find((r) => r.limit === "window5h")).toMatchObject({ threshold: 10, switchTo: { provider: "minimax-cn", model: "MiniMax-M3" } });
  });

  it("switches when remaining ≤ threshold; picks the watched limit", () => {
    const rule = DEFAULT_RULES[0]!;
    expect(shouldSwitch(rule, 20)).toBe(true);
    expect(shouldSwitch(rule, 21)).toBe(false);
    const limits = parseGlmQuota(sample).limits;
    expect(remainingFor(limits, rule)).toBe(20);
    expect(remainingFor(limits, { ...rule, limit: "window5h" })).toBe(41);
    expect(remainingFor(limits, { ...rule, limit: "monthly" })).toBeNull();
  });

  it("readSettings keeps only well-typed fields", () => {
    expect(readSettings({ enabled: false, cacheTtlSec: 5, rules: [{ threshold: 1 }, null, 3] })).toEqual({ enabled: false, cacheTtlSec: 5, rules: [{ threshold: 1 }] });
  });
});

describe("quota I/O", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync("/tmp/quota-guard-test-"); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("reads the key from env first, then from auth.json; never throws", () => {
    writeFileSync(`${dir}/auth.json`, JSON.stringify({ "zai-coding-cn": { type: "api_key", key: "file-key" } }));
    expect(loadApiKey("ZHIPU_API_KEY", "zai-coding-cn", { PI_CODING_AGENT_DIR: dir })).toBe("file-key");
    expect(loadApiKey("ZHIPU_API_KEY", "zai-coding-cn", { PI_CODING_AGENT_DIR: dir, ZHIPU_API_KEY: "env-key" })).toBe("env-key");
    writeFileSync(`${dir}/auth.json`, "not json");
    expect(loadApiKey("ZHIPU_API_KEY", "zai-coding-cn", { PI_CODING_AGENT_DIR: dir })).toBeUndefined();
  });

  it("fetchGlmQuota: success, HTTP error, success=false, timeout", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => sample });
      expect((await fetchGlmQuota("k")).limits).toHaveLength(3);
      expect((fetchMock.mock.calls[0]![1] as RequestInit).headers).toMatchObject({ Authorization: "k" });

      fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
      await expect(fetchGlmQuota("k")).rejects.toThrow("HTTP 500");

      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: false, msg: "bad key" }) });
      await expect(fetchGlmQuota("k")).rejects.toThrow("bad key");

      fetchMock.mockImplementationOnce((_u: string, init: RequestInit) => new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(new Error("aborted")))));
      await expect(fetchGlmQuota("k", 30)).rejects.toThrow();
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("extension (fake pi)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let handlers: Record<string, Array<(e: any, ctx: any) => any>>;
  let setModel: ReturnType<typeof vi.fn>;
  let sent: any[];
  let notes: Array<[string, string | undefined]>;
  let settings: unknown;
  let current: { provider: string; id: string };
  let registry: Record<string, { provider: string; id: string } | undefined>;
  let ctx: any;

  beforeEach(() => {
    process.env.ZHIPU_API_KEY = "test-key";
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    handlers = {}; setModel = vi.fn().mockResolvedValue(true); sent = []; notes = []; settings = {};
    current = { provider: "zai-coding-cn", id: "glm-5.4" };
    registry = { "minimax-cn/MiniMax-M4": { provider: "minimax-cn", id: "MiniMax-M4" } };
    ctx = { model: current, modelRegistry: { find: (p: string, id: string) => registry[`${p}/${id}`] }, ui: { notify: (m: string, k?: string) => notes.push([m, k]) } };
    const pi: any = {
      getSettings: () => settings,
      on: (ev: string, h: any) => { (handlers[ev] ??= []).push(h); },
      setModel, sendMessage: (m: any, o: any) => sent.push({ m, o }),
    };
    quotaGuard(pi);
  });
  afterEach(() => { delete process.env.ZHIPU_API_KEY; vi.unstubAllGlobals(); });

  const quotaWith = (weeklyUsedPct: number) => ({ ok: true, status: 200, json: async () => ({ ...sample, data: { ...sample.data, limits: sample.data.limits.map((l) => (l.unit === 6 ? { ...l, percentage: weeklyUsedPct } : l)) } }) });
  const start = () => Promise.all((handlers.before_agent_start ?? []).map((h) => h({ messageType: "user" }, ctx)));

  it("does nothing while the weekly limit is above the threshold", async () => {
    fetchMock.mockResolvedValueOnce(quotaWith(55)); // 45% left
    await start();
    expect(setModel).not.toHaveBeenCalled();
    expect(notes).toHaveLength(0);
  });

  it("switches to MiniMax-M4 when the weekly limit is at or below 20%", async () => {
    fetchMock.mockResolvedValueOnce(quotaWith(80)); // 20% left
    await start();
    expect(setModel).toHaveBeenCalledTimes(1);
    expect(setModel.mock.calls[0]![0]).toMatchObject({ provider: "minimax-cn", id: "MiniMax-M4" });
    expect(notes[0]![1]).toBe("warning");
    expect(notes[0]![0]).toMatch(/周限额只剩 20%/);
    expect(sent[0].m).toMatchObject({ customType: "quota-guard", details: { remaining: 20 } });
  });

  it("caches the report for the TTL so every run does not refetch", async () => {
    fetchMock.mockResolvedValue(quotaWith(50));
    await start(); await start(); await start();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("skips silently when the quota fetch fails", async () => {
    fetchMock.mockRejectedValueOnce(new Error("network down"));
    await start();
    expect(setModel).not.toHaveBeenCalled();
    expect(notes).toHaveLength(0);
  });

  it("never checks or switches while the session is already on the fallback provider", async () => {
    ctx.model = { provider: "minimax-cn", id: "MiniMax-M4" };
    await start();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("respects enabled:false and honors a user override of the threshold", async () => {
    settings = { quotaGuard: { enabled: false } };
    await start();
    expect(fetchMock).not.toHaveBeenCalled();
    settings = { quotaGuard: { rules: [{ threshold: 40 }] } };
    fetchMock.mockResolvedValueOnce(quotaWith(65)); // 35% left ≤ 40
    await start();
    expect(setModel).toHaveBeenCalledTimes(1);
  });

  it("reports clearly when the fallback model is unknown or lacks credentials", async () => {
    registry = {};
    fetchMock.mockResolvedValueOnce(quotaWith(85));
    await start();
    expect(setModel).not.toHaveBeenCalled();
    expect(notes[0]![1]).toBe("error");
    expect(notes[0]![0]).toMatch(/找不到备胎/);

    registry = { "minimax-cn/MiniMax-M4": { provider: "minimax-cn", id: "MiniMax-M4" } };
    setModel.mockResolvedValueOnce(false);
    fetchMock.mockResolvedValueOnce(quotaWith(85));
    await start();
    expect(notes[1]![0]).toMatch(/未配置凭证/);
  });
});
