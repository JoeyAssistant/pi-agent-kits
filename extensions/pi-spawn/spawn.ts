/**
 * pi-spawn — copy the current session into a clone and bring it up as a pi-mesh node.
 * Pure logic; index.ts only binds it to the pi extension API.
 *
 *   1. fork: copy the current session up to the last finished turn into a new session file
 *      (the same SessionManager call pi-web's sidebar Fork uses); name it after the node and end
 *      it on an instruction to wait for work, so the clone never picks up the parent's own turn
 *   2. online: POST /api/mesh/nodes on pi-web — it starts that session and runs
 *      `/mesh start <name>` inside it, so pi-mesh registers and listens
 *   3. fallback: without pi-web, only register the name, so the clone comes up as that
 *      node the moment someone opens it
 */
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { resolveHome } from "../pi-mesh/config.js";
import { NAME_RE } from "../pi-mesh/protocol.js";
import { sessionRegisteredAs, setRegistration } from "../pi-mesh/registrations.js";

export interface PiWeb {
  /** pi-web's HTTP port; the extension runs inside the pi-web process, so `process.env.PI_WEB_PORT`. */
  port: string | number;
  /** Basic-auth password (`process.env.PI_WEB_PASSWORD`; username is `pi`); omitted when pi-web runs without one. */
  password?: string;
}

export interface SpawnInput {
  /** The current session's file. */
  sessionFile: string;
  /** Where to copy from; the session's leaf when omitted. */
  leafId?: string | null;
  /** Node name: lowercase, digits, `-`, starts with a letter (NAME_RE). Also the clone's session name. */
  name: string;
  /** Pass null to skip pi-web and only register. */
  piWeb: PiWeb | null;
  home?: string;
  fetch?: typeof fetch;
  /** Timeout for the pi-web call, ms. */
  timeoutMs?: number;
}

export interface SpawnResult {
  name: string;
  sessionId: string;
  sessionFile: string;
  /** True when pi-web started the clone and `/mesh start` went through. */
  online: boolean;
  via: "pi-web" | "registration";
  /** Why it is not online, when it is not. */
  error?: string;
  /** True when only the name was registered: the clone comes up once opened in pi-web. */
  fallback?: boolean;
}

export class SpawnError extends Error {}

const FALLBACK_HINT = "pi-web 不可达：已登记节点名，在 pi-web 侧栏打开该分身即自动上线";

/** The session's id as pi-web names it: the `id` in the file's header line, not the file name. */
export function sessionIdOf(sessionFile: string): string {
  const header = JSON.parse(readFileSync(sessionFile, "utf8").split("\n")[0]) as { id?: unknown };
  if (typeof header.id !== "string" || !header.id) throw new SpawnError(`会话文件首行没有 id：${sessionFile}`);
  return header.id;
}

/**
 * Where a clone begins: the end of the last finished turn. The turn in progress is the parent's —
 * the `spawn` call itself is a tool call with no result on disk yet — and a copy that ends there
 * makes the clone pick the parent's work up as if it were its own. Falls back to the leaf when the
 * branch holds nothing before the last user message.
 */
export function cloneLeafId(branch: SessionEntry[], leaf: string): string {
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (e.type === "message" && e.message.role === "user") return e.parentId ?? leaf;
  }
  return leaf;
}

/** The clone's last entry: who it is, and that it waits for work over the mesh. */
export function waitingInstruction(name: string): string {
  return (
    `[pi-spawn] 你是分身「${name}」，由父会话复制而来，继承了到此为止的全部上下文；父会话此后的事与你无关。` +
    "现在只做一件事：等 mesh 送来的任务（[mesh from:…]），收到前不调用任何工具、不继续之前的工作。本条不用回复。"
  );
}

/**
 * Copy the branch up to the last finished turn into a new session file, name the copy `name` and
 * end it on the waiting instruction.
 */
