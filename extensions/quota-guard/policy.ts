/** quota-guard policy: pure parsing and decisions, no I/O. */

export type LimitKind = "weekly" | "window5h" | "monthly";

export interface SwitchRule {
  /** Provider whose quota we watch (only checked while the session is on this provider). */
  provider: string;
  /** Which limit to watch. */
  limit: LimitKind;
  /** Switch when remaining percentage is ≤ threshold. */
  threshold: number;
  switchTo: { provider: string; model: string };
}

export interface QuotaGuardSettings {
  enabled?: boolean;
  /** Seconds to reuse the last quota report. Default 60. */
  cacheTtlSec?: number;
  rules?: Array<Partial<SwitchRule>>;
}

/** Bob's policy (2026-12-24): when the GLM *weekly* limit has ≤20% left, switch to MiniMax-M4. */
export const DEFAULT_RULES: readonly SwitchRule[] = [
  { provider: "zai-coding-cn", limit: "weekly", threshold: 20, switchTo: { provider: "minimax-cn", model: "MiniMax-M4" } },
];

export const DEFAULT_CACHE_TTL_SEC = 60;

export function readSettings(raw: unknown): QuotaGuardSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const m = raw as Record<string, unknown>;
  const out: QuotaGuardSettings = {};
  if (typeof m.enabled === "boolean") out.enabled = m.enabled;
  if (typeof m.cacheTtlSec === "number" && m.cacheTtlSec >= 0) out.cacheTtlSec = m.cacheTtlSec;
  if (Array.isArray(m.rules)) out.rules = m.rules.filter((r): r is Partial<SwitchRule> => !!r && typeof r === "object");
  return out;
}

/** Merge user rules over the defaults: a rule replaces the default with the same provider + limit, otherwise it is added. */
export function resolveRules(settings: QuotaGuardSettings): SwitchRule[] {
  const out: SwitchRule[] = [...DEFAULT_RULES];
  for (const r of settings.rules ?? []) {
    const base = out.find((x) => x.provider === r.provider && x.limit === r.limit) ?? out.find((x) => x.provider === r.provider);
    const merged: SwitchRule = {
      provider: r.provider ?? base?.provider ?? "zai-coding-cn",
      limit: r.limit ?? base?.limit ?? "weekly",
      threshold: typeof r.threshold === "number" ? r.threshold : base?.threshold ?? 20,
      switchTo: {
        provider: r.switchTo?.provider ?? base?.switchTo.provider ?? "minimax-cn",
        model: r.switchTo?.model ?? base?.switchTo.model ?? "MiniMax-M4",
      },
    };
    const i = out.findIndex((x) => x.provider === merged.provider && x.limit === merged.limit);
    if (i >= 0) out[i] = merged; else out.push(merged);
  }
  return out;
}

export const shouldSwitch = (rule: SwitchRule, remainingPct: number): boolean => remainingPct <= rule.threshold;

// ── GLM quota report ────────────────────────────────────────────────────────

export interface QuotaLimit {
  kind: "tokens" | "tools";
  window: LimitKind | "unknown";
  /** Percentage already used (tokens limits). */
  usedPct?: number;
  /** Percentage remaining (tokens limits). */
  remainingPct?: number;
  /** For tools limits. */
  total?: number;
  used?: number;
  remaining?: number;
  nextResetTime?: number;
}

export interface QuotaReport {
  level?: string;
  limits: QuotaLimit[];
  fetchedAt: number;
}

const GLM_WINDOW: Record<string, LimitKind | "unknown"> = { "3:5": "window5h", "6:1": "weekly", "5:1": "monthly" };

/** Parse `GET /api/monitor/usage/quota/limit` into a normalized report. */
export function parseGlmQuota(json: unknown, now = Date.now()): QuotaReport {
  const data = (json as { data?: { level?: string; limits?: unknown[] } })?.data ?? {};
  const limits: QuotaLimit[] = [];
  for (const l of Array.isArray(data.limits) ? data.limits : []) {
    const lim = l as Record<string, unknown>;
    const key = `${lim.unit}:${lim.number}`;
    const window = GLM_WINDOW[key] ?? "unknown";
    if (lim.type === "TOKENS_LIMIT") {
      const pct = typeof lim.percentage === "number" ? lim.percentage : undefined;
      limits.push({ kind: "tokens", window, usedPct: pct, remainingPct: pct === undefined ? undefined : 100 - pct, nextResetTime: lim.nextResetTime as number | undefined });
    } else if (lim.type === "TIME_LIMIT") {
      limits.push({ kind: "tools", window, total: lim.usage as number | undefined, used: lim.currentValue as number | undefined, remaining: lim.remaining as number | undefined, nextResetTime: lim.nextResetTime as number | undefined });
    }
  }
  return { level: data.level, limits, fetchedAt: now };
}

/** Remaining percentage for the watched limit, or null when the report lacks it. */
export function remainingFor(report: QuotaLimit[], rule: SwitchRule): number | null {
  const l = report.find((x) => x.kind === "tokens" && x.window === rule.limit);
  return l?.remainingPct ?? null;
}
