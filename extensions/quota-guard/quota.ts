/** quota-guard I/O: read a provider key and fetch its quota report. Never logs the key. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { parseGlmQuota, parseMiniMaxRemains, type QuotaReport } from "./policy.js";

export const GLM_QUOTA_URL = "https://open.bigmodel.cn/api/monitor/usage/quota/limit";
export const MINIMAX_REMAINS_URL = "https://api.minimaxi.com/v1/token_plan/remains";

export function agentDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

/** Environment variable first, then pi's auth.json entry `provider: { type: "api_key", key }`. */
export function loadApiKey(envName: string, authKey: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env[envName];
  if (fromEnv) return fromEnv;
  const f = join(agentDir(env), "auth.json");
  if (!existsSync(f)) return undefined;
  try {
    const d = JSON.parse(readFileSync(f, "utf8")) as Record<string, { key?: unknown } | undefined>;
    const v = d[authKey];
    return v && typeof v.key === "string" && v.key ? v.key : undefined;
  } catch { return undefined; }
}

/** One provider's quota endpoint: given its API key, return a normalized report. Throws on HTTP / API / network failure. */
export type QuotaFetcher = (key: string, timeoutMs?: number) => Promise<QuotaReport>;

/** Where each provider's key lives (env var first, then the auth.json entry). */
export interface KeySource { env: string; authKey: string }
export const keySources: Record<string, KeySource> = {
  "zai-coding-cn": { env: "ZHIPU_API_KEY", authKey: "zai-coding-cn" },
  "minimax-cn": { env: "MINIMAX_API_KEY", authKey: "minimax-cn" },
};

/**
 * Quota endpoint per provider (#10). A rule may only watch — or switch to — a provider listed here; the rule and its
 * fallback each read *their own* numbers, never GLM's.
 */
export const fetchers: Record<string, QuotaFetcher> = {
  "zai-coding-cn": fetchGlmQuota,
  "minimax-cn": fetchMiniMaxRemains,
};

async function getJson(url: string, headers: Record<string, string>, timeoutMs: number): Promise<unknown> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { ...headers, Accept: "application/json" }, signal: ac.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(t); }
}

/** Fetch the GLM (Zhipu Coding Plan) quota with a hard timeout. Throws on HTTP/network/API failure. */
export async function fetchGlmQuota(key: string, timeoutMs = 5000, url = GLM_QUOTA_URL): Promise<QuotaReport> {
  const json = (await getJson(url, { Authorization: key }, timeoutMs)) as { success?: boolean; msg?: string };
  if (json.success === false) throw new Error(json.msg ?? "quota api returned success=false");
  return parseGlmQuota(json);
}

/** Fetch the MiniMax Coding Plan remains with a hard timeout. Throws on HTTP/network/API failure. */
export async function fetchMiniMaxRemains(key: string, timeoutMs = 5000, url = MINIMAX_REMAINS_URL): Promise<QuotaReport> {
  const json = (await getJson(url, { Authorization: `Bearer ${key}` }, timeoutMs)) as { base_resp?: { status_code?: number; status_msg?: string } };
  const code = json?.base_resp?.status_code ?? 0;
  if (code !== 0) throw new Error(json?.base_resp?.status_msg ?? `minimax api returned status_code ${code}`);
  return parseMiniMaxRemains(json);
}
