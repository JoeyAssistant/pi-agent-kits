/**
 * Which sessions are nodes on the mesh, and under what name.
 *
 * A registration is a property of *one session*, keyed by its session file: `<home>/registrations.json`
 * = `{ "<sessionFile>": { "name": "alpha", "at": ISO } }`. A pi that opens that session (a terminal
 * resuming it, pi-web restoring it after a restart) comes up as that node by itself — no CLI flag,
 * nothing in a directory's settings, which every session in that directory would share.
 *
 * One name belongs to one session: a second session cannot register a name that is taken, which
 * mirrors the registry's rule that a running node's name cannot be shadowed.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite } from "./config.js";
import { NAME_RE } from "./protocol.js";

export interface Registration {
  name: string;
  /** When the person registered the session. */
  at: string;
}

export type Registrations = Record<string, Registration>;

export type RegisterResult = { ok: true } | { ok: false; reason: string };

export function registrationsPath(home: string): string {
  return join(home, "registrations.json");
}

/** A session file as a key: absolute-looking paths are normalised; a session without a file has none. */
export function sessionKey(sessionFile: string | null | undefined): string | null {
  if (!sessionFile) return null;
  const key = sessionFile.trim();
  return key ? join(key) : null;
}

export function readRegistrations(home: string): Registrations {
  const path = registrationsPath(home);
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Registrations = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const name = (value as { name?: unknown } | null)?.name;
      const at = (value as { at?: unknown } | null)?.at;
      if (typeof name === "string" && NAME_RE.test(name)) out[join(key)] = { name, at: typeof at === "string" ? at : "" };
    }
    return out;
  } catch {
    // An unreadable file registers nothing; the next write replaces it.
    return {};
  }
}

function writeRegistrations(home: string, registrations: Registrations): void {
  atomicWrite(registrationsPath(home), `${JSON.stringify(registrations, null, 2)}\n`, 0o600);
}

export function registrationFor(home: string, sessionFile: string | null | undefined): Registration | null {
  const key = sessionKey(sessionFile);
  return key ? readRegistrations(home)[key] ?? null : null;
}

/** The session that holds a name, if any. */
export function sessionRegisteredAs(home: string, name: string): string | null {
  const wanted = name.trim();
  for (const [key, registration] of Object.entries(readRegistrations(home))) {
    if (registration.name === wanted) return key;
  }
  return null;
}

/**
 * Register a session under a name. Refused when the name is not a node name, when the session has
 * no file (nothing to key by), or when another session already holds the name.
 */
export function setRegistration(home: string, sessionFile: string | null | undefined, name: string): RegisterResult {
  if (!NAME_RE.test(name)) return { ok: false, reason: `「${name}」不是合法的节点名（小写字母、数字、-，以字母开头）` };
  const key = sessionKey(sessionFile);
  if (!key) return { ok: false, reason: "这条会话还没有保存，无法记住；先发一条消息，或用启动参数 --mesh-name" };
  const registrations = readRegistrations(home);
  const holder = sessionRegisteredAs(home, name);
  if (holder && holder !== key) return { ok: false, reason: `节点名「${name}」已属于另一条会话（${holder}）；换一个名字，或先在那条会话里 /mesh stop` };
  registrations[key] = { name, at: new Date().toISOString() };
  writeRegistrations(home, registrations);
  return { ok: true };
}

export function removeRegistration(home: string, sessionFile: string | null | undefined): boolean {
  const key = sessionKey(sessionFile);
  if (!key) return false;
  const registrations = readRegistrations(home);
  if (!(key in registrations)) return false;
  delete registrations[key];
  writeRegistrations(home, registrations);
  return true;
}

/** Forget the sessions whose file is gone. Returns how many were dropped. */
export function pruneRegistrations(home: string, exists: (file: string) => boolean = existsSync): number {
  const registrations = readRegistrations(home);
  let dropped = 0;
  for (const key of Object.keys(registrations)) {
    if (!exists(key)) {
      delete registrations[key];
      dropped++;
    }
  }
  if (dropped) writeRegistrations(home, registrations);
  return dropped;
}
