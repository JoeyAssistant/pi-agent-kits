/**
 * Which sessions have a scheduled message, and what it is.
 *
 * `<home>/schedules.json` = `{ "<sessionFile>": { enabled, cron, message, at } }` — keyed by the
 * session file, like pi-mesh's registrations: a schedule belongs to one session, and every pi that
 * opens that session (terminal, pi-web after a restart) picks it up. pi-web's Settings › Schedule
 * reads and writes the same file; the extension owns behaviour, the host only edits the file.
 */
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseCron } from "./cron.js";

export interface ScheduleEntry {
  enabled: boolean;
  cron: string;
  message: string;
  /** When the person last set it. */
  at: string;
}

export type Schedules = Record<string, ScheduleEntry>;

/** `PI_SCHEDULE_HOME`, else `<PI_CODING_AGENT_DIR or ~/.pi/agent>/schedule`. */
export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PI_SCHEDULE_HOME) return env.PI_SCHEDULE_HOME;
  const agentDir = env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(agentDir, "schedule");
}

export function schedulesPath(home: string): string {
  return join(home, "schedules.json");
}

/** A session file as a key: same normalisation as pi-mesh's registrations. */
export function sessionKey(sessionFile: string | null | undefined): string | null {
  if (!sessionFile) return null;
  const key = sessionFile.trim();
  return key ? join(key) : null;
}

function atomicWrite(path: string, content: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  closeSync(openSync(tmp, "w", mode));
  writeFileSync(tmp, content);
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

export function readSchedules(home: string): Schedules {
  const path = schedulesPath(home);
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Schedules = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const v = value as Partial<ScheduleEntry> | null;
      if (!v || typeof v !== "object") continue;
      const enabled = v.enabled === true;
      const cron = typeof v.cron === "string" ? v.cron.trim() : "";
      const message = typeof v.message === "string" ? v.message : "";
      if (!cron || !message) continue;
      out[join(key)] = { enabled, cron, message, at: typeof v.at === "string" ? v.at : "" };
    }
    return out;
  } catch {
    return {};
  }
}

function writeSchedules(home: string, schedules: Schedules): void {
  atomicWrite(schedulesPath(home), `${JSON.stringify(schedules, null, 2)}\n`, 0o600);
}

export function scheduleFor(home: string, sessionFile: string | null | undefined): ScheduleEntry | null {
  const key = sessionKey(sessionFile);
  return key ? readSchedules(home)[key] ?? null : null;
}

export type SetResult = { ok: true; entry: ScheduleEntry } | { ok: false; reason: string };

/** Set (or replace) one session's schedule. An enabled entry needs a valid cron and a message. */
export function setSchedule(home: string, sessionFile: string | null | undefined, input: { enabled: boolean; cron: string; message: string }): SetResult {
  const key = sessionKey(sessionFile);
  if (!key) return { ok: false, reason: "这条会话还没有保存，无法设置" };
  const cron = input.cron.trim();
  const message = input.message.trim();
  if (input.enabled) {
    if (!cron) return { ok: false, reason: "缺少 cron 表达式" };
    const parsed = parseCron(cron);
    if (!parsed.ok) return { ok: false, reason: parsed.error };
    if (!message) return { ok: false, reason: "缺少要发送的消息" };
  }
  // A disabled entry is not validated: turning the switch off must work whatever the cron says.
  const entry: ScheduleEntry = { enabled: input.enabled, cron, message, at: new Date().toISOString() };
  const schedules = readSchedules(home);
  schedules[key] = entry;
  writeSchedules(home, schedules);
  return { ok: true, entry };
}

export function removeSchedule(home: string, sessionFile: string | null | undefined): boolean {
  const key = sessionKey(sessionFile);
  if (!key) return false;
  const schedules = readSchedules(home);
  if (!(key in schedules)) return false;
  delete schedules[key];
  writeSchedules(home, schedules);
  return true;
}

/** Forget entries whose session file is gone. Returns how many were dropped. */
export function pruneSchedules(home: string, exists: (file: string) => boolean = existsSync): number {
  const schedules = readSchedules(home);
  let dropped = 0;
  for (const key of Object.keys(schedules)) {
    if (!exists(key)) {
      delete schedules[key];
      dropped++;
    }
  }
  if (dropped) writeSchedules(home, schedules);
  return dropped;
}

/** Sessions a restart should reopen: those whose schedule is on. */
export function scheduleClaimedSessionFiles(home: string): string[] {
  return Object.entries(readSchedules(home))
    .filter(([, entry]) => entry.enabled)
    .map(([key]) => key);
}
