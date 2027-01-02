/**
 * Node registry backed by files under `<home>/nodes/`.
 * - One JSON record per node, written atomically (tmp + rename), mode 0600, dir 0700.
 * - Liveness is one thing: can the node's socket be connected to. A node listens before it writes
 *   its record, so a record that cannot be reached belongs to a node that is gone. The record names
 *   the session, never a pid: under one host (pi-web) every node shares a process, so a pid says
 *   nothing about which node is alive.
 * - Stale records (socket refused or gone) are garbage-collected on every list.
 * - A name is "taken" when something answers on its socket.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { atomicWrite, ensureDir, nodePaths } from "./config.js";
import { CAPS } from "./protocol.js";

export interface NodeRecord {
  name: string;
  instanceId: string;
  /** The pi session that runs this node; null before the session has a file. */
  sessionFile: string | null;
  startedAt: string;
  sock: string;
  cwd: string;
  model?: string;
  caps: string[];
}

export interface Peer {
  name: string;
  record: NodeRecord;
  online: boolean;
  error?: string;
}

export type Probe = "connected" | "refused" | "missing" | "timeout" | "error";

/** Short id of a session file for display: the first 8 characters of its id, `-` without a file. */
export function sessionLabel(sessionFile: string | null | undefined): string {
  if (!sessionFile) return "-";
  const base = sessionFile.split("/").pop() ?? "";
  const id = base.replace(/\.jsonl$/i, "").split("_").pop() ?? "";
  return id ? id.slice(0, 8) : "-";
}

/**
 * Try to connect to a Unix socket and say what happened. Never rejects.
 * `refused` (nobody listening, or the path is not a socket at all) and `missing` (no such file) mean
 * the node is gone; the others are not proof of anything and must not be used to drop a record.
 */
export async function probeSocket(sock: string, ms: number): Promise<Probe> {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v: Probe) => { if (!done) { done = true; resolve(v); } };
    if (!existsSync(sock)) return fin("missing");
    let s: ReturnType<typeof createConnection>;
    try { s = createConnection(sock); } catch { return fin("error"); }
    const t = setTimeout(() => { s.destroy(); fin("timeout"); }, ms);
    s.on("connect", () => { clearTimeout(t); s.destroy(); fin("connected"); });
    s.on("error", (e) => {
      clearTimeout(t);
      const code = (e as NodeJS.ErrnoException).code;
      fin(code === "ECONNREFUSED" || code === "ENOTSOCK" ? "refused" : "error");
    });
  });
}

export function makeRecord(input: { name: string; sock: string; cwd: string; model?: string; sessionFile: string | null }): NodeRecord {
  return {
    name: input.name,
    instanceId: Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString("hex"),
    sessionFile: input.sessionFile,
    startedAt: new Date().toISOString(),
    sock: input.sock,
    cwd: input.cwd,
    model: input.model,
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
    this.dbg("registry_write", { name: rec.name, session: sessionLabel(rec.sessionFile) });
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

  private files(ext: ".json" | ".token"): string[] {
    const dir = nodePaths(this.home, "_").dir;
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((f) => f.endsWith(ext)).map((f) => `${dir}/${f}`);
  }

  /** Token files belong to nodes older than the tokenless protocol; nothing writes or reads them now. */
  private sweepTokens(): void {
    for (const f of this.files(".token")) { try { rmSync(f, { force: true }); } catch { /* ignore */ } }
  }

  readAll(): NodeRecord[] {
    const out: NodeRecord[] = [];
    for (const f of this.files(".json")) {
      try { const r = this.decode(readFileSync(f, "utf8")); if (r) out.push(r); } catch { /* skip */ }
    }
    return out;
  }

  /**
   * Drop records whose node is gone: the socket refuses or does not exist. A record that cannot be
   * read at all (an older format) goes too. Returns removed names.
   */
  async gc(): Promise<string[]> {
    const removed: string[] = [];
    for (const f of this.files(".json")) {
      let r: NodeRecord | undefined;
      try { r = this.decode(readFileSync(f, "utf8")); } catch { r = undefined; }
      if (!r) { try { rmSync(f, { force: true }); } catch { /* ignore */ } continue; }
      const probe = await probeSocket(r.sock, 300);
      if (probe === "refused" || probe === "missing") { this.remove(r.name); removed.push(r.name); }
    }
    this.sweepTokens();
    if (removed.length) this.dbg("registry_gc", { removed });
    return removed;
  }

  /** True when something answers on this name's socket — the only proof a node is up. */
  async isNameTaken(name: string): Promise<boolean> {
    const r = this.get(name);
    if (!r) return false;
    return (await probeSocket(r.sock, 300)) === "connected";
  }

  /** List peers with online status (probed in parallel). */
  async list(exclude?: string): Promise<Peer[]> {
    await this.gc();
    const recs = this.readAll().filter((r) => r.name !== exclude);
    return Promise.all(recs.map(async (record): Promise<Peer> => {
      const probe = await probeSocket(record.sock, 300);
      if (probe === "connected") return { name: record.name, record, online: true };
      const why = probe === "refused" || probe === "missing" ? "socket 连不上（节点已退出）" : `socket 探测${probe === "timeout" ? "超时" : "出错"}`;
      return { name: record.name, record, online: false, error: why };
    }));
  }

  private decode(s: string): NodeRecord | undefined {
    const v = JSON.parse(s) as Record<string, unknown>;
    if (typeof v.name !== "string" || typeof v.sock !== "string") return undefined;
    if (v.sessionFile !== null && typeof v.sessionFile !== "string") return undefined;
    return v as unknown as NodeRecord;
  }
}
