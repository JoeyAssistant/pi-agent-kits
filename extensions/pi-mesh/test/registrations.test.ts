/** The session → node-name registration store: `registrations.json` under the mesh home. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneRegistrations, readRegistrations, registrationFor, sessionKey, sessionRegisteredAs, setRegistration, removeRegistration, registrationsPath } from "../registrations.js";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "mesh-reg-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

describe("registrations", () => {
  it("keys a session by its file; a session without a file cannot be registered", () => {
    expect(registrationsPath(home)).toBe(join(home, "registrations.json"));
    expect(sessionKey(null)).toBeNull();
    expect(sessionKey("  ")).toBeNull();
    expect(sessionKey("/s/a.jsonl")).toBe("/s/a.jsonl");
    expect(setRegistration(home, null, "alpha").ok).toBe(false);
    expect(existsSync(registrationsPath(home))).toBe(false); // refused: nothing was written
    expect(registrationFor(home, undefined)).toBeNull();
  });

  it("set / read / remove round-trip through a 0600 file; one name belongs to one session", () => {
    expect(setRegistration(home, "/s/a.jsonl", "alpha")).toEqual({ ok: true });
    expect(readRegistrations(home)["/s/a.jsonl"]?.name).toBe("alpha");
    expect(registrationFor(home, "/s/a.jsonl")?.name).toBe("alpha");
    expect(sessionRegisteredAs(home, "alpha")).toBe("/s/a.jsonl");
    expect(statSync(registrationsPath(home)).mode & 0o777).toBe(0o600);

    const refused = setRegistration(home, "/s/b.jsonl", "alpha");
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.reason).toContain("/s/a.jsonl");
    expect(setRegistration(home, "/s/a.jsonl", "alpha")).toEqual({ ok: true }); // the same session, again: fine
    expect(setRegistration(home, "/s/a.jsonl", "renamed")).toEqual({ ok: true }); // the same session, a new name: replaces
    expect(sessionRegisteredAs(home, "alpha")).toBeNull();
    expect(setRegistration(home, "/s/c.jsonl", "Bad Name!").ok).toBe(false);

    expect(removeRegistration(home, "/s/a.jsonl")).toBe(true);
    expect(removeRegistration(home, "/s/a.jsonl")).toBe(false);
    expect(readRegistrations(home)).toEqual({});
  });

  it("a malformed file registers nothing; a partial one keeps only its well-formed entries", () => {
    writeFileSync(registrationsPath(home), "{ not json");
    expect(readRegistrations(home)).toEqual({});
    writeFileSync(registrationsPath(home), JSON.stringify({ "/s/ok.jsonl": { name: "alpha", at: "t" }, "/s/bad.jsonl": { name: "Bad Name!" }, "/s/nope.jsonl": "x" }));
    expect(readRegistrations(home)).toEqual({ "/s/ok.jsonl": { name: "alpha", at: "t" } });
    setRegistration(home, "/s/new.jsonl", "beta");
    expect(Object.keys(readRegistrations(home)).sort()).toEqual(["/s/new.jsonl", "/s/ok.jsonl"]);
  });

  it("prune drops the sessions whose file is gone, and only those", () => {
    setRegistration(home, "/s/alive.jsonl", "alpha");
    setRegistration(home, "/s/gone.jsonl", "beta");
    expect(pruneRegistrations(home, (f) => f === "/s/alive.jsonl")).toBe(1);
    expect(Object.keys(readRegistrations(home))).toEqual(["/s/alive.jsonl"]);
    expect(pruneRegistrations(home, (f) => f === "/s/alive.jsonl")).toBe(0);
    expect(JSON.parse(readFileSync(registrationsPath(home), "utf8"))).toEqual({ "/s/alive.jsonl": { name: "alpha", at: expect.any(String) } });
  });
});
