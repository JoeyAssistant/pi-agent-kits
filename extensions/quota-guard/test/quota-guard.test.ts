import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import quotaGuard from "../index.js";
import { fetchGlmQuota, fetchMiniMaxRemains, loadApiKey, MINIMAX_REMAINS_URL, type QuotaFetcher } from "../quota.js";
import {
  DEFAULT_FALLBACK_MIN_REMAINING, DEFAULT_RULES, isSupported, minRemaining, parseGlmQuota, parseMiniMaxRemains, readSettings, remainingFor, resolveRules, shouldSwitch,
} from "../policy.js";

const sample = {
  code: 200, msg: "操作成功", success: true,
  data: { level: "pro", limits: [
    { type: "TIME_LIMIT", unit: 5, number: 1, usage: 1000, currentValue: 31, remaining: 969, percentage: 3, nextResetTime: 1800410423998, usageDetails: [{ modelCode: "search-prime", usage: 11 }] },
    { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 59, nextResetTime: 1798048059455 },
    { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 80, nextResetTime: 1798164023984 },
  ] },
};
const minimaxSample = {
  base_resp: { status_code: 0, status_msg: "" },
  model_remains: [
    { model_name: "general", current_interval_remaining_percent: 12, current_weekly_remaining_percent: 40, end_time: 1798048059455, weekly_end_time: 1798164023984 },
    { model_name: "video", current_interval_remaining_percent: 0, current_weekly_remaining_percent: 0 },
  ],
};
/** GLM report with the weekly limit at `weeklyUsedPct` (5h window untouched: 41% left). */
const glmReport = (weeklyUsedPct: number) => parseGlmQuota({ ...sample, data: { ...sample.data, limits: sample.data.limits.map((l) => (l.unit === 6 ? { ...l, percentage: weeklyUsedPct } : l)) } });
/** MiniMax report: `weekly` / `interval` percent left on the text plan. */
const mmReport = (weekly: number, interval = 100) => parseMiniMaxRemains({ ...minimaxSample, model_remains: [{ ...minimaxSample.model_remains[0], current_interval_remaining_percent: interval, current_weekly_remaining_percent: weekly }] });

