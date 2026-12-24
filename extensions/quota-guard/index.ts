/**
 * quota-guard — switch the session's model before a coding-plan quota runs out.
 *
 * Default policy: while the session is on zai-coding-cn (GLM), before each run check the GLM
 * *weekly* limit (cached 60 s); when ≤20% remains, `pi.setModel(minimax-cn/MiniMax-M4)` and tell the user.
 * Before switching, the fallback's own quota is checked the same way: when it has ≤ `fallbackMinRemaining`
 * (default 5%) left in any window, or its quota cannot be read, the session stays where it is — an exhausted
 * fallback means every new session would run into 429s, which is worse than a nearly spent primary.
 * Checking never blocks a run for more than ~5 s and never fails it: any error is logged and skipped, and a
 * failed fetch is remembered for the cache TTL like a good one (no 5 s stall on every run while offline).
 * No automatic switch-back unless a rule says so (the fallback's own rule, if any, is what bounces back).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fetchers as builtInFetchers, keySources, loadApiKey, type QuotaFetcher } from "./quota.js";
import {
  DEFAULT_CACHE_TTL_SEC, DEFAULT_FALLBACK_MIN_REMAINING, isSupported, minRemaining, readSettings, remainingFor, resolveRules, shouldSwitch,
  type QuotaReport, type SwitchRule,
} from "./policy.js";

type Log = (ev: string, data?: Record<string, unknown>) => void;
const dbg = (...a: unknown[]) => { if (process.env.QUOTA_GUARD_DEBUG) console.error("[quota-guard]", ...a); };

/** Test seams: fake fetchers and a fake key loader keep the tests off the network and away from real keys. */
export interface QuotaGuardDeps {
  fetchers?: Record<string, QuotaFetcher>;
  loadKey?: (provider: string) => string | undefined;
}

/**
 * One report cache per provider. `at` is the time of the last attempt, successful or not: a failed fetch is reused
 * for the TTL too (#9), so an offline machine stalls once per TTL instead of 5 s on every run.
 */
interface Cache { at: number; report: QuotaReport | null }

async function report(cache: Cache, fetcher: QuotaFetcher, key: string | undefined, ttlSec: number, log: Log): Promise<QuotaReport | null> {
  const now = Date.now();
  if (cache.at && now - cache.at < ttlSec * 1000) return cache.report;
  if (!key) { log("no_key"); return null; }
  try {
    cache.report = await fetcher(key);
    cache.at = Date.now();
    return cache.report;
  } catch (e) {
    log("fetch_failed", { message: String(e) });
    cache.report = null;
    cache.at = Date.now();
    return null;
  }
}

const LABEL: Record<string, string> = { weekly: "周限额", window5h: "5 小时窗口", monthly: "月限额" };
const label = (r: SwitchRule): string => LABEL[r.limit] ?? r.limit;

