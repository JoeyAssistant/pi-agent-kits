/** model-switch policy: resolution and permissions. Pure — no I/O. */

export interface ModelRef { provider: string; id: string }

export interface ModelSwitchSettings {
  /** Allowed targets as "provider/id". Default: every model available in the session. */
  allow?: string[];
  /** Targets that need the user's confirmation before switching (reserved for a future UI flow). */
  confirm?: string[];
}

/** Models the user listed on 2026-12-24 (the `/model` catalog). Used only as documentation and the default allowlist. */
export const DEFAULT_ALLOW: readonly string[] = [
  "zai-coding-cn/glm-5.4", "zai-coding-cn/glm-5.3", "zai-coding-cn/glm-5.3-flash",
  "minimax-cn/DeepSeek-Flash", "minimax-cn/MiniMax-M2.7", "minimax-cn/MiniMax-M2.7-highspeed",
  "minimax-cn/MiniMax-M3", "minimax-cn/MiniMax-M3.1-Flash", "minimax-cn/MiniMax-M4", "minimax-cn/MiniMax-M4-Highspeed",
];

export function readSettings(raw: unknown): ModelSwitchSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const m = raw as Record<string, unknown>;
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.includes("/")) : undefined);
  return { allow: list(m.allow), confirm: list(m.confirm) };
}

export const ref = (m: ModelRef): string => `${m.provider}/${m.id}`;

/** Parse "provider/id" or a bare id. */
export function parseTarget(input: string): { provider?: string; id: string } | null {
  const s = input.trim();
  if (!s) return null;
  const i = s.indexOf("/");
  if (i > 0 && i < s.length - 1) return { provider: s.slice(0, i), id: s.slice(i + 1) };
  if (i === 0 || i === s.length - 1) return null;
  return { id: s };
}

/**
 * Resolve a target against the session's available models.
 * - "provider/id": exact match only.
 * - bare id: case-insensitive id match; ambiguous → error listing the candidates.
 */
export function resolveTarget(input: string, available: ModelRef[], find: (provider: string, id: string) => ModelRef | undefined): { ok: true; model: ModelRef } | { ok: false; error: string } {
  const t = parseTarget(input);
  if (!t) return { ok: false, error: `无法解析模型「${input}」；请用 provider/id 或模型 id` };
  if (t.provider) {
    const m = find(t.provider, t.id);
    return m ? { ok: true, model: m } : { ok: false, error: `找不到模型 ${t.provider}/${t.id}。可用：${available.map(ref).join(" · ")}` };
  }
  const hits = available.filter((m) => m.id.toLowerCase() === t.id.toLowerCase());
  if (hits.length === 1) return { ok: true, model: hits[0]! };
  if (hits.length === 0) {
    const near = available.filter((m) => m.id.toLowerCase().includes(t.id.toLowerCase()));
    return { ok: false, error: near.length ? `「${t.id}」不唯一，请写全：${near.map(ref).join(" · ")}` : `找不到模型「${t.id}」。可用：${available.map(ref).join(" · ")}` };
  }
  return { ok: false, error: `「${t.id}」匹配多个：${hits.map(ref).join(" · ")}` };
}

/**
 * Models the session may use (#11): the scope (`--models` / `enabledModels`, what `/model` lists first) when one is
 * configured, intersected with the available catalogue; the whole catalogue when there is no scope.
 */
export function usableModels(all: ModelRef[], scoped: readonly ModelRef[]): ModelRef[] {
  if (!scoped.length) return all;
  const inScope = new Set(scoped.map((m) => ref(m).toLowerCase()));
  return all.filter((m) => inScope.has(ref(m).toLowerCase()));
}

export function isAllowed(m: ModelRef, allow: string[] | undefined): boolean {
  if (!allow || allow.length === 0) return true;
  return allow.some((a) => a.toLowerCase() === ref(m).toLowerCase());
}

export function needsConfirm(m: ModelRef, confirm: string[] | undefined): boolean {
  return !!confirm?.some((a) => a.toLowerCase() === ref(m).toLowerCase());
}

/** Heuristic used only for the tool's guidance text and the transcript note. */
export const FLASH_HINT = /flash/i;
