import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { Registry, makeRecord, pidAlive, probeSocket } from "../registry.js";
import { ensureDir, nodePaths } from "../config.js";
import { cleanup, tmpHome } from "./helpers.js";

describe("Registry", () => {
  let home!: string;
  beforeEach(() => { home = tmpHome(); });
  afterEach(() => cleanup(home));

  it("writes a record atomically with 0600 in a 0700 dir", () => {
    const reg = new Registry(home);
    const p = nodePaths(home, "alpha");
    const rec = makeRecord({ name: "alpha", sock: p.sock, cwd: "/x" });
    reg.write(rec);
    expect(existsSync(p.record)).toBe(true);
    expect(statSync(p.record).mode & 0o777).toBe(0o600);
    expect(statSync(p.dir).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(p.record, "utf8"))).toMatchObject({ name: "alpha", pid: process.pid, protocolVersion: 1, caps: ["ask", "tell", "cancel", "status"] });
    expect(rec.instanceId).toHaveLength(16);
    expect(reg.get("alpha")?.sock).toBe(p.sock);
  });

  it("reads all records and ignores junk", () => {
    const reg = new Registry(home);
    reg.write(makeRecord({ name: "a", sock: "/tmp/a.sock", cwd: "/a" }));
    reg.write(makeRecord({ name: "b", sock: "/tmp/b.sock", cwd: "/b" }));
    const dir = nodePaths(home, "x").dir;
    require("node:fs").writeFileSync(`${dir}/junk.json`, "{not json");
    expect(reg.readAll().map((r) => r.name).sort()).toEqual(["a", "b"]);
  });

  it("gc removes records whose pid is dead and keeps live ones", () => {
    const reg = new Registry(home);
    reg.write({ ...makeRecord({ name: "dead", sock: "/tmp/dead.sock", cwd: "/" }), pid: 999_999 });
    reg.write({ ...makeRecord({ name: "alive", sock: "/tmp/alive.sock", cwd: "/" }), pid: 1 });
    expect(reg.gc()).toEqual(["dead"]);
    expect(reg.get("dead")).toBeUndefined();
    expect(reg.get("alive")).toBeDefined();
  });

  it("treats a name as taken when its pid is alive (even without a socket)", async () => {
    const reg = new Registry(home);
    reg.write({ ...makeRecord({ name: "booting", sock: "/tmp/none.sock", cwd: "/" }), pid: 1 });
    expect(await reg.isNameTaken("booting")).toBe(true);
    reg.write({ ...makeRecord({ name: "gone", sock: "/tmp/none.sock", cwd: "/" }), pid: 999_999 });
    expect(await reg.isNameTaken("gone")).toBe(false);
    expect(await reg.isNameTaken("nope")).toBe(false);
  });

  it("list() probes sockets: listening = online, missing = offline with a hint", async () => {
    const reg = new Registry(home);
    const srv = createServer();
    const p = nodePaths(home, "live");
    ensureDir(p.dir);
    await new Promise<void>((r) => srv.listen(p.sock, () => r()));
    try {
      reg.write(makeRecord({ name: "live", sock: p.sock, cwd: "/live" }));
      reg.write(makeRecord({ name: "ghost", sock: nodePaths(home, "ghost").sock, cwd: "/ghost" }));
      const peers = await reg.list("me");
      expect(peers.find((x) => x.name === "live")).toMatchObject({ online: true });
      expect(peers.find((x) => x.name === "ghost")).toMatchObject({ online: false });
      expect(peers.find((x) => x.name === "ghost")?.error).toMatch(/pid/);
      expect((await reg.list("live")).map((x) => x.name)).toEqual(["ghost"]);
    } finally { srv.close(); }
  });

  it("pidAlive is true for this process and false for nonsense", () => {
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(999_999_999)).toBe(false);
    expect(pidAlive(0)).toBe(false);
  });

  it("probeSocket never rejects and honours the timeout", async () => {
    expect(await probeSocket("/tmp/definitely-missing.sock", 50)).toBe(false);
    const srv = createServer();
    const sock = nodePaths(home, "probe").sock;
    ensureDir(nodePaths(home, "probe").dir);
    await new Promise<void>((r) => srv.listen(sock, () => r()));
    expect(await probeSocket(sock, 300)).toBe(true);
    srv.close();
  });
});
