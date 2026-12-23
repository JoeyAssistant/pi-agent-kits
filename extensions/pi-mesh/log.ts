/**
 * Structured JSON-line logger. File is created 0600 and rotated by line count.
 * Debug events are dropped unless `debug` is on. Never throws into the caller.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { dirname } from "node:path";

const MAX_LINES = 2000;

export class MeshLogger {
  private readonly path: string | undefined;
  readonly debug: boolean;

  constructor(opts: { path?: string; debug?: boolean } = {}) {
    this.path = opts.path;
    this.debug = opts.debug ?? false;
    if (this.path) {
      try {
        mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
        if (!existsSync(this.path)) { closeSync(openSync(this.path, "w", 0o600)); }
        chmodSync(this.path, 0o600);
      } catch { /* logging must never break the host */ }
    }
  }

  /** Record an event. `data` must not contain secrets. */
  log(ev: string, data: Record<string, unknown> = {}): void {
    if (!this.path) return;
    try {
      const line = JSON.stringify({ t: new Date().toISOString(), ev, ...data });
      appendFileSync(this.path, line + "\n");
      const st = statSync(this.path);
      if (st.size > 1024 * 1024) this.rotate();
    } catch { /* ignore */ }
  }

  /** Debug-level event; dropped unless debug is on. */
  dbg(ev: string, data: Record<string, unknown> = {}): void {
    if (this.debug) this.log(ev, data);
  }

  /** Strip obvious secrets from a record before logging. */
  static scrub(data: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) out[k] = /token|secret|password|key/i.test(k) ? "***" : v;
    return out;
  }

  private rotate(): void {
    if (!this.path) return;
    try {
      const lines = readFileSync(this.path, "utf8").split("\n").filter(Boolean);
      writeFileSync(this.path, lines.slice(-MAX_LINES).join("\n") + "\n", { mode: 0o600 });
    } catch { /* ignore */ }
  }
}
