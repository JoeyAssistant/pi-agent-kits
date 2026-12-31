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
  /** Seconds to reuse the last quota report — or the memory of a failed fetch. Default 60. */
  cacheTtlSec?: number;
  /** Never switch while the fallback provider has ≤ this percentage left in any window. Default 5. */
  fallbackMinRemaining?: number;
  rules?: Array<Partial<SwitchRule>>;
}

/** The user's policy (2026-12-24): when the GLM *weekly* limit has ≤20% left, switch to MiniMax-M4. */
export const DEFAULT_RULES: readonly SwitchRule[] = [
  { provider: "zai-coding-cn", limit: "weekly", threshold: 20, switchTo: { provider: "minimax-cn", model: "MiniMax-M4" } },
];

export const DEFAULT_CACHE_TTL_SEC = 60;
export const DEFAULT_FALLBACK_MIN_REMAINING = 5;

export function readSettings(raw: unknown): QuotaGuardSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const m = raw as Record<string, unknown>;
  const out: QuotaGuardSettings = {};
  if (typeof m.enabled === "boolean") out.enabled = m.enabled;
  if (typeof m.cacheTtlSec === "number" && Number.isFinite(m.cacheTtlSec) && m.cacheTtlSec >= 0) out.cacheTtlSec = m.cacheTtlSec;
  if (typeof m.fallbackMinRemaining === "number" && Number.isFinite(m.fallbackMinRemaining) && m.fallbackMinRemaining >= 0 && m.fallbackMinRemaining <= 100) out.fallbackMinRemaining = m.fallbackMinRemaining;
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

// ── MiniMax remains report ─────────────────────────────────────────────────

/**
 * Parse `GET /v1/token_plan/remains` (MiniMax Coding Plan) into the same normalized shape. Only the `general` plan
 * counts: it is the pool the text models draw from, while video / speech / music / image are separate quotas whose
 * emptiness must not veto a model switch. `current_interval_*` is the rolling short window, `current_weekly_*` the week.
 */
export function parseMiniMaxRemains(json: unknown, now = Date.now()): QuotaReport {
  const rows = (json as { model_remains?: unknown[] } | null)?.model_remains;
  const limits: QuotaLimit[] = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    const m = r as Record<string, unknown>;
    if (m.model_name !== "general") continue;
    if (typeof m.current_interval_remaining_percent === "number") limits.push({ kind: "tokens", window: "window5h", usedPct: 100 - m.current_interval_remaining_percent, remainingPct: m.current_interval_remaining_percent, nextResetTime: m.end_time as number | undefined });
    if (typeof m.current_weekly_remaining_percent === "number") limits.push({ kind: "tokens", window: "weekly", usedPct: 100 - m.current_weekly_remaining_percent, remainingPct: m.current_weekly_remaining_percent, nextResetTime: m.weekly_end_time as number | undefined });
  }
  return { limits, fetchedAt: now };
}

/** Lowest remaining percentage across a report's token limits (null when it has none): a fallback needs room in every window. */
export function minRemaining(limits: QuotaLimit[]): number | null {
  const vals = limits.flatMap((l) => (l.kind === "tokens" && typeof l.remainingPct === "number" ? [l.remainingPct] : []));
  return vals.length ? Math.min(...vals) : null;
}

/** A rule is actionable only when both sides have a quota source: the watched provider to trigger on, the fallback to check first. */
export const isSupported = (rule: SwitchRule, providers: readonly string[]): boolean =>
  providers.includes(rule.provider) && providers.includes(rule.switchTo.provider);
