import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { PROTOCOL_VERSION, type Limits } from "../protocol.js";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Test homes live under /tmp: macOS refuses Unix sockets inside the per-user TMPDIR (/var/folders) with EACCES. */
export function tmpHome(): string {
  return mkdtempSync("/tmp/pi-mesh-test-");
}

export function cleanup(home: string): void {
  rmSync(home, { recursive: true, force: true });
}

export const fastLimits = (over: Partial<Limits> = {}): Limits => ({
  maxLineBytes: 64 * 1024,
  firstLineMs: 2_000,
  idleMs: 10_000,
  maxConns: 8,
  maxQueue: 3,
  maxInflightPerPeer: 3,
  ratePerMin: 5,
  rateWindowMs: 60_000,
  hopLimit: 2,
  dedupeMs: 60_000,
  maxSeen: 4096,
  maxRateKeys: 1024,
  maxTextBytes: 1024,
  connectMs: 300,
  defaultAskWaitMs: 1_500,
  ...over,
});

/** Raw test client: one connection, line-based, predicate waits. `name` is sent with the auth line (omit = legacy anonymous client). */
export interface RawClient {
  send(obj: unknown): void;
  next<T = Record<string, any>>(pred: (m: T) => boolean, ms?: number): Promise<T>;
  lines: Record<string, any>[];
  close(): void;
  sock: Socket;
}

export function rawClient(sockPath: string, token: string, name?: string): Promise<RawClient> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(sockPath);
    const lines: Record<string, any>[] = [];
    const waiters: Array<{ pred: (m: any) => boolean; resolve: (m: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }> = [];
    let buf = "";
    sock.on("connect", () => {
      sock.write(JSON.stringify(name ? { type: "auth", token, name } : { type: "auth", token }) + "\n");
      const c: RawClient = {
        sock, lines,
        send: (obj) => sock.write(JSON.stringify(obj) + "\n"),
        next: <T>(pred: (m: T) => boolean, ms = 2000) => new Promise<T>((res, rej) => {
          const existing = lines.find((l) => pred(l as unknown as T));
          if (existing) { lines.splice(lines.indexOf(existing), 1); return res(existing as unknown as T); }
          const w = { pred: pred as (m: any) => boolean, resolve: res as (m: any) => void, reject: rej, timer: setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); rej(new Error("rawClient timeout")); }, ms) };
          waiters.push(w);
        }),
        close: () => sock.end(),
      };
      c.next((m) => m.type === "hello").then(() => resolve(c), (e) => { sock.destroy(); reject(e); });
    });
    sock.on("close", () => { for (const w of waiters.splice(0)) { clearTimeout(w.timer); w.reject(new Error("connection closed")); } });
    sock.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line) continue;
        let m: any; try { m = JSON.parse(line); } catch { continue; }
        const w = waiters.find((x) => x.pred(m));
        if (w) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(m); } else lines.push(m);
      }
    });
    sock.on("error", reject);
  });
}

export const version = PROTOCOL_VERSION;

/** Poll until `pred` is true; throws after `ms`. */
export async function waitFor(pred: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now();
  while (!pred()) { if (Date.now() - t0 > ms) throw new Error("waitFor timeout"); await sleep(10); }
}
