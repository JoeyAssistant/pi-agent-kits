/**
 * pi-schedule — a session that sends itself a configured message on a cron schedule.
 *
 *   /schedule <cron> <message>   turn on (or change) this session's scheduled message
 *   /schedule off                turn it off
 *   /schedule                    show the current schedule and when it fires next
 *
 * One schedule per session, keyed by its session file (`~/.pi/agent/schedule/schedules.json`);
 * pi-web's Settings › Schedule edits the same file. A tick that finds the session busy (a run in
 * progress) is skipped rather than queued. While a schedule is on the extension registers a
 * pi-web liveness provider, so the host does not shut the session down on idle.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { nextRun, parseCron, type CronSpec } from "./cron.js";
import { resolveHome, scheduleFor, setSchedule, type ScheduleEntry } from "./schedules.js";

const CUSTOM_TYPE = "schedule-message";
const LIVENESS_REGISTRY_KEY = "@agegr/pi-web/session-liveness/v1";
const LIVENESS_REGISTRY_SYMBOL = Symbol.for(LIVENESS_REGISTRY_KEY);
/** setTimeout caps out near 2^31-1 ms (~24.8 days); longer waits re-arm. */
const MAX_TIMER_MS = 24 * 24 * 60 * 60 * 1000;

interface TimerState {
  timer: ReturnType<typeof setTimeout> | null;
  spec: CronSpec | null;
  nextAt: Date | null;
  unregisterLiveness: (() => void) | null;
}

function livenessRegistry(): { register?: (provider: unknown) => () => void } | undefined {
  const g = globalThis as Record<symbol | string, unknown>;
  return (g[LIVENESS_REGISTRY_SYMBOL] ?? g[LIVENESS_REGISTRY_KEY]) as { register?: (provider: unknown) => () => void } | undefined;
}

export default function piSchedule(pi: ExtensionAPI): void {
  let ctx: ExtensionContext | null = null;
  const state: TimerState = { timer: null, spec: null, nextAt: null, unregisterLiveness: null };

  const home = () => resolveHome(process.env);

  const sessionFile = (): string | null => ctx?.sessionManager?.getSessionFile?.() ?? null;

  const clearTimer = (): void => {
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.spec = null;
    state.nextAt = null;
  };

  const unregisterLiveness = (): void => {
    state.unregisterLiveness?.();
    state.unregisterLiveness = null;
  };

  const registerLiveness = (enabled: boolean): void => {
    const registry = livenessRegistry();
    const c = ctx;
    if (!registry?.register || !c) return;
    unregisterLiveness();
    state.unregisterLiveness = registry.register({
      name: "pi-schedule",
      sessionId: c.sessionManager.getSessionId(),
      sessionFile: sessionFile() ?? undefined,
      isActive: () => enabled,
    });
  };

  const say = (text: string, level: "info" | "warning" = "info"): void => {
    ctx?.ui?.notify?.(text, level);
  };

  /** The schedule currently affecting this session: the file's entry, if the session has a file. */
  const currentEntry = (): ScheduleEntry | null => scheduleFor(home(), sessionFile());

  const nextFireText = (): string => {
    if (!state.nextAt) return "";
    const d = state.nextAt;
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  function arm(): void {
    clearTimer();
    const entry = currentEntry();
    if (!entry?.enabled) { unregisterLiveness(); return; }
    const parsed = parseCron(entry.cron);
    if (!parsed.ok) { say(`⚠️ 定时消息的 cron 不合法：${parsed.error}`, "warning"); unregisterLiveness(); return; }
    state.spec = parsed.spec;
    state.nextAt = nextRun(parsed.spec, new Date());
    if (!state.nextAt) { say("⚠️ 定时消息的 cron 没有下一次触发时间", "warning"); unregisterLiveness(); return; }
    registerLiveness(true);
    scheduleNext(entry);
  }

  function scheduleNext(entry: ScheduleEntry): void {
    if (!state.nextAt) return;
    const wait = state.nextAt.getTime() - Date.now();
    if (wait > MAX_TIMER_MS) {
      state.timer = setTimeout(() => scheduleNext(entry), MAX_TIMER_MS);
      return;
    }
    state.timer = setTimeout(() => tick(entry), Math.max(0, wait));
  }

  function tick(entry: ScheduleEntry): void {
    state.timer = null;
    const c = ctx;
    const busy = c ? !c.isIdle() : false;
    if (!busy && c && entry.message) {
      try {
        pi.sendMessage(
          { customType: CUSTOM_TYPE, content: `[定时消息] ${entry.message}`, display: true, details: { schedule: true } },
          { triggerTurn: true },
        );
      } catch (e) {
        say(`⚠️ 定时消息发送失败：${e instanceof Error ? e.message : String(e)}`, "warning");
      }
    }
    // Re-read the file: the schedule may have been changed since this tick was armed.
    const fresh = currentEntry();
    if (!fresh?.enabled || !state.spec) { clearTimer(); unregisterLiveness(); return; }
    state.nextAt = nextRun(state.spec, new Date());
    if (state.nextAt) scheduleNext(fresh);
  }

  pi.on("session_start", async (_event, c) => {
    ctx = c;
    arm();
  });

  pi.on("session_shutdown", async () => {
    clearTimer();
    unregisterLiveness();
  });

  const USAGE = "用法：/schedule <cron> <消息>（如 /schedule 0 * * * * 检查闭环进度）· /schedule off · /schedule";

  pi.registerCommand("schedule", {
    description: "定时消息：/schedule <cron> <消息> 开启或修改 · /schedule off 关闭 · /schedule 查看",
    handler: async (args, c) => {
      ctx = c;
      const raw = args.trim();
      if (!raw) {
        const entry = currentEntry();
        if (!entry?.enabled) return say("定时消息：未开启");
        return say(`定时消息：开启 · cron「${entry.cron}」· 下次 ${nextFireText() || "未知"}\n消息：${entry.message}`);
      }
      if (raw === "reload") {
        // pi-web's Settings page saved the file; re-read and re-arm.
        arm();
        const entry = currentEntry();
        return say(entry?.enabled ? `定时消息：已生效 · 下次 ${nextFireText()}` : "定时消息：未开启");
      }
      if (raw === "off") {
        const entry = currentEntry();
        if (!entry) return say("定时消息：本来就没有");
        const r = setSchedule(home(), sessionFile(), { enabled: false, cron: entry.cron, message: entry.message });
        if (!r.ok) return say(`⚠️ ${r.reason}`, "warning");
        arm();
        return say("定时消息：已关闭");
      }
      const tokens = raw.split(/\s+/);
      if (tokens.length < 6) return say(USAGE);
      const cron = tokens.slice(0, 5).join(" ");
      const message = tokens.slice(5).join(" ");
      const r = setSchedule(home(), sessionFile(), { enabled: true, cron, message });
      if (!r.ok) return say(`⚠️ ${r.reason}`, "warning");
      arm();
      say(`定时消息：已开启 · cron「${cron}」· 下次 ${nextFireText()}`, "info");
    },
  });

}
