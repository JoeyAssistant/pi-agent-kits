/**
 * heartbeat — a 7×24 agent needs a pulse. Fires scheduled prompts inside the running session.
 *
 * Jobs come from settings (`heartbeat.jobs`). Each job runs at a
 * local wall-clock time on selected weekdays; the run is a custom message (`triggerTurn`) so the agent
 * keeps its full tool set (Feishu send, peers, skills). Optionally runs on a cheaper model and restores
 * the previous one afterwards. Never fires while the agent is busy — it retries a few minutes later.
 */
import type { Model } from "@earendil-works/pi-ai";
type AnyModel = Model<any>;
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";

export interface HeartbeatJob {
  name: string;
  /** "HH:MM" local time */
  at: string;
  /** 0=Sun … 6=Sat; default every day */
  days?: number[];
  prompt: string;
  /** "provider/id" to use for the run; restored afterwards. Default: keep the session model. */
  model?: string;
}

export interface HeartbeatSettings {
  enabled?: boolean;
  /** Minutes to wait before retrying when the agent is busy; default 5 */
  retryMinutes?: number;
  jobs?: HeartbeatJob[];
}

const DAY_MS = 86_400_000;
const MAX_TIMEOUT = 2 ** 31 - 1;

const pad2 = (n: number) => String(n).padStart(2, "0");
const hhmm = (d: Date) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

export function readSettings(raw: unknown): HeartbeatSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const m = raw as Record<string, unknown>;
  const out: HeartbeatSettings = {};
  if (typeof m.enabled === "boolean") out.enabled = m.enabled;
  if (typeof m.retryMinutes === "number" && m.retryMinutes > 0) out.retryMinutes = m.retryMinutes;
  if (Array.isArray(m.jobs)) out.jobs = m.jobs.filter(isJob);
  return out;
}

export function isJob(v: unknown): v is HeartbeatJob {
  if (!v || typeof v !== "object") return false;
  const j = v as Record<string, unknown>;
  return typeof j.name === "string" && typeof j.at === "string" && /^\d{1,2}:\d{2}$/.test(j.at) && typeof j.prompt === "string" && !!j.prompt;
}

/** Parse "HH:MM" → minutes since midnight, or null. */
export function parseAt(at: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(at.trim());
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/** Milliseconds until the next occurrence of `at` on one of `days` (0=Sun), strictly after `now`. */
export function msUntilNext(at: string, days: number[], now = new Date()): number | null {
  const target = parseAt(at);
  if (target === null) return null;
  const want = new Set(days.length ? days : [0, 1, 2, 3, 4, 5, 6]);
  for (let i = 0; i < 8; i++) {
    const d = new Date(now.getTime() + i * DAY_MS);
    if (!want.has(d.getDay())) continue;
    const t = new Date(d.getFullYear(), d.getMonth(), d.getDate(), Math.floor(target / 60), target % 60, 0, 0).getTime();
    if (t > now.getTime()) return t - now.getTime();
  }
  return null;
}

/** YYYY-MM-DD in local time. */
export function localDate(d = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** The occurrence of `at` today, in epoch ms; null if the time is invalid. */
export function todayOccurrenceMs(at: string, now = new Date()): number | null {
  const t = parseAt(at);
  if (t === null) return null;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), Math.floor(t / 60), t % 60, 0, 0).getTime();
}

export function parseModel(spec: string): { provider: string; id: string } | null {
  const i = spec.indexOf("/");
  if (i <= 0 || i === spec.length - 1) return null;
  return { provider: spec.slice(0, i), id: spec.slice(i + 1) };
}