export default function quotaGuard(pi: ExtensionAPI, deps: QuotaGuardDeps = {}): void {
  const fetchers = deps.fetchers ?? builtInFetchers;
  const loadKey = deps.loadKey ?? ((provider: string) => { const k = keySources[provider]; return k ? loadApiKey(k.env, k.authKey) : undefined; });
  const caches = new Map<string, Cache>();
  const cacheFor = (provider: string): Cache => { let c = caches.get(provider); if (!c) { c = { at: 0, report: null }; caches.set(provider, c); } return c; };
  const unsupported = new Set<string>();
  /** The last "not switching" notice: repeated runs inside the TTL must not repeat it. */
  let lastSkip: { key: string; at: number } | null = null;
  const log: Log = (ev, data) => dbg(ev, data ?? {});

  pi.on("before_agent_start", async (_event, ctx) => {
    try {
      const settings = readSettings((pi.getSettings() as Record<string, unknown> | undefined)?.quotaGuard);
      if (settings.enabled === false) return;
      const ttlSec = settings.cacheTtlSec ?? DEFAULT_CACHE_TTL_SEC;

      // #10: a rule is only actionable when both its providers have a quota source; say so once per rule.
      const rules: SwitchRule[] = [];
      for (const r of resolveRules(settings)) {
        const missing = [r.provider, r.switchTo.provider].filter((p) => !(p in fetchers));
        if (!missing.length) { rules.push(r); continue; }
        const key = `${r.provider}/${r.limit}`;
        if (unsupported.has(key)) continue;
        unsupported.add(key);
        ctx.ui.notify(`⚠️ quota-guard：规则 ${key} 已忽略——没有 ${missing.join("、")} 的额度接口。`, "error");
        log("rule_unsupported", { rule: key, missing });
      }
      const current = ctx.model;
      if (!current) return;
      // Only act while the session is on a watched provider. A fallback without a rule of its own is never re-checked.
      const rule: SwitchRule | undefined = rules.find((r) => r.provider === current.provider);
      if (!rule) return;

      const rep = await report(cacheFor(rule.provider), fetchers[rule.provider]!, loadKey(rule.provider), ttlSec, log);
      if (!rep) return;
      const remaining = remainingFor(rep.limits, rule);
      if (remaining === null) { log("limit_missing", { limit: rule.limit }); return; }
      log("check", { rule: `${rule.provider}/${rule.limit}`, remaining });
      if (!shouldSwitch(rule, remaining)) return;

      const target = ctx.modelRegistry.find(rule.switchTo.provider, rule.switchTo.model);
      if (!target) {
        ctx.ui.notify(`⚠️ quota-guard：${rule.provider} 的${label(rule)}只剩 ${remaining}%，但找不到备胎 ${rule.switchTo.provider}/${rule.switchTo.model}。`, "error");
        log("target_missing", { ...rule.switchTo });
        return;
      }

      // P0: look before you leap — the fallback must have room of its own, or the session stays put.
      const verdict = await fallbackRoom(rule, rules, settings.fallbackMinRemaining ?? DEFAULT_FALLBACK_MIN_REMAINING, ttlSec, log);
      if (verdict.remaining === null || verdict.remaining <= verdict.floor) {
        const reason = verdict.remaining === null ? "fallback_unknown" : "fallback_low";
        const skipKey = `${rule.provider}/${rule.limit}:${reason}`;
        if (lastSkip?.key === skipKey && Date.now() - lastSkip.at < ttlSec * 1000) { log("switch_skipped_again", { reason }); return; }
        lastSkip = { key: skipKey, at: Date.now() };
        const fbRef = `${rule.switchTo.provider}/${rule.switchTo.model}`;
        const msg = verdict.remaining !== null
          ? `⚠️ 两边都紧：${rule.provider} 的${label(rule)}只剩 ${remaining}%，备胎 ${fbRef} 也只剩 ${verdict.remaining}%（≤ ${verdict.floor}%），不切换。`
          : `⚠️ quota-guard：${rule.provider} 的${label(rule)}只剩 ${remaining}%，但备胎 ${fbRef} 的额度查不到（${verdict.why}），不切换。`;
        ctx.ui.notify(msg, "error");
        pi.sendMessage({ customType: "quota-guard", content: msg, display: true, details: { reason, from: `${current.provider}/${current.id}`, to: fbRef, remaining, fallbackRemaining: verdict.remaining, fallbackFloor: verdict.floor, rule: `${rule.provider}/${rule.limit}` } }, {});
        log("switch_skipped", { reason, rule: `${rule.provider}/${rule.limit}`, remaining, fallbackRemaining: verdict.remaining, floor: verdict.floor });
        return;
      }

      const ok = await pi.setModel(target);
      if (ok) {
        const msg = `⚡ ${rule.provider} 的${label(rule)}只剩 ${remaining}%（阈值 ${rule.threshold}%），已切到 ${target.provider}/${target.id}`;
        ctx.ui.notify(msg, "warning");
        pi.sendMessage({ customType: "quota-guard", content: msg, display: true, details: { from: `${current.provider}/${current.id}`, to: `${target.provider}/${target.id}`, remaining, rule: `${rule.provider}/${rule.limit}` } }, {});
        log("switched", { from: `${current.provider}/${current.id}`, to: `${target.provider}/${target.id}`, remaining });
      } else {
        ctx.ui.notify(`⚠️ quota-guard：${rule.provider} 的${label(rule)}只剩 ${remaining}%，但 ${target.provider} 未配置凭证，无法切换。`, "error");
        log("switch_failed_no_auth", { ...rule.switchTo });
      }
    } catch (e) {
      log("error", { message: String(e) });
    }
  });

  /**
   * Room left on the fallback, as the lowest percentage across its windows (`remaining: null` = could not be read).
   * - same provider as the watched one → nothing to verify (same pool; switching models only spends it slower)
   * - floor = `fallbackMin`, or the fallback's own switch threshold when it has a rule: landing there would
   *   only trigger that rule and bounce straight back (ping-pong on every run)
   */
  async function fallbackRoom(rule: SwitchRule, rules: SwitchRule[], fallbackMin: number, ttlSec: number, log: Log): Promise<{ remaining: number | null; why: string; floor: number }> {
    const fb = rule.switchTo.provider;
    const floor = Math.max(fallbackMin, rules.find((r) => r.provider === fb)?.threshold ?? 0);
    if (fb === rule.provider) return { remaining: Infinity, why: "", floor };
    const key = loadKey(fb);
    if (!key) return { remaining: null, why: "没有配置 key", floor };
    const rep = await report(cacheFor(fb), fetchers[fb]!, key, ttlSec, log);
    const min = rep ? minRemaining(rep.limits) : null;
    return { remaining: min, why: rep ? "接口没有返回额度" : "接口请求失败", floor };
  }
}