describe("policy", () => {
  it("parses the GLM quota into normalized limits", () => {
    const r = parseGlmQuota(sample, 123);
    expect(r.level).toBe("pro");
    expect(r.fetchedAt).toBe(123);
    expect(r.limits.map((l) => [l.kind, l.window])).toEqual([["tools", "monthly"], ["tokens", "window5h"], ["tokens", "weekly"]]);
    expect(r.limits[2]).toMatchObject({ usedPct: 80, remainingPct: 20 });
    expect(r.limits[0]).toMatchObject({ total: 1000, used: 31, remaining: 969 });
  });

  it("regression (#10): parses the MiniMax remains into the same shape — only the `general` text plan counts", () => {
    const r = parseMiniMaxRemains(minimaxSample, 7);
    expect(r.fetchedAt).toBe(7);
    expect(r.limits.map((l) => [l.window, l.remainingPct])).toEqual([["window5h", 12], ["weekly", 40]]); // video (0%) is a separate pool: ignored
    expect(r.limits[1]).toMatchObject({ usedPct: 60, nextResetTime: 1798164023984 });
    expect(parseMiniMaxRemains({ base_resp: { status_code: 0 } }).limits).toEqual([]); // no general plan → nothing to judge by
    expect(parseMiniMaxRemains(null).limits).toEqual([]);
  });

  it("minRemaining: the lowest percentage across the token limits; null without any", () => {
    expect(minRemaining(parseMiniMaxRemains(minimaxSample).limits)).toBe(12);
    expect(minRemaining(glmReport(80).limits)).toBe(20);
    expect(minRemaining([{ kind: "tools", window: "monthly", total: 1, used: 1, remaining: 0 }])).toBeNull();
    expect(minRemaining([])).toBeNull();
  });

  it("defaults to the standard policy: GLM weekly ≤ 20% → MiniMax-M4", () => {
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

  it("regression (#10): a rule needs a quota source on both sides", () => {
    const known = ["zai-coding-cn", "minimax-cn"];
    expect(isSupported(DEFAULT_RULES[0]!, known)).toBe(true);
    expect(isSupported({ provider: "foo", limit: "weekly", threshold: 1, switchTo: { provider: "minimax-cn", model: "x" } }, known)).toBe(false);
    expect(isSupported({ provider: "zai-coding-cn", limit: "weekly", threshold: 1, switchTo: { provider: "bar", model: "x" } }, known)).toBe(false);
  });

  it("readSettings keeps only well-typed fields", () => {
    expect(readSettings({ enabled: false, cacheTtlSec: 5, fallbackMinRemaining: 12, rules: [{ threshold: 1 }, null, 3] })).toEqual({ enabled: false, cacheTtlSec: 5, fallbackMinRemaining: 12, rules: [{ threshold: 1 }] });
    expect(readSettings({ cacheTtlSec: Infinity, fallbackMinRemaining: 101 })).toEqual({});
    expect(readSettings({ fallbackMinRemaining: -1 })).toEqual({});
    expect(DEFAULT_FALLBACK_MIN_REMAINING).toBe(5);
  });
});

describe("quota I/O", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync("/tmp/quota-guard-test-"); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("reads the key from env first, then from auth.json; never throws", () => {
    writeFileSync(`${dir}/auth.json`, JSON.stringify({ "zai-coding-cn": { type: "api_key", key: "file-key" }, "minimax-cn": { type: "api_key", key: "mm-key" } }));
    expect(loadApiKey("ZHIPU_API_KEY", "zai-coding-cn", { PI_CODING_AGENT_DIR: dir })).toBe("file-key");
    expect(loadApiKey("ZHIPU_API_KEY", "zai-coding-cn", { PI_CODING_AGENT_DIR: dir, ZHIPU_API_KEY: "env-key" })).toBe("env-key"); // privacy-guard: allow
    expect(loadApiKey("MINIMAX_API_KEY", "minimax-cn", { PI_CODING_AGENT_DIR: dir })).toBe("mm-key");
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

  it("regression (#10): fetchMiniMaxRemains: Bearer auth, success, HTTP error, base_resp error, timeout", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => minimaxSample });
      expect((await fetchMiniMaxRemains("k")).limits.map((l) => l.remainingPct)).toEqual([12, 40]);
      const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      expect(url).toBe(MINIMAX_REMAINS_URL);
      expect(init.headers).toMatchObject({ Authorization: "Bearer k" });

      fetchMock.mockResolvedValueOnce({ ok: false, status: 429, json: async () => ({}) });
      await expect(fetchMiniMaxRemains("k")).rejects.toThrow("HTTP 429");

      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ base_resp: { status_code: 1004, status_msg: "login failed" } }) });
      await expect(fetchMiniMaxRemains("k")).rejects.toThrow("login failed");

      fetchMock.mockImplementationOnce((_u: string, init: RequestInit) => new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(new Error("aborted")))));
      await expect(fetchMiniMaxRemains("k", 30)).rejects.toThrow();
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("extension (fake pi, injected fetchers — no network, no real key)", () => {
  let handlers: Record<string, Array<(e: any, ctx: any) => any>>;
  let glm: ReturnType<typeof vi.fn>; let mm: ReturnType<typeof vi.fn>;
  let loadKey: ReturnType<typeof vi.fn>;
  let setModel: ReturnType<typeof vi.fn>;
  let sent: any[];
  let notes: Array<[string, string | undefined]>;
  let settings: unknown;
  let current: { provider: string; id: string };
  let registry: Record<string, { provider: string; id: string } | undefined>;
  let ctx: any;

  const GLM = { provider: "zai-coding-cn", id: "glm-5.4" };
  const M4 = { provider: "minimax-cn", id: "MiniMax-M4" };
  const fetchers = (): Record<string, QuotaFetcher> => ({ "zai-coding-cn": glm, "minimax-cn": mm });

  beforeEach(() => {
    handlers = {}; glm = vi.fn(); mm = vi.fn(); loadKey = vi.fn().mockReturnValue("test-key");
    setModel = vi.fn().mockResolvedValue(true); sent = []; notes = []; settings = {};
    current = { ...GLM };
    registry = { "minimax-cn/MiniMax-M4": M4, "zai-coding-cn/glm-5.4": GLM };
    ctx = { model: current, modelRegistry: { find: (p: string, id: string) => registry[`${p}/${id}`] }, ui: { notify: (m: string, k?: string) => notes.push([m, k]) } };
    const pi: any = {
      getSettings: () => settings,
      on: (ev: string, h: any) => { (handlers[ev] ??= []).push(h); },
      setModel, sendMessage: (m: any, o: any) => sent.push({ m, o }),
    };
    quotaGuard(pi, { fetchers: fetchers(), loadKey });
  });
  afterEach(() => vi.restoreAllMocks());

  const start = () => Promise.all((handlers.before_agent_start ?? []).map((h) => h({ messageType: "user" }, ctx)));
  const lastNote = () => notes.at(-1)!;

  it("does nothing while the weekly limit is above the threshold", async () => {
    glm.mockResolvedValueOnce(glmReport(55)); // 45% left
    await start();
    expect(setModel).not.toHaveBeenCalled();
    expect(notes).toHaveLength(0);
    expect(mm).not.toHaveBeenCalled(); // the fallback is only consulted once a switch is on the table
    expect(loadKey).toHaveBeenCalledWith("zai-coding-cn");
  });

  it("regression (P0): switches to MiniMax-M4 when the weekly limit is at or below 20% and the fallback has room", async () => {
    glm.mockResolvedValueOnce(glmReport(80)); // 20% left
    mm.mockResolvedValueOnce(mmReport(40, 12)); // 12% in the 5h window, 40% weekly: min 12 > 5
    await start();
    expect(setModel).toHaveBeenCalledTimes(1);
    expect(setModel.mock.calls[0]![0]).toMatchObject({ provider: "minimax-cn", id: "MiniMax-M4" });
    expect(loadKey).toHaveBeenCalledWith("minimax-cn");
    expect(notes[0]![1]).toBe("warning");
    expect(notes[0]![0]).toMatch(/周限额只剩 20%/);
    expect(sent[0].m).toMatchObject({ customType: "quota-guard", details: { remaining: 20 } });
    expect(sent[0].m.details.reason).toBeUndefined();
  });

  it("regression (P0): does not switch when the fallback itself is nearly exhausted (fallback_low)", async () => {
    glm.mockResolvedValueOnce(glmReport(80));
    mm.mockResolvedValueOnce(mmReport(3, 80)); // weekly 3% ≤ 5
    await start();
    expect(setModel).not.toHaveBeenCalled();
    expect(notes).toHaveLength(1);
    expect(lastNote()[1]).toBe("error");
    expect(lastNote()[0]).toMatch(/两边都紧.*只剩 20%.*也只剩 3%.*不切换/);
    expect(sent[0].m).toMatchObject({ customType: "quota-guard", details: { reason: "fallback_low", remaining: 20, fallbackRemaining: 3, fallbackFloor: 5, to: "minimax-cn/MiniMax-M4" } });
    expect(current).toEqual(GLM); // the session stays on the primary
  });

  it("regression (P0): the fallback's short window counts too, and fallbackMinRemaining is configurable", async () => {
    settings = { quotaGuard: { cacheTtlSec: 0, fallbackMinRemaining: 15 } }; // every run refetches; the floor is raised after the first check
    glm.mockResolvedValue(glmReport(80));
    mm.mockResolvedValueOnce(mmReport(90, 4)); // weekly fine, 5h window 4% ≤ default 5
    await start();
    expect(setModel).not.toHaveBeenCalled();
    expect(lastNote()[0]).toMatch(/也只剩 4%/);

    mm.mockResolvedValueOnce(mmReport(40, 12)); // min 12: above the default, below the configured 15
    await start();
    expect(setModel).not.toHaveBeenCalled();
    expect(sent.at(-1)!.m.details).toMatchObject({ reason: "fallback_low", fallbackRemaining: 12, fallbackFloor: 15 });
  });

  it("regression (P0): does not switch when the fallback's quota cannot be read (fallback_unknown)", async () => {
    settings = { quotaGuard: { cacheTtlSec: 0 } }; // three variants in a row, each must fetch afresh
    glm.mockResolvedValue(glmReport(85));
    mm.mockRejectedValueOnce(new Error("HTTP 429"));
    await start();
    expect(setModel).not.toHaveBeenCalled();
    expect(lastNote()[1]).toBe("error");
    expect(lastNote()[0]).toMatch(/额度查不到（接口请求失败），不切换/);
    expect(sent[0].m).toMatchObject({ customType: "quota-guard", details: { reason: "fallback_unknown", remaining: 15, fallbackRemaining: null } });

    // a report without the text plan, or no key at all, is just as unknown
    mm.mockResolvedValueOnce(parseMiniMaxRemains({ base_resp: { status_code: 0 } }));
    await start();
    expect(setModel).not.toHaveBeenCalled();
    expect(lastNote()[0]).toMatch(/额度查不到（接口没有返回额度）/);
    loadKey.mockImplementation((p: string) => (p === "minimax-cn" ? undefined : "test-key"));
    await start();
    expect(lastNote()[0]).toMatch(/额度查不到（没有配置 key）/);
    expect(sent.filter((s) => s.m.details.reason === "fallback_unknown")).toHaveLength(3);
  });

  it("regression (P0): the not-switching notice appears once per TTL, not on every run", async () => {
    glm.mockResolvedValue(glmReport(80)); mm.mockResolvedValue(mmReport(3));
    await start(); await start(); await start();
    expect(notes).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(glm).toHaveBeenCalledTimes(1); expect(mm).toHaveBeenCalledTimes(1); // both reports cached
    settings = { quotaGuard: { cacheTtlSec: 0 } }; // TTL over → re-checked, and the user is reminded again
    await start();
    expect(notes).toHaveLength(2);
  });

  it("regression (P0): a fallback sitting at its own switch threshold is not jumped to (no ping-pong)", async () => {
    settings = { quotaGuard: { rules: [{ provider: "minimax-cn", limit: "weekly", threshold: 30, switchTo: { provider: "zai-coding-cn", model: "glm-5.4" } }] } };
    glm.mockResolvedValue(glmReport(85)); mm.mockResolvedValue(mmReport(25, 60)); // 25% > 5 but ≤ MiniMax's own 30% rule
    await start();
    expect(setModel).not.toHaveBeenCalled();
    expect(sent[0].m.details).toMatchObject({ reason: "fallback_low", fallbackRemaining: 25, fallbackFloor: 30 });
  });

  it("regression (#9): a failed fetch is remembered for the TTL — the next run does not stall again — then retried", async () => {
    glm.mockRejectedValueOnce(new Error("network down"));
    await start();
    expect(setModel).not.toHaveBeenCalled();
    expect(notes).toHaveLength(0);
    await start(); await start();
    expect(glm).toHaveBeenCalledTimes(1);

    settings = { quotaGuard: { cacheTtlSec: 0 } };
    glm.mockResolvedValueOnce(glmReport(80)); mm.mockResolvedValueOnce(mmReport(40));
    await start();
    expect(glm).toHaveBeenCalledTimes(2);
    expect(setModel).toHaveBeenCalledTimes(1);
  });

  it("caches the report for the TTL so every run does not refetch", async () => {
    glm.mockResolvedValue(glmReport(50));
    await start(); await start(); await start();
    expect(glm).toHaveBeenCalledTimes(1);
  });

  it("never checks or switches while the session is on the fallback provider (which has no rule of its own)", async () => {
    ctx.model = { ...M4 };
    glm.mockResolvedValue(glmReport(80));
    await start();
    expect(glm).not.toHaveBeenCalled();
    expect(mm).not.toHaveBeenCalled();
  });

  it("regression (#10): a rule on MiniMax reads MiniMax's own numbers and switches back to GLM", async () => {
    settings = { quotaGuard: { rules: [{ provider: "minimax-cn", limit: "window5h", threshold: 10, switchTo: { provider: "zai-coding-cn", model: "glm-5.4" } }] } };
    ctx.model = { ...M4 };
    mm.mockResolvedValueOnce(mmReport(70, 8)); // 5h window 8% ≤ 10 → switch
    glm.mockResolvedValueOnce(glmReport(45)); // fallback check on GLM: min(55, 41) = 41 > 20
    await start();
    expect(setModel).toHaveBeenCalledTimes(1);
    expect(setModel.mock.calls[0]![0]).toEqual(GLM);
    expect(notes[0]![0]).toMatch(/minimax-cn 的5 小时窗口只剩 8%（阈值 10%），已切到 zai-coding-cn\/glm-5.4/);
    expect(sent[0].m.details).toMatchObject({ remaining: 8, rule: "minimax-cn/window5h" });
  });

  it("regression (#10): a rule naming a provider without a quota source is ignored, with one notice", async () => {
    settings = { quotaGuard: { rules: [{ provider: "zai-coding-cn", limit: "monthly", threshold: 99, switchTo: { provider: "openai", model: "gpt" } }, { provider: "foo", limit: "weekly", threshold: 1, switchTo: { provider: "minimax-cn", model: "x" } }] } };
    glm.mockResolvedValue(glmReport(80)); mm.mockResolvedValue(mmReport(40));
    await start(); await start();
    // the two usable rules still work; the two unusable ones are reported once each
    expect(setModel).toHaveBeenCalledTimes(2);
    const ignores = notes.filter(([m]) => /已忽略/.test(m));
    expect(ignores).toHaveLength(2);
    expect(ignores[0]![0]).toMatch(/zai-coding-cn\/monthly 已忽略——没有 openai 的额度接口/);
    expect(ignores[1]![0]).toMatch(/foo\/weekly 已忽略——没有 foo 的额度接口/); // minimax-cn is known: only the watched side is missing
    expect(ignores.every(([, k]) => k === "error")).toBe(true);
  });

  it("respects enabled:false and honors a user override of the threshold", async () => {
    settings = { quotaGuard: { enabled: false } };
    await start();
    expect(glm).not.toHaveBeenCalled();
    settings = { quotaGuard: { rules: [{ threshold: 40 }] } };
    glm.mockResolvedValueOnce(glmReport(65)); // 35% left ≤ 40
    mm.mockResolvedValueOnce(mmReport(40));
    await start();
    expect(setModel).toHaveBeenCalledTimes(1);
  });

  it("reports clearly when the fallback model is unknown or lacks credentials", async () => {
    glm.mockResolvedValueOnce(glmReport(85)); mm.mockResolvedValueOnce(mmReport(40));
    registry = {};
    await start();
    expect(setModel).not.toHaveBeenCalled();
    expect(notes[0]![1]).toBe("error");
    expect(notes[0]![0]).toMatch(/找不到备胎/);

    registry = { "minimax-cn/MiniMax-M4": M4 };
    setModel.mockResolvedValueOnce(false);
    glm.mockResolvedValueOnce(glmReport(85)); mm.mockResolvedValueOnce(mmReport(40));
    await start();
    expect(notes[1]![0]).toMatch(/未配置凭证/);
  });
});
