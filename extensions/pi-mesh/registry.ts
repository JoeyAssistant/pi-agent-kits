/**
 * Node registry backed by files under `<home>/nodes/`.
 * - One JSON record per node, written atomically (tmp + rename), mode 0600, dir 0700.
 * - Liveness is checked at read time: record pid alive AND socket connectable.
 * - Stale records (dead pid) are garbage-collected on every list.
 * - A name is "taken" when its record's pid is alive — regardless of socket state — so a
 *   starting node is never shadowed by a second process with the same name.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { atomicWrite, ensureDir, nodePaths } from "./config.js";
import { CAPS, PROTOCOL_VERSION } from "./protocol.js";

export interface NodeRecord {
  name: string;
  instanceId: string;
  pid: number;
  startedAt: string;
  sock: string;
  cwd: string;
  model?: string;
  protocolVersion: number;
  caps: string[];
}

export interface Peer {
  name: string;
  record: NodeRecord;
  online: boolean;
  error?: string;
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Try to connect to a Unix socket; resolve true on connect, false on error/timeout. Never rejects. */
export function probeSocket(sock: string, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v: boolean) => { if (!done) { done = true; resolve(v); } };
    if (!existsSync(sock)) return fin(false);
    let s: ReturnType<typeof createConnection>;
    try { s = createConnection(sock); } catch { return fin(false); }
    const t = setTimeout(() => { s.destroy(); fin(false); }, ms);
    s.on("connect", () => { clearTimeout(t); s.destroy(); fin(true); });
    s.on("error", () => { clearTimeout(t); fin(false); });
  });
}

export function makeRecord(input: { name: string; sock: string; cwd: string; model?: string }): NodeRecord {
  return {
    name: input.name,
    instanceId: Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString("hex"),
    pid: process.pid,
    startedAt: new Date().toISOString(),
    sock: input.sock,
    cwd: input.cwd,
    model: input.model,
    protocolVersion: PROTOCOL_VERSION,
    caps: [...CAPS],
  };
}

export class Registry {
  constructor(private readonly _home: string, private readonly dbg: (ev: string, data?: Record<string, unknown>) => void = () => {}) {}

  get home(): string { return this._home; }

  paths(name: string) { return nodePaths(this.home, name); }

  write(rec: NodeRecord): void {
    const p = this.paths(rec.name);
    ensureDir(p.dir);
    atomicWrite(p.record, JSON.stringify(rec, null, 2) + "\n", 0o600);
    this.dbg("registry_write", { name: rec.name, pid: rec.pid });
  }

  remove(name: string): void {
    try { rmSync(this.paths(name).record, { force: true }); } catch { /* ignore */ }
  }

  /** Read a single record (no liveness check). */
  get(name: string): NodeRecord | undefined {
    const p = this.paths(name).record;
    if (!existsSync(p)) return undefined;
    try { return this.decode(readFileSync(p, "utf8")); } catch { return undefined; }
  }

  readAll(): NodeRecord[] {
    const dir = nodePaths(this.home, "_").dir;
    if (!existsSync(dir)) return [];
    const out: NodeRecord[] = [];
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      try { const r = this.decode(readFileSync(`${dir}/${f}`, "utf8")); if (r) out.push(r); } catch { /* skip */ }
    }
    return out;
  }

  /** Remove records whose pid is gone. Returns removed names. */
  gc(): string[] {
    const removed: string[] = [];
    for (const r of this.readAll()) {
      if (r.pid === process.pid) continue;
      if (!pidAlive(r.pid)) { this.remove(r.name); removed.push(r.name); }
    }
    if (removed.length) this.dbg("registry_gc", { removed });
    return removed;
  }

  /** True if a live process already holds this name, or someone is already serving on its socket. */
  async isNameTaken(name: string): Promise<boolean> {
    const r = this.get(name);
    if (!r) return false;
    if (r.pid !== process.pid && pidAlive(r.pid)) return true;
    return probeSocket(r.sock, 300);
  }

  /** List peers with online status (probed in parallel). */
  async list(exclude?: string): Promise<Peer[]> {
    this.gc();
    const recs = this.readAll().filter((r) => r.name !== exclude);
    return Promise.all(recs.map(async (record): Promise<Peer> => {
      const online = await probeSocket(record.sock, 300);
      return online ? { name: record.name, record, online: true } : { name: record.name, record, online: false, error: `pid ${record.pid} 存活但 socket 连不上（可能正在启动或刚退出）` };
    }));
  }

  private decode(s: string): NodeRecord | undefined {
    const v = JSON.parse(s) as Record<string, unknown>;
    if (typeof v.name !== "string" || typeof v.pid !== "number" || typeof v.sock !== "string") return undefined;
    return v as unknown as NodeRecord;
  }
}
