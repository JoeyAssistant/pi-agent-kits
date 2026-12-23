/** quota-guard I/O: read the provider key and fetch the GLM quota report. Never logs the key. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { parseGlmQuota, type QuotaReport } from "./policy.js";

export const GLM_QUOTA_URL = "https://open.bigmodel.cn/api/monitor/usage/quota/limit";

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

/** Fetch the GLM Coding Plan quota with a hard timeout. Throws on HTTP/network failure. */
export async function fetchGlmQuota(key: string, timeoutMs = 5000, url = GLM_QUOTA_URL): Promise<QuotaReport> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { Authorization: key, Accept: "application/json" }, signal: ac.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as { success?: boolean; msg?: string };
    if (json.success === false) throw new Error(json.msg ?? "quota api returned success=false");
    return parseGlmQuota(json);
  } finally { clearTimeout(t); }
}
