import { SessionManager } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setRegistration, sessionRegisteredAs } from "../../pi-mesh/registrations.js";
import { forkSession, piWebFromEnv, renderResult, sessionIdOf, spawnClone, SpawnError } from "../spawn.js";

const dirs: string[] = [];
function tmp(): string { const d = mkdtempSync(join(tmpdir(), "pi-spawn-")); dirs.push(d); return d; }

/** A persisted session with two user messages, as a running pi would have written it. */
function makeSession(dir: string, text: string): string {
  const sm = SessionManager.create(dir, dir);
  sm.appendMessage({ role: "user", content: text, timestamp: Date.now() } as never);
  sm.appendMessage({ role: "assistant", content: `echo:${text}`, timestamp: Date.now() } as never);
  const file = sm.getSessionFile();
  if (!file) throw new Error("session not persisted");
  return file;
}

const okFetch = (calls: unknown[] = []): typeof fetch => (async (url: string | URL | Request, init?: RequestInit) => {
  calls.push({ url: String(url), init });
  return new Response(JSON.stringify({ ok: true }), { status: 200 });
}) as typeof fetch;

const refused = (status: number, body: unknown): typeof fetch => (async () =>
  new Response(JSON.stringify(body), { status })) as typeof fetch;

const down: typeof fetch = (async () => { throw new TypeError("fetch failed: ECONNREFUSED"); }) as typeof fetch;

describe("forkSession", () => {
  it("copies the active branch into a new file with a new id and the clone's name", () => {
    const dir = tmp();
    const file = makeSession(dir, "hello");
    const copy = forkSession(file, null, "worker-1");
    expect(copy).not.toBe(file);
    expect(existsSync(copy)).toBe(true);
    // pi-web addresses a session by the header's id, not by the file name.
    const copyId = sessionIdOf(copy);
    expect(copyId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(copyId).not.toBe(sessionIdOf(file));
    expect(basename(copy)).toContain(copyId);
    const text = readFileSync(copy, "utf8");
    expect(text).toContain('"hello"');
    expect(text).toContain("echo:hello");
    const names = text.split("\n").filter((l) => l.includes('"type":"session_info"'));
    expect(names.at(-1)).toContain('"worker-1"');
  });

  it("begins at the end of the last finished turn, never on the parent's open tool call, and ends on the waiting instruction", () => {
    const dir = tmp();
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "user", content: "earlier turn", timestamp: Date.now() } as never);
    sm.appendMessage({ role: "assistant", content: "done with that", timestamp: Date.now() } as never);
    sm.appendMessage({ role: "user", content: "the turn in progress: spawn two clones", timestamp: Date.now() } as never);
    // The `spawn` call itself, as it sits on disk while this very tool call runs: no result yet.
    sm.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "spawn", arguments: {} }], timestamp: Date.now() } as never);
    const copy = forkSession(sm.getSessionFile()!, null, "worker-9");
    const text = readFileSync(copy, "utf8");
    expect(text).toContain("done with that");
    expect(text).not.toContain("the turn in progress");
    expect(text).not.toContain('"toolCall"');
    const messages = text.split("\n").filter((l) => l.includes('"type":"message"')).map((l) => JSON.parse(l).message);
    expect(messages.at(-1)).toMatchObject({ role: "user" });
    expect(messages.at(-1).content).toContain("你是分身「worker-9」");
    expect(messages.at(-1).content).toContain("收到前不调用任何工具");
  });

  it("refuses a session without messages", () => {
    const dir = tmp();
    const sm = SessionManager.create(dir, dir);
    const file = sm.getSessionFile()!;
    expect(() => forkSession(file)).toThrow(SpawnError);
  });
});

