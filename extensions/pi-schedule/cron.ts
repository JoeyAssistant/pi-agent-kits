/**
 * Standard 5-field cron: minute hour day-of-month month day-of-week.
 *
 * Each field takes `*`, a number, `a-b`, a step (`* /n`, `a-b/n`, `a/n`), and comma lists of those.
 * Day-of-week is 0-7 with both 0 and 7 meaning Sunday. Day-of-month and day-of-week, when both
 * are restricted, are OR-ed (the usual cron rule). Times are local.
 */

export interface CronSpec {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;     // 1-31; empty = "*"
  months: Set<number>;   // 1-12; empty = "*"
  weekdays: Set<number>; // 0-6; empty = "*"
}

export type ParseResult = { ok: true; spec: CronSpec } | { ok: false; error: string };

const FIELD_RANGES: [string, number, number][] = [
  ["分钟", 0, 59],
  ["小时", 0, 23],
  ["日", 1, 31],
  ["月", 1, 12],
  ["周", 0, 7],
];

function parseField(text: string, lo: number, hi: number): Set<number> | null {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    if (!part) return null;
    const [rangePart, stepPart, extra] = part.split("/");
    if (extra !== undefined) return null;
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) return null;
      step = Number(stepPart);
      if (step < 1) return null;
    }
    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = lo;
      end = hi;
    } else if (/^\d+$/.test(rangePart)) {
      start = Number(rangePart);
      end = stepPart === undefined ? start : hi;
    } else {
      const m = /^(\d+)-(\d+)$/.exec(rangePart);
      if (!m) return null;
      start = Number(m[1]);
      end = Number(m[2]);
    }
    if (start < lo || end > hi || start > end) return null;
    for (let v = start; v <= end; v += step) out.add(v);
  }
  return out.size ? out : null;
}

export function parseCron(expr: string): ParseResult {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return { ok: false, error: "cron 要 5 段：分 时 日 月 周" };
  const sets: Set<number>[] = [];
  for (let i = 0; i < 5; i++) {
    const [name, lo, hi] = FIELD_RANGES[i]!;
    const set = parseField(fields[i]!, lo, hi);
    if (!set) return { ok: false, error: `${name}段「${fields[i]}」不合法` };
    sets.push(set);
  }
  const [minutes, hours, days, months, rawWeekdays] = sets as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  const weekdays = new Set<number>();
  for (const w of rawWeekdays) weekdays.add(w === 7 ? 0 : w);
  const star = (s: Set<number>, lo: number, hi: number) => s.size === hi - lo + 1 && [...s].every((v) => v >= lo && v <= hi);
  return {
    ok: true,
    spec: {
      minutes,
      hours,
      days: star(days, 1, 31) ? new Set() : days,
      months: star(months, 1, 12) ? new Set() : months,
      weekdays: star(weekdays, 0, 6) ? new Set() : weekdays,
    },
  };
}

function dayMatches(spec: CronSpec, d: Date): boolean {
  const month = d.getMonth() + 1;
  if (spec.months.size && !spec.months.has(month)) return false;
  const domOk = spec.days.size ? spec.days.has(d.getDate()) : true;
  const dowOk = spec.weekdays.size ? spec.weekdays.has(d.getDay()) : true;
  if (spec.days.size && spec.weekdays.size) return domOk || dowOk;
  return domOk && dowOk;
}

/** The first time strictly after `from` that matches the spec, or null when none is found. */
export function nextRun(spec: CronSpec, from: Date, horizonDays = 366 * 4): Date | null {
  const base = new Date(from.getTime());
  base.setSeconds(0, 0);
  base.setMinutes(base.getMinutes() + 1);
  for (let day = 0; day <= horizonDays; day++) {
    const date = new Date(base.getFullYear(), base.getMonth(), base.getDate() + day);
    if (!dayMatches(spec, date)) continue;
    for (let h = 0; h < 24; h++) {
      if (!spec.hours.has(h)) continue;
      for (let m = 0; m < 60; m++) {
        if (!spec.minutes.has(m)) continue;
        const candidate = new Date(date.getFullYear(), date.getMonth(), date.getDate(), h, m);
        if (candidate.getTime() >= base.getTime()) return candidate;
      }
    }
  }
  return null;
}