export default function heartbeat(pi: ExtensionAPI): void {
  let timer: NodeJS.Timeout | null = null;
  let pending: { job: HeartbeatJob; tries: number } | null = null;
  let restore: { model: AnyModel } | null = null;
  let ctxRef: { isIdle(): boolean; cwd?: string; model?: { provider: string; id: string } } | null = null;

  /** Jobs are scoped per repo: `<cwd>/.pi/heartbeat.json` wins over global settings.
   *  Rationale: global jobs would fire in *every* pi session on the machine (chief, experts, one-off runs).
   *  A repo-local file keeps each agent's rhythm to itself. */
  const settingsOf = (): HeartbeatSettings => {
    const cwd = ctxRef?.cwd;
    if (cwd) {
      const file = join(cwd, ".pi", "heartbeat.json");
      if (existsSync(file)) {
        try { return readSettings(JSON.parse(readFileSync(file, "utf8"))); } catch { /* fall through */ }
      }
    }
    return readSettings((pi.getSettings() as Record<string, unknown> | undefined)?.heartbeat);
  };

  const log = (ev: string, data: Record<string, unknown>) => {
    try { console.error(`[heartbeat] ${ev} ${JSON.stringify(data)}`); } catch { /* ignore */ }
  };

  /** Which jobs already fired today. Persisted so a restart (or a wake from sleep) knows. */
  const statePath = () => join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "heartbeat", "state.json");
  const readState = (): Record<string, string> => {
    try { return JSON.parse(readFileSync(statePath(), "utf8")); } catch { return {}; }
  };
  const markRan = (jobName: string) => {
    try {
      const dir = join(statePath().replace(/state\.json$/, ""), "");
      mkdirSync(dir, { recursive: true });
      const st = readState();
      st[jobName] = localDate();
      writeFileSync(statePath(), JSON.stringify(st), "utf8");
    } catch { /* ignore */ }
  };
  const ranToday = (jobName: string) => readState()[jobName] === localDate();

  const fire = (job: HeartbeatJob, reason = "scheduled") => {
    const ctx = ctxRef;
    if (!ctx) return;
    if (!ctx.isIdle()) {
      const retryMin = settingsOf().retryMinutes ?? 5;
      pending = { job, tries: (pending?.tries ?? 0) + 1 };
      if (pending.tries > 12) { log("dropped_busy", { job: job.name }); pending = null; schedule(); return; }
      log("busy_retry", { job: job.name, inMin: retryMin, try: pending.tries });
      timer = setTimeout(() => fire(job), retryMin * 60_000);
      timer.unref?.();
      return;
    }
    pending = null;
    markRan(job.name);
    const run = async () => {
      if (job.model && ctx.model) {
        const spec = parseModel(job.model);
        // setModel needs the full Model from the registry: a bare {provider,id} is accepted but
        // crashes the request ("Cannot read properties of undefined (reading 'includes')").
        const registry = (ctx as { modelRegistry?: { find: (p: string, id: string) => unknown } }).modelRegistry;
        const target = spec && registry ? (registry.find(spec.provider, spec.id) as AnyModel | undefined) : undefined;
        if (!target && spec) log("model_not_found", { model: job.model });
        if (target && (target.provider !== ctx.model.provider || target.id !== ctx.model.id)) {
          const ok = await pi.setModel(target as never).catch(() => false);
          if (ok) restore = { model: ctx.model as AnyModel };
        }
      }
      log("fired", { job: job.name, model: job.model ?? "session", reason });
      pi.sendMessage({ customType: "heartbeat", content: job.prompt, display: true, details: { origin: "agent:heartbeat", job: job.name } }, { triggerTurn: true });
    };
    void run();
    schedule();
  };

  const schedule = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    const s = settingsOf();
    if (s.enabled === false || !s.jobs?.length) return;
    let best: { job: HeartbeatJob; ms: number } | null = null;
    const now = new Date();
    for (const job of s.jobs) {
      const ms = msUntilNext(job.at, job.days ?? [], now);
      if (ms !== null && (!best || ms < best.ms)) best = { job, ms };
    }
    if (!best) return;
    // Chunk long waits so wall-clock drift / DST stay honest.
    const wait = Math.min(best.ms, MAX_TIMEOUT);
    log("scheduled", { job: best.job.name, at: best.job.at, inMin: Math.round(best.ms / 60_000) });
    timer = setTimeout(() => (best!.ms <= MAX_TIMEOUT ? fire(best!.job) : schedule()), wait);
    timer.unref?.();
  };

  pi.on("session_start", async (_e, ctx) => {
    ctxRef = ctx;
    // Catch-up: the machine may have been asleep when a job was due (the Mini sleeps aggressively).
    // If today's slot has passed and the job has not run today, run it now instead of silently skipping.
    const now = new Date();
    for (const job of settingsOf().jobs ?? []) {
      if (ranToday(job.name)) continue;
      const due = todayOccurrenceMs(job.at, now);
      if (due === null || due > now.getTime()) continue;
      log("catch_up", { job: job.name, at: job.at, lateMin: Math.round((now.getTime() - due) / 60000) });
      markRan(job.name);
      fire(job, "catch-up");
      break; // one at a time: keep the wake-up cheap
    }
    schedule();
  });
  pi.on("agent_settled", async () => {
    if (restore) { await pi.setModel(restore.model as never).catch(() => false); restore = null; }
    if (pending) { const p = pending; pending = null; fire(p.job); return; }
    // Pick up settings edits (jobs added/removed while a run was in flight) without waiting for a reload.
    schedule();
  });
  pi.on("session_shutdown", async () => { if (timer) clearTimeout(timer); timer = null; pending = null; });

  pi.registerCommand("heartbeat", {
    description: "Show the heartbeat schedule, or run a job now: heartbeat run <name>",
    handler: async (args, ctx) => {
      const s = settingsOf();
      const say = (text: string) => { try { ctx.ui.notify(text, "info"); } catch { /* headless */ } };
      if (args.trim().startsWith("run ")) {
        const name = args.trim().slice(4).trim();
        const job = s.jobs?.find((j) => j.name === name);
        if (!job) return say(`没有名为 ${name} 的任务`);
        if (!ctx.isIdle()) return say("当前有任务在运行");
        fire(job);
        return say(`已触发 ${name}`);
      }
      const now = new Date();
      const lines = (s.jobs ?? []).map((j) => {
        const ms = msUntilNext(j.at, j.days ?? [], now);
        return `- ${j.name}: ${j.at}${j.days?.length ? ` (周${j.days.join("")})` : ""} → ${ms === null ? "无效时间" : `${Math.round(ms / 60_000)} 分钟后`}${j.model ? ` · ${j.model}` : ""}`;
      });
      say(s.enabled === false ? "heartbeat 已停用" : lines.length ? `下次触发（现在 ${hhmm(now)}）：\n${lines.join("\n")}` : "没有任务");
    },
  });

  pi.registerTool({
    name: "heartbeat_next",
    label: "Heartbeat: next runs",
    description: "List the scheduled heartbeat jobs and when each fires next.",
    parameters: Type.Object({}),
    async execute() {
      const now = new Date();
      const s = settingsOf();
      const text = (s.jobs ?? []).map((j) => `${j.name} ${j.at}${j.days?.length ? ` 周${j.days.join("/")}` : ""} → ${Math.round((msUntilNext(j.at, j.days ?? [], now) ?? -1) / 60_000)} 分钟后`).join("\n");
      return { content: [{ type: "text" as const, text: text || "没有任务" }], details: {} };
    },
  });
}
