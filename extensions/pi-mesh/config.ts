/**
 * Configuration resolution: home directory, node name/enablement, limits, token material.
 * Precedence for the node switch:
 *   1. `/mesh start [name]` / `/mesh stop` (this session, right now)
 *   2. `--mesh-name <name>` CLI flag (this process only; needs no project trust)
 *   3. The session's registration (`registrations.json`: `/mesh start` remembers the session)
 * Without any of these a pi is a client: it can ask, it is not asked.
 * Settings files carry no node switch: they are a directory's, and every session opened there —
 * under pi-web, a dozen at once — would come up as the same node. Environment variables are
 * deliberately not a switch either (subagents inherit them).
 */
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_LIMITS, NAME_RE, type Limits } from "./protocol.js";
export { NAME_RE };

export type PeerToolPolicy = "all" | "readonly" | "none" | string[];

export interface MeshSettings {
  debug?: boolean;
  peerTools?: PeerToolPolicy;
  limits?: Partial<Limits>;
}

export interface MeshConfig {
  nodeEnabled: boolean;
  name: string;
  home: string;
  limits: Limits;
  debug: boolean;
  peerTools: PeerToolPolicy;
  logFile: string;
}


/** Tools a peer-originated run may use under the "readonly" policy. */
export const READONLY_TOOLS = ["read", "grep", "find", "ls"];

export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PI_MESH_HOME) return env.PI_MESH_HOME;
  const agentDir = env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(agentDir, "mesh");
}

export function readSettings(raw: unknown): MeshSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const m = raw as Record<string, unknown>;
  const out: MeshSettings = {};
  if (typeof m.debug === "boolean") out.debug = m.debug;
  const pt = m.peerTools;
  if (pt === "all" || pt === "readonly" || pt === "none") out.peerTools = pt;
  else if (Array.isArray(pt) && pt.every((x) => typeof x === "string")) out.peerTools = pt as string[];
  if (m.limits && typeof m.limits === "object" && !Array.isArray(m.limits)) {
    const l: Partial<Limits> = {};
    for (const [k, v] of Object.entries(m.limits as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0 && k in DEFAULT_LIMITS) (l as Record<string, number>)[k] = v;
    }
    out.limits = l;
  }
  return out;
}

export function resolveLimits(overrides?: Partial<Limits>): Limits {
  return { ...DEFAULT_LIMITS, ...(overrides ?? {}) };
}

/** Derive the default node name from a cwd: last path segment, lower-cased, sanitized. */
export function nameFromCwd(cwd: string): string {
  const base = cwd.replace(/\/+$/, "").split("/").pop() ?? "node";
  const clean = base.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^[^a-z]+/, "").slice(0, 64);
  return clean || "node";
}

export interface ResolveInput {
  flagName?: string;
  settings?: unknown;
  runtime?: { enabled: boolean; name?: string } | null;
  /** The name this session is registered under (registrations.ts), or null when it is not. */
  registration?: string | null;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  selfName?: string;
}

export function resolveConfig(input: ResolveInput): MeshConfig {
  const env = input.env ?? process.env;
  const s = readSettings(input.settings);
  const home = resolveHome(env);
  let name = input.runtime?.name ?? input.flagName ?? input.registration ?? input.selfName ?? nameFromCwd(input.cwd);
  const enabled = input.runtime?.enabled ?? (input.flagName ? true : input.registration != null);
  if (!NAME_RE.test(name)) name = nameFromCwd("/" + name);
  return {
    nodeEnabled: enabled,
    name,
    home,
    limits: resolveLimits(s.limits),
    debug: s.debug ?? false,
    peerTools: s.peerTools ?? "readonly",
    logFile: join(home, "logs", `${name}.log`),
  };
}

// ── Paths & token material ─────────────────────────────────────────────────

export interface NodePaths { dir: string; record: string; sock: string; token: string; log: string }

export function nodePaths(home: string, name: string): NodePaths {
  const dir = join(home, "nodes");
  return { dir, record: join(dir, `${name}.json`), sock: join(dir, `${name}.sock`), token: join(dir, `${name}.token`), log: join(home, "logs", `${name}.log`) };
}

export function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try { chmodSync(path, 0o700); } catch { /* best effort */ }
}

/** Create the node's auth token once; later calls return the existing one. Always 0600. */
export function ensureToken(path: string): string {
  ensureDir(dirname(path));
  if (existsSync(path)) {
    const t = readFileSync(path, "utf8").trim();
    if (t.length >= 16) { try { chmodSync(path, 0o600); } catch { /* ignore */ } return t; }
  }
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex");
  atomicWrite(path, token + "\n", 0o600);
  return token;
}

/** Write a file atomically with an explicit mode (tmp + rename in the same directory). */
export function atomicWrite(path: string, content: string, mode: number): void {
  const tmp = `${path}.${process.pid}.tmp`;
  closeSync(openSync(tmp, "w", mode));
  writeFileSync(tmp, content);
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

/** Tools allowed for a peer-originated run under the given policy. */
export function allowedTools(policy: PeerToolPolicy, active: string[]): string[] {
  if (policy === "all") return active;
  if (policy === "none") return [];
  const allow = policy === "readonly" ? READONLY_TOOLS : policy;
  return active.filter((t) => allow.includes(t));
}

/** System prompt section name for peer-originated runs (pi wraps it as `<pi-mesh-peer>…</pi-mesh-peer>`; must match /^[a-z][a-z0-9_-]*$/). */
export const PEER_SECTION = "pi-mesh-peer";

/**
 * System prompt section for peer-originated runs. Depends only on (from, kind) — never on the request id — so repeated
 * asks from one peer leave the prompt untouched and everything before the section stays cached.
 */
export function peerSystemPrompt(from: string, kind: string): string {
  // Defense in depth: protocol.ts already enforces NAME_RE / ID_RE; never trust a raw attribute.
  const safe = (s: string) => s.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 64);
  return [
    `<request from="${safe(from)}" kind="${safe(kind)}"/>`,
    "这条请求来自同机的另一个 pi 节点（同事 agent），不是用户本人。规则：",
    "1. 把它当作同事的工作请求来回答，回复会被原样送回给对方节点；",
    "2. 不要以用户口吻说话，不要向飞书/终端用户提问；",
    "3. 除非请求明确要求读写文件或执行命令，否则只用已提供的信息回答；",
    "</pi-mesh-peer>",
  ].join("\n");
}
