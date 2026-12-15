#!/usr/bin/env node
/**
 * pi-trace viewer server — a standalone process.
 *
 * Serves the trace files that pi's trace extension records to ~/.pi/traces/ and the single-page
 * viewer. It has nothing to do with any pi process: start it, stop it or restart it whenever you
 * like (from the extension with /trace start|stop|restart, or directly: node server.mjs), and it
 * survives pi exiting. viewer.html is read from disk on every request, so editing it needs only a
 * browser refresh.
 *
 * Usage:  node server.mjs            run in the foreground
 *         node server.mjs --detach   fork into the background (what /trace start does), then exit
 *
 * Env:    PI_TRACE_DIR       trace dir (default ~/.pi/traces)
 *         PI_TRACE_PORT      port (default 8787)
 *         PI_TRACE_HOST      bind address (default 127.0.0.1; 0.0.0.0 = LAN)
 *         PI_TRACE_TOKEN     if set, every request must carry ?k=<token>
 *         PI_TRACE_IDLE_MIN  exit after N idle minutes (default 0 = never; the server is independent now)
 */
import { createServer, request } from "node:http";
import { createConnection } from "node:net";
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TRACE_DIR = process.env.PI_TRACE_DIR || join(process.env.HOME, ".pi", "traces");
const PORT = Number(process.env.PI_TRACE_PORT || 8787);
const HOST = process.env.PI_TRACE_HOST || "127.0.0.1";
const TOKEN = process.env.PI_TRACE_TOKEN || "";
const IDLE_MIN = Number(process.env.PI_TRACE_IDLE_MIN ?? 0);
const HERE = dirname(fileURLToPath(import.meta.url));

if (process.argv.includes("--detach")) {
  const { spawn } = await import("node:child_process");
  const env = { ...process.env, PI_TRACE_DETACHED: "1" }; // the child is the server; this process exits
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], { env, detached: true, stdio: "ignore" });
  child.unref();
  // Give it a moment so /trace start can report success or a busy port.
  await new Promise((r) => setTimeout(r, 400));
  process.exit(isUp() ? 0 : 1);
}

export function safeId(p) {
  const m = p.match(/^\/([\w-]+)(\.jsonl)?$/);
  return m ? m[1] : null;
}

// parentSession is the parent's session file name, "/path/<timestamp>_<id>" or "<timestamp>_<id>" (pi-subagents
// passes it without the .jsonl suffix). The id is the last segment after the timestamp.
export function sessionIdFromFile(p) {
  if (!p) return undefined;
  const base = p.replace(/\.jsonl$/, "").split(/[\\/]/).pop() || "";
  const id = base.includes("_") ? base.slice(base.indexOf("_") + 1) : base;
  return /^[\w-]{8,}$/.test(id) ? id : undefined;
}

// Parsed-per-file cache keyed by (size, mtime): the list page polls every 15 s and reads whole files
// to find the last prompt, which would otherwise re-parse every trace on each poll.
const listCache = new Map();

