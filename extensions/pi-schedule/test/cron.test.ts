/** Cron parsing and the next firing time. */
import { describe, expect, it } from "vitest";
import { nextRun, parseCron } from "../cron.js";

function at(y: number, mo: number, d: number, h: number, mi: number, s = 0): Date {
  return new Date(y, mo - 1, d, h, mi, s);
}

function nextOrThrow(expr: string, from: Date): Date {
  const p = parseCron(expr);
  if (!p.ok) throw new Error(p.error);
  const n = nextRun(p.spec, from);
  if (!n) throw new Error("no next run");
  return n;
}

describe("parseCron", () => {
  it("accepts the five standard fields and rejects anything else", () => {
    expect(parseCron("* * * * *").ok).toBe(true);
    expect(parseCron("0 * * * *").ok).toBe(true);
    expect(parseCron("*/5 9-17 * * 1-5").ok).toBe(true);
    expect(parseCron("0,30 8,20 1 1 *").ok).toBe(true);
    for (const bad of ["", "* * * *", "* * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 8", "x * * * *", "*/0 * * * *", "1-2-3 * * * *"]) {
      expect(parseCron(bad).ok, bad).toBe(false);
    }
  });
  it("gives a readable error naming the field", () => {
    const p = parseCron("* 25 * * *");
    expect(p.ok).toBe(false);
    if (!p.ok) expect(p.error).toContain("小时");
  });
});

describe("nextRun", () => {
  it("every minute", () => {
    expect(nextOrThrow("* * * * *", at(2027, 1, 3, 10, 0, 30))).toEqual(at(2027, 1, 3, 10, 1));
  });
  it("hourly on the hour", () => {
    expect(nextOrThrow("0 * * * *", at(2027, 1, 3, 10, 15))).toEqual(at(2027, 1, 3, 11, 0));
    expect(nextOrThrow("0 * * * *", at(2027, 1, 3, 10, 0))).toEqual(at(2027, 1, 3, 11, 0));
  });
  it("every five minutes", () => {
    expect(nextOrThrow("*/5 * * * *", at(2027, 1, 3, 10, 2))).toEqual(at(2027, 1, 3, 10, 5));
  });
  it("hour nor minute step with a range", () => {
    expect(nextOrThrow("*/15 9-17 * * *", at(2027, 1, 3, 17, 45))).toEqual(at(2027, 1, 4, 9, 0));
  });
  it("weekdays at a time", () => {
    // 2027-01-02 is a Saturday; next weekday 09:00 is Monday the 4th.
    expect(nextOrThrow("0 9 * * 1-5", at(2027, 1, 2, 12, 0))).toEqual(at(2027, 1, 4, 9, 0));
  });
  it("Sunday can be 0 or 7", () => {
    const sunday = at(2027, 1, 3, 9, 0); // 2027-01-03 is a Sunday
    expect(nextOrThrow("0 9 * * 0", at(2027, 1, 2, 12, 0))).toEqual(sunday);
    expect(nextOrThrow("0 9 * * 7", at(2027, 1, 2, 12, 0))).toEqual(sunday);
  });
  it("day-of-month and day-of-week are OR-ed when both are restricted", () => {
    // 1st of the month OR a Monday: 2027-01-04 is the first Monday after 01-02.
    expect(nextOrThrow("0 9 1 * 1", at(2027, 1, 2, 12, 0))).toEqual(at(2027, 1, 4, 9, 0));
    expect(nextOrThrow("0 9 1 * 1", at(2027, 1, 4, 12, 0))).toEqual(at(2027, 1, 11, 9, 0));
    expect(nextOrThrow("0 9 1 * 1", at(2027, 1, 25, 12, 0))).toEqual(at(2027, 2, 1, 9, 0));
  });
  it("a date that only exists in some years", () => {
    expect(nextOrThrow("0 0 29 2 *", at(2027, 1, 1, 0, 0))).toEqual(at(2028, 2, 29, 0, 0));
  });
  it("returns null when nothing matches within the horizon", () => {
    const p = parseCron("0 0 30 2 *");
    expect(p.ok).toBe(true);
    if (p.ok) expect(nextRun(p.spec, at(2027, 1, 1, 0, 0))).toBeNull();
  });
});