export function forkSession(sessionFile: string, leafId?: string | null, name?: string): string {
  const source = SessionManager.open(sessionFile, dirname(sessionFile));
  if (!source.getSessionFile()) throw new SpawnError(`会话文件不存在：${sessionFile}`);
  const leaf = leafId ?? source.getLeafId();
  if (!leaf) throw new SpawnError("当前会话还没有消息，没有可复制的内容；先发一条消息");
  if (!source.getEntry(leaf)) throw new SpawnError(`会话里找不到当前叶子 ${leaf}；文件可能刚被切换，重试一次`);
  const copy = source.createBranchedSession(cloneLeafId(source.getBranch(leaf), leaf));
  if (!copy) throw new SpawnError("复制会话失败：会话未持久化");
  if (name) {
    const c = SessionManager.open(copy, dirname(copy));
    c.appendSessionInfo(name);
    c.appendMessage({ role: "user", content: waitingInstruction(name), timestamp: Date.now() });
  }
  return copy;
}

function basicAuth(password: string): string {
  return `Basic ${Buffer.from(`pi:${password}`).toString("base64")}`;
}

/** Ask pi-web to start `sessionId` and run `/mesh start <name>` in it. Throws on transport errors; returns `{ok,error}` on refusal. */
export async function startViaPiWeb(piWeb: PiWeb, sessionId: string, name: string, fetchImpl: typeof fetch = fetch, timeoutMs = 30_000): Promise<{ ok: boolean; error?: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`http://127.0.0.1:${piWeb.port}/api/mesh/nodes`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(piWeb.password ? { authorization: basicAuth(piWeb.password) } : {}) },
      body: JSON.stringify({ sessionId, name }),
      signal: ctrl.signal,
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!res.ok || data.ok !== true) return { ok: false, error: data.error ?? `pi-web 返回 ${res.status}` };
    return { ok: true };
  } finally {
    clearTimeout(timer);
  }
}

export async function spawnClone(input: SpawnInput): Promise<SpawnResult> {
  const name = input.name.trim();
  if (!NAME_RE.test(name)) throw new SpawnError(`「${name}」不是合法的节点名（小写字母、数字、-，以字母开头，最长 64）`);
  const home = input.home ?? resolveHome(process.env);
  const holder = sessionRegisteredAs(home, name);
  if (holder && holder !== input.sessionFile) {
    throw new SpawnError(`节点名「${name}」已属于另一条会话；换一个名字`);
  }
  const sessionFile = forkSession(input.sessionFile, input.leafId, name);
  const base = { name, sessionId: sessionIdOf(sessionFile), sessionFile };
  if (!input.piWeb) {
    const r = setRegistration(home, sessionFile, name);
    if (!r.ok) throw new SpawnError(r.reason);
    return { ...base, online: false, via: "registration", error: "未配置 pi-web，只做了登记", fallback: true };
  }
  try {
    const r = await startViaPiWeb(input.piWeb, base.sessionId, name, input.fetch, input.timeoutMs);
    if (r.ok) return { ...base, online: true, via: "pi-web" };
    // Refused (name taken, session not found, …): keep the registration so the clone is still that node once opened.
    setRegistration(home, sessionFile, name);
    return { ...base, online: false, via: "registration", error: r.error };
  } catch (e) {
    // Transport failure: pi-web is not there. Register only.
    const r = setRegistration(home, sessionFile, name);
    if (!r.ok) throw new SpawnError(r.reason);
    return { ...base, online: false, via: "registration", error: `${FALLBACK_HINT}（${String(e)}）`, fallback: true };
  }
}

/** pi-web's port and password from the environment the pi-web server process has. */
export function piWebFromEnv(env: NodeJS.ProcessEnv = process.env): PiWeb | null {
  const port = env.PI_WEB_PORT;
  if (!port) return null;
  let password = env.PI_WEB_PASSWORD;
  if (!password && env.PI_WEB_PASSWORD_FILE) {
    try { password = readFileSync(env.PI_WEB_PASSWORD_FILE, "utf8").trim() || undefined; } catch { password = undefined; }
  }
  return { port, password };
}

export function renderResult(r: SpawnResult): string {
  const lines = [
    `✅ 分身 ${r.name}`,
    `- 会话：${r.sessionId}`,
    `- 文件：${r.sessionFile}`,
    r.online
      ? "- 状态：已启动并上线为 mesh 节点"
      : `- 状态：未上线——${r.error ?? "原因未知"}`,
  ];
  if (!r.online) lines.push(`- 下一步：${r.fallback ? "在 pi-web 侧栏打开该分身即自动上线" : "解决上面的原因后重试"}`);
  lines.push(`- 派活：peer_ask({ peer: "${r.name}", text: "任务书（自包含）" })；分身继承了本会话到此为止的全部上下文`);
  return lines.join("\n");
}
