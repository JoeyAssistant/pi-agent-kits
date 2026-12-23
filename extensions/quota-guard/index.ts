/**
 * quota-guard — switch the session's model before a coding-plan quota runs out.
 *
 * Default policy: while the session is on zai-coding-cn (GLM), before each run check the GLM
 * *weekly* limit (cached 60 s); when ≤20% remains, `pi.setModel(minimax-cn/MiniMax-M4)` and tell the user.
 * Checking never blocks a run for more than ~5 s and never fails it: any error is logged and skipped.
 * No automatic switch-back (keep it simple; add a rule when wanted).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fetchGlmQuota, loadApiKey } from "./quota.js";
import { readSettings, remainingFor, resolveRules, shouldSwitch, type QuotaReport, type SwitchRule } from "./policy.js";

type Log = (ev: string, data?: Record<string, unknown>) => void;
const dbg = (...a: unknown[]) => { if (process.env.QUOTA_GUARD_DEBUG) console.error("[quota-guard]", ...a); };

interface Cache { at: number; report: QuotaReport | null }

async function report(cache: Cache, ttlSec: number, log: Log): Promise<QuotaReport | null> {
  const now = Date.now();
  if (cache.report && now - cache.at < ttlSec * 1000) return cache.report;
  const key = loadApiKey("ZHIPU_API_KEY", "zai-coding-cn");
  if (!key) { log("no_key"); return null; }
  try {
    cache.report = await fetchGlmQuota(key);
    cache.at = Date.now();
    return cache.report;
  } catch (e) {
    log("fetch_failed", { message: String(e) });
    return null;
  }
}

export default function quotaGuard(pi: ExtensionAPI): void {
  const cache: Cache = { at: 0, report: null };
  const log: Log = (ev, data) => dbg(ev, data ?? {});

  pi.on("before_agent_start", async (_event, ctx) => {
    try {
      const settings = readSettings((pi.getSettings() as Record<string, unknown> | undefined)?.quotaGuard);
      if (settings.enabled === false) return;
      const rules = resolveRules(settings);
      const current = ctx.model;
      if (!current) return;
      // Only act while the session is on a watched provider; never while already on a fallback.
      const onFallback = rules.some((r) => r.switchTo.provider === current.provider);
      if (onFallback) return;
      const rule: SwitchRule | undefined = rules.find((r) => r.provider === current.provider);
      if (!rule) return;

      const rep = await report(cache, settings.cacheTtlSec ?? 60, log);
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
}

const LABEL: Record<string, string> = { weekly: "周限额", window5h: "5 小时窗口", monthly: "月限额" };
const label = (r: SwitchRule): string => LABEL[r.limit] ?? r.limit;