describe("spawnClone", () => {
  it("brings the clone online through pi-web, naming it in the body", async () => {
    const dir = tmp(); const home = tmp();
    const file = makeSession(dir, "task");
    const calls: unknown[] = [];
    const r = await spawnClone({ sessionFile: file, name: "worker-1", home, piWeb: { port: 30141, password: "<test-password>" }, fetch: okFetch(calls) });
    expect(r).toMatchObject({ name: "worker-1", online: true, via: "pi-web" });
    const c = calls[0] as { url: string; init: RequestInit };
    expect(c.url).toBe("http://127.0.0.1:30141/api/mesh/nodes");
    expect(JSON.parse(c.init.body as string)).toEqual({ sessionId: r.sessionId, name: "worker-1" });
    expect((c.init.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from("pi:<test-password>").toString("base64")}`);
    // On this path pi-web's own `/mesh start` does the registering, in the real mesh home, not here.
    expect(sessionRegisteredAs(home, "worker-1")).toBeNull();
  });

  it("only registers when pi-web is not configured", async () => {
    const dir = tmp(); const home = tmp();
    const r = await spawnClone({ sessionFile: makeSession(dir, "a"), name: "worker-2", home, piWeb: null });
    expect(r).toMatchObject({ online: false, via: "registration", fallback: true });
    expect(sessionRegisteredAs(home, "worker-2")).toBe(r.sessionFile);
  });

  it("falls back to registration when pi-web is unreachable", async () => {
    const dir = tmp(); const home = tmp();
    const r = await spawnClone({ sessionFile: makeSession(dir, "a"), name: "worker-3", home, piWeb: { port: 1 }, fetch: down });
    expect(r).toMatchObject({ online: false, fallback: true });
    expect(r.error).toContain("pi-web 不可达");
    expect(sessionRegisteredAs(home, "worker-3")).toBe(r.sessionFile);
  });

  it("keeps the registration but reports a refusal (not a fallback)", async () => {
    const dir = tmp(); const home = tmp();
    const r = await spawnClone({ sessionFile: makeSession(dir, "a"), name: "worker-4", home, piWeb: { port: 30141 }, fetch: refused(409, { ok: false, error: "名字已被占用" }) });
    expect(r).toMatchObject({ online: false, via: "registration", error: "名字已被占用" });
    expect(r.fallback).toBeUndefined();
    expect(sessionRegisteredAs(home, "worker-4")).toBe(r.sessionFile);
  });

  it("refuses a name another session already holds, before copying anything", async () => {
    const dir = tmp(); const home = tmp();
    const other = makeSession(dir, "other");
    setRegistration(home, other, "taken");
    await expect(spawnClone({ sessionFile: makeSession(dir, "a"), name: "taken", home, piWeb: null })).rejects.toThrow(/已属于另一条会话/);
  });

  it("refuses an invalid name", async () => {
    const dir = tmp();
    await expect(spawnClone({ sessionFile: makeSession(dir, "a"), name: "Bad Name", home: tmp(), piWeb: null })).rejects.toThrow(/不是合法的节点名/);
  });
});

describe("helpers", () => {
  it("reads pi-web's port and password from the environment, or from the password file", () => {
    expect(piWebFromEnv({})).toBeNull();
    expect(piWebFromEnv({ PI_WEB_PORT: "30141" })).toEqual({ port: "30141", password: undefined });
    expect(piWebFromEnv({ PI_WEB_PORT: "30141", PI_WEB_PASSWORD: "pw" })).toEqual({ port: "30141", password: "pw" });
    const dir = tmp();
    writeFileSync(join(dir, "password"), "<from-password-file>\n");
    expect(piWebFromEnv({ PI_WEB_PORT: "30141", PI_WEB_PASSWORD_FILE: join(dir, "password") })).toEqual({ port: "30141", password: "<from-password-file>" });
  });

  it("tells the caller what to do next", () => {
    const base = { name: "w", sessionId: "s", sessionFile: "/f", via: "pi-web" as const };
    expect(renderResult({ ...base, online: true })).toContain("已启动并上线");
    expect(renderResult({ ...base, online: false, fallback: true, error: "x" })).toContain("侧栏打开该分身即自动上线");
    expect(renderResult({ ...base, online: false, error: "名字已被占用" })).toContain("解决上面的原因后重试");
  });
});