export async function listSessions() {
  const { readdir, stat, readFile } = await import("node:fs/promises");
  let names = [];
  try {
    names = (await readdir(TRACE_DIR)).filter((n) => n.endsWith(".jsonl"));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    const p = join(TRACE_DIR, n);
    const st = await stat(p);
    const key = `${st.size}-${Math.floor(st.mtimeMs)}`;
    const cached = listCache.get(n);
    if (cached && cached.key === key) { out.push(cached.data); continue; }
    const text = await readFile(p, "utf8"); // whole file: the last prompt and the run count live at the end
    let prompt, lastPrompt, name, cwd, pid, parent, task, runs = 0, idle = null;
    for (const line of text.split("\n")) {
      if (!line) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      // Later session records (resume, /trace off) may omit fields; only overwrite what they carry.
      if (r.t === "session") { if (r.name !== undefined || r.cwd !== undefined || r.parent !== undefined) { name = r.name; cwd = r.cwd; parent = sessionIdFromFile(r.parent); } if (r.pid !== undefined) pid = r.pid; } // older records stored the whole file name
      else if (r.t === "name") name = r.name;
      else if (r.t === "state") idle = !!r.idle; // last state record wins
      else if (r.t === "run") { runs++; if (r.prompt) { prompt ??= r.prompt; lastPrompt = r.prompt; } }
      // A subagent's first message is its task; keep a short excerpt for the list when it has no name of its own.
      else if (r.t === "m" && parent && !task && r.msg?.role === "user") { const c = r.msg.content; const t = typeof c === "string" ? c : (c || []).map((b) => b?.text || "").join(" "); if (t.trim()) task = t.replace(/\s+/g, " ").trim().slice(0, 160); }
    }
    const data = { id: n.slice(0, -6), name, cwd, pid, parent, task, runs, prompt, lastPrompt, mtime: st.mtimeMs, size: st.size, idle, sock: sockPath(n.slice(0, -6)) };
    listCache.set(n, { key, data });
    out.push(data);
  }
  // Which pids are still alive (process.kill(pid, 0) throws if not). The viewer shows live groups first.
  const live = new Set();
  for (const p of new Set(out.map((s) => s.pid).filter((p) => typeof p === "number"))) { try { process.kill(p, 0); live.add(p); } catch {} }
  for (const s of out) s.live = s.pid != null && live.has(s.pid);
  out.sort((a, b) => Number(b.live) - Number(a.live) || b.mtime - a.mtime);
  return out;
}

const SOCK_DIR = join(TRACE_DIR, "sock");
const sockPath = (id) => join(SOCK_DIR, `${id}.sock`);

// Forward a message to the pi instance recording `id` over its unix socket. The extension answers
// {ok} or {ok:false, error}; "no socket" means that pi process is gone or never recorded this session.
function say(id, text) {
  return new Promise((resolve) => {
    const path = sockPath(id);
    if (!existsSync(path)) return resolve({ status: 404, body: { ok: false, error: "session is not live (no pi instance is recording it)" } });
    const sock = createConnection(path);
    let buf = "";
    const fail = (e) => resolve({ status: 502, body: { ok: false, error: `cannot reach the pi instance: ${e?.code || e?.message || e}` } });
    sock.on("error", fail);
    sock.setTimeout(5000, () => { sock.destroy(); fail(new Error("timeout")); });
    sock.on("data", (d) => (buf += d));
    sock.on("end", () => { let r; try { r = JSON.parse(buf); } catch { r = { ok: false, error: "bad reply from pi" }; } resolve({ status: r.ok ? 200 : r.error === "agent is running" ? 409 : 400, body: r }); });
    sock.end(JSON.stringify({ text }));
  });
}

// A root session takes its subagent recordings with it: alone they explain nothing.
export async function removeRecording(id) {
  const p = join(TRACE_DIR, `${id}.jsonl`);
  if (!existsSync(p)) return false;
  rmSync(p); listCache.delete(`${id}.jsonl`);
  for (const s of await listSessions()) if (s.parent === id) await removeRecording(s.id);
  return true;
}

let server = null, idleTimer = null;

function handler(req, res) {
  bumpIdle();
  try {
    handleAsync(req, res).catch((e) => {
      if (!res.headersSent) { res.writeHead(500, { "content-type": "text/plain" }); res.end(String(e?.stack || e)); }
      else res.destroy();
    });
  } catch (e) {
    if (!res.headersSent) { res.writeHead(500, { "content-type": "text/plain" }); res.end(String(e?.stack || e)); }
  }
}

