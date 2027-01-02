import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer, type Server } from "node:net";
import { Registry, makeRecord, probeSocket, sessionLabel } from "../registry.js";
import { ensureDir, nodePaths } from "../config.js";
import { cleanup, tmpHome } from "./helpers.js";

describe("Registry", () => {
  let home!: string;
  const servers: Server[] = [];
  beforeEach(() => { home = tmpHome(); });
  afterEach(async () => { for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r())); cleanup(home); });

  /** Listen on `name`'s socket path: a live node. */
  const listen = async (name: string): Promise<string> => {
    const p = nodePaths(home, name); ensureDir(p.dir);
    const srv = createServer(); servers.push(srv);
    await new Promise<void>((r) => srv.listen(p.sock, () => r()));
    return p.sock;
  };
  /** A socket path nobody listens on: a crashed node leaves its socket file behind (a plain file stands in for it — both are refused). */
  const staleSocket = (name: string): string => {
    const sock = nodePaths(home, name).sock; ensureDir(nodePaths(home, name).dir);
    writeFileSync(sock, "");
    return sock;
  };

  it("writes a record atomically with 0600 in a 0700 dir, naming its session instead of a pid", () => {
    const reg = new Registry(home);
    const p = nodePaths(home, "alpha");
    const rec = makeRecord({ name: "alpha", sock: p.sock, cwd: "/x", sessionFile: "/s/2026-12-30T00_00_00-000Z_01a2b3c4-5d6e-7f80-9a0b-c1d2e3f4a5b6.jsonl" });
    reg.write(rec);
    expect(existsSync(p.record)).toBe(true);
    expect(statSync(p.record).mode & 0o777).toBe(0o600);
    expect(statSync(p.dir).mode & 0o777).toBe(0o700);
    const onDisk = JSON.parse(readFileSync(p.record, "utf8"));
    expect(onDisk).toMatchObject({ name: "alpha", caps: ["ask", "tell", "cancel", "status"] });
    expect(onDisk.pid).toBeUndefined();
    expect(rec.instanceId).toHaveLength(16);
    expect(reg.get("alpha")?.sessionFile).toBe(rec.sessionFile);
  });

  it("reads all records and ignores junk", () => {
    const reg = new Registry(home);
    reg.write(makeRecord({ name: "a", sock: "/tmp/a.sock", cwd: "/a", sessionFile: null }));
    reg.write(makeRecord({ name: "b", sock: "/tmp/b.sock", cwd: "/b", sessionFile: null }));
    const dir = nodePaths(home, "x").dir;
    require("node:fs").writeFileSync(`${dir}/junk.json`, "{not json");
    expect(reg.readAll().map((r) => r.name).sort()).toEqual(["a", "b"]);
  });

  it("gc drops records nobody answers on (socket refused or gone) and unreadable files; keeps a listening one", async () => {
    const reg = new Registry(home);
    await listen("live");
    const stale = staleSocket("crashed");
    reg.write(makeRecord({ name: "live", sock: nodePaths(home, "live").sock, cwd: "/", sessionFile: null }));
    reg.write(makeRecord({ name: "crashed", sock: stale, cwd: "/", sessionFile: null }));
    reg.write(makeRecord({ name: "gone", sock: nodePaths(home, "gone").sock, cwd: "/", sessionFile: null }));
    require("node:fs").writeFileSync(nodePaths(home, "old").record, JSON.stringify({ name: "old", pid: 1, sock: "/tmp/old.sock" }));
    writeFileSync(join(home, "nodes", "long-gone.token"), ""); // left by a node that ran the token protocol and never came back
    expect((await reg.gc()).sort()).toEqual(["crashed", "gone"]);
    expect(reg.get("live")).toBeDefined();
    expect(reg.get("crashed")).toBeUndefined();
    expect(existsSync(nodePaths(home, "old").record)).toBe(false); // a record in an older format is removed, not left behind
    expect(existsSync(join(home, "nodes", "long-gone.token"))).toBe(false); // and so is a token file of a node that never restarts
  });

  it("a name is taken exactly when something answers on its socket", async () => {
    const reg = new Registry(home);
    await listen("up");
    reg.write(makeRecord({ name: "up", sock: nodePaths(home, "up").sock, cwd: "/", sessionFile: null }));
    const stale = staleSocket("down");
    reg.write(makeRecord({ name: "down", sock: stale, cwd: "/", sessionFile: null }));
    expect(await reg.isNameTaken("up")).toBe(true);
    expect(await reg.isNameTaken("down")).toBe(false); // its record is there, its node is not
    expect(await reg.isNameTaken("nope")).toBe(false);
  });

  it("list() shows the listening nodes; a dead record is gone rather than shown as offline", async () => {
    const reg = new Registry(home);
    await listen("live");
    reg.write(makeRecord({ name: "live", sock: nodePaths(home, "live").sock, cwd: "/live", sessionFile: null }));
    reg.write(makeRecord({ name: "ghost", sock: staleSocket("ghost"), cwd: "/ghost", sessionFile: null }));
    expect((await reg.list("me")).map((x) => [x.name, x.online])).toEqual([["live", true]]);
    expect(existsSync(nodePaths(home, "ghost").record)).toBe(false);
    expect((await reg.list("live"))).toEqual([]);
  });

  it("probeSocket says why, and never rejects", async () => {
    expect(await probeSocket("/tmp/definitely-missing.sock", 50)).toBe("missing");
    expect(await probeSocket(await listen("probe"), 300)).toBe("connected");
    expect(await probeSocket(staleSocket("stale"), 300)).toBe("refused");
  });

  it("sessionLabel: the first 8 characters of the session id, `-` without a session", () => {
    expect(sessionLabel("/s/2026-12-30T00_00_00-000Z_01a2b3c4-5d6e-7f80-9a0b-c1d2e3f4a5b6.jsonl")).toBe("01a2b3c4");
    expect(sessionLabel(null)).toBe("-");
    expect(sessionLabel(undefined)).toBe("-");
  });
});
