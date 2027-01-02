/** The session → schedule store: `schedules.json` under the schedule home. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  pruneSchedules, readSchedules, removeSchedule, resolveHome, scheduleClaimedSessionFiles,
  scheduleFor, schedulesPath, sessionKey, setSchedule,
} from "../schedules.js";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "schedule-home-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const S = "/sessions/one.jsonl";

describe("resolveHome", () => {
  it("honours PI_SCHEDULE_HOME, then the agent dir", () => {
    expect(resolveHome({ PI_SCHEDULE_HOME: "/x" } as NodeJS.ProcessEnv)).toBe("/x");
    expect(resolveHome({ PI_CODING_AGENT_DIR: "/agent" } as NodeJS.ProcessEnv)).toBe(join("/agent", "schedule"));
    expect(resolveHome({} as NodeJS.ProcessEnv)).toMatch(/[/\\]\.pi[/\\]agent[/\\]schedule$/);
  });
});

describe("schedules", () => {
  it("round-trips one session's schedule and keys it by session file", () => {
    expect(schedulesPath(home)).toBe(join(home, "schedules.json"));
    expect(sessionKey(null)).toBeNull();
    expect(sessionKey("  ")).toBeNull();
    expect(scheduleFor(home, S)).toBeNull();

    const r = setSchedule(home, S, { enabled: true, cron: "0 * * * *", message: "检查闭环" });
    expect(r.ok).toBe(true);
    expect(scheduleFor(home, S)).toMatchObject({ enabled: true, cron: "0 * * * *", message: "检查闭环" });
    expect(statSync(schedulesPath(home)).mode & 0o777).toBe(0o600);

    expect(setSchedule(home, S, { enabled: false, cron: "0 * * * *", message: "检查闭环" }).ok).toBe(true);
    expect(scheduleFor(home, S)?.enabled).toBe(false);
    expect(scheduleFor(home, "/other.jsonl")).toBeNull();
  });

  it("refuses an enabled schedule with a bad cron or no message, without writing", () => {
    expect(setSchedule(home, S, { enabled: true, cron: "", message: "x" }).ok).toBe(false);
    expect(setSchedule(home, S, { enabled: true, cron: "bad", message: "x" }).ok).toBe(false);
    expect(setSchedule(home, S, { enabled: true, cron: "0 * * * *", message: "   " }).ok).toBe(false);
    expect(setSchedule(home, null, { enabled: true, cron: "0 * * * *", message: "x" }).ok).toBe(false);
    expect(existsSync(schedulesPath(home))).toBe(false);
  });

  it("allows a disabled entry to keep an invalid cron from an old file", () => {
    writeFileSync(schedulesPath(home), JSON.stringify({ [S]: { enabled: false, cron: "bad", message: "m", at: "" } }));
    expect(readSchedules(home)[S]?.enabled).toBe(false);
    expect(setSchedule(home, S, { enabled: false, cron: "bad", message: "m" }).ok).toBe(true);
  });

  it("ignores garbage in the file", () => {
    writeFileSync(schedulesPath(home), "not json");
    expect(readSchedules(home)).toEqual({});
    writeFileSync(schedulesPath(home), JSON.stringify({ [S]: { enabled: true, cron: "0 * * * *", message: "" }, "/empty.jsonl": null }));
    expect(readSchedules(home)).toEqual({});
  });

  it("removes, prunes and lists the enabled ones for a restart", () => {
    setSchedule(home, "/a.jsonl", { enabled: true, cron: "0 * * * *", message: "a" });
    setSchedule(home, "/b.jsonl", { enabled: false, cron: "0 * * * *", message: "b" });
    setSchedule(home, "/c.jsonl", { enabled: true, cron: "0 * * * *", message: "c" });
    expect(scheduleClaimedSessionFiles(home).sort()).toEqual(["/a.jsonl", "/c.jsonl"]);

    expect(removeSchedule(home, "/b.jsonl")).toBe(true);
    expect(removeSchedule(home, "/b.jsonl")).toBe(false);

    const keep = (f: string) => f !== "/c.jsonl";
    expect(pruneSchedules(home, keep)).toBe(1);
    expect(scheduleFor(home, "/c.jsonl")).toBeNull();
    expect(scheduleFor(home, "/a.jsonl")).not.toBeNull();
    // A file that vanished after listing does not reappear.
    expect(readFileSync(schedulesPath(home), "utf8")).not.toContain("/c.jsonl");
  });
});