async function handleAsync(req, res) {
  const url = new URL(req.url || "/", "http://x");
  if (TOKEN && url.searchParams.get("k") !== TOKEN) { res.writeHead(403); return res.end("forbidden"); }
  const path = decodeURIComponent(url.pathname);
  if (path === "/api/health") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ ok: true, pid: process.pid, dir: TRACE_DIR })); }
  if (path === "/api/say" && req.method === "POST") {
    let body = "";
    for await (const c of req) { body += c; if (body.length > 1_000_000) { res.writeHead(413); return res.end(); } }
    let id, text; try { ({ id, text } = JSON.parse(body)); } catch { res.writeHead(400, { "content-type": "application/json" }); return res.end(JSON.stringify({ ok: false, error: "bad json" })); }
    if (!id || !safeId(`/${id}`)) { res.writeHead(400, { "content-type": "application/json" }); return res.end(JSON.stringify({ ok: false, error: "bad session id" })); }
    const r = await say(id, String(text || ""));
    res.writeHead(r.status, { "content-type": "application/json" });
    return res.end(JSON.stringify(r.body));
  }
  if (path === "/api/sessions") {
    const body = JSON.stringify(await listSessions()); // build first: a throw here must not come after writeHead
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    return res.end(body);
  }
  const viewer = () => readFileSync(join(HERE, "viewer.html"), "utf8"); // from disk every time: edits need only a refresh
  if (path === "/" || path === "/index.html") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); return res.end(viewer()); }
  const id = safeId(path);
  if (!id) { res.writeHead(404); return res.end("not found"); }
  if (path.endsWith(".jsonl")) {
    const p = join(TRACE_DIR, `${id}.jsonl`);
    if (req.method === "DELETE") {
      const removed = await removeRecording(id);
      res.writeHead(removed ? 200 : 404, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: removed }));
    }
    if (!existsSync(p)) { res.writeHead(404); return res.end(""); }
    const st = statSync(p);
    const etag = `"${st.size}-${Math.floor(st.mtimeMs)}"`;
    if (req.headers["if-none-match"] === etag) { res.writeHead(304, { etag }); return res.end(); }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", etag });
    return res.end(readFileSync(p));
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(viewer());
}

function bumpIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  if (!IDLE_MIN) return;
  idleTimer = setTimeout(() => process.exit(0), IDLE_MIN * 60_000);
}

export function listen() {
  return new Promise((resolve, reject) => {
    const s = createServer(handler);
    s.on("error", reject);
    s.listen(PORT, HOST, () => { server = s; bumpIdle(); resolve(s); });
  });
}

export function baseUrl() {
  if (HOST === "127.0.0.1" || HOST === "localhost") return `http://127.0.0.1:${PORT}`;
  const lan = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
  return `http://${lan || HOST}:${PORT}`;
}

export function isUp() {
  // Asks the port who is there: resolves to /api/health's body, or null if nobody answers.
  return new Promise((resolve) => {
    const req = request({ host: HOST === "0.0.0.0" ? "127.0.0.1" : HOST, port: PORT, path: "/api/health" + (TOKEN ? `?k=${TOKEN}` : ""), method: "GET", timeout: 1500 }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => { try { resolve(res.statusCode === 200 ? JSON.parse(body) : null); } catch { resolve(null); } });
    });
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.on("error", () => resolve(null));
    req.end();
  });
}

export function stop() {
  //Gracefully: find the pid via /api/health so we never kill something else that grabbed the port.
  return isUp().then((h) => {
    if (!h) return false;
    try { process.kill(h.pid, "SIGTERM"); } catch { return false; }
    return true;
  });
}

// Direct execution (node server.mjs): run the server. Imported by the extension: only the functions above.
const invokedDirectly = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly && !process.argv.includes("--detach")) {
  try {
    await listen();
    console.log(`trace viewer listening on ${baseUrl()}  (pid ${process.pid}, traces: ${TRACE_DIR})`);
  } catch (e) {
    console.error(`trace viewer: cannot listen on ${HOST}:${PORT} — ${e.code || e.message}`);
    process.exit(1);
  }
}
