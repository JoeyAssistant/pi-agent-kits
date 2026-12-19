/**
 * pi-trace recorder: records LLM calls (full input messages + output + usage + TTFT) and tool calls
 * (args + result preview + duration) of a session to ~/.pi/traces/<session>.jsonl, for the
 * standalone viewer in server.mjs.
 *
 * Recording is OFF by default and per pi process: `/trace on` turns it on for this instance (and
 * every session it runs, subagents included), `/trace off` turns it off. A session that was being
 * recorded when its pi process exited is picked up again by the next process that opens it (`pi -r`,
 * --session), until you turn recording off for it. Nothing else is persisted — a new pi process on a
 * session that was never recorded starts clean, so only the instances you choose carry the overhead.
 *
 * The viewer is a separate process that this extension starts, stops and restarts on request:
 *   /trace               start the viewer if needed and open the current session in it
 *   /trace show          print that URL without opening a browser
 *   /trace on | off      record / stop recording this pi instance
 *   /trace start | stop | restart   viewer server lifecycle (restart after editing viewer.html)
 *
 * Env:  PI_TRACE=0          never record, whatever /trace on says
 *       PI_TRACE_DIR        trace dir (default ~/.pi/traces); also read by server.mjs
 *       PI_TRACE_PORT ...   see server.mjs
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createConnection, createServer as createNetServer, Server as NetServer, Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { baseUrl, isUp, sessionIdFromFile } from "./server.mjs";

const ENABLED = process.env.PI_TRACE !== "0";
const TRACE_DIR = process.env.PI_TRACE_DIR || join(homedir(), ".pi", "traces");
const PREVIEW_CHARS = 1500;

// Recording state lives on globalThis on purpose: every extension instance in this pi process — the
// main session's and each in-process subagent's — sees the same flag, which is exactly "this pi instance records".
// A detached subagent is another process with a flag of its own that starts off, so the flag is also put
// in the environment: pi-subagents spawns detached runners with a copy of this process's env, and a runner
// that sees PI_TRACE=1 turns its own flag on at session_start.
const G = globalThis as any;
function isRecording(): boolean { return ENABLED && G.__piTraceRecording === true; }
function setRecording(on: boolean) { G.__piTraceRecording = on; if (on) process.env.PI_TRACE = "1"; else delete process.env.PI_TRACE; }

// ---------- inbound: let the viewer send a message to this pi instance ----------
// One unix socket per recorded session, ~/.pi/traces/sock/<session>.sock, mode 0600. The viewer server
// forwards POST /api/say to it. Only accepted while the agent is idle; the message then goes in exactly
// as if typed (pi.sendUserMessage), so it lands in the context, starts a run, and is recorded like any turn.
// NOTE: the viewer server has no authentication; on a LAN-exposed server this means anyone on that LAN
// can send instructions to the agent. That is a deliberate choice for a trusted network.
const SOCK_DIR = join(TRACE_DIR, "sock");
let ctxNow: ExtensionContext | null = null; // kept from the last event; isIdle() is read at request time
let piNow: ExtensionAPI | null = null; // the extension API, for sendUserMessage from the socket handler
let idle = true;
const sockets = new Map<string, NetServer>(); // sessionId → server

function stateRec(): any { return { t: "state", idle, ts: now() }; }

function listenSock(sessionKey: string) {
  if (sockets.has(sessionKey)) return;
  const path = join(SOCK_DIR, `${sessionKey}.sock`);
  try { mkdirSync(SOCK_DIR, { recursive: true }); rmSync(path, { force: true }); } catch { return; }
  const srv = createNetServer((sock: Socket) => {
    let buf = "";
    sock.on("data", (d) => { buf += d; if (buf.length > 1_000_000) sock.destroy(); });
    sock.on("end", () => {
      let text = "";
      try { text = String(JSON.parse(buf).text || "").trim(); } catch {}
      if (!text) { sock.end(JSON.stringify({ ok: false, error: "empty message" })); return; }
      if (!idle || !ctxNow?.isIdle?.()) { sock.end(JSON.stringify({ ok: false, error: "agent is running" })); return; }
      try { piNow!.sendUserMessage(text); sock.end(JSON.stringify({ ok: true })); } catch (e: any) { sock.end(JSON.stringify({ ok: false, error: String(e?.message || e) })); }
    });
    sock.on("error", () => {});
  });
  srv.on("error", () => { sockets.delete(sessionKey); });
  srv.listen(path, () => { try { chmodSync(path, 0o600); } catch {} });
  srv.unref?.();
  sockets.set(sessionKey, srv);
}
function closeSocks() { for (const srv of sockets.values()) { try { srv.close(); } catch {} } sockets.clear(); try { rmSync(SOCK_DIR, { recursive: true, force: true }); } catch {} }

// ---------- per-session recording state ----------
let file = "";
let sessionId = "";
let loaded = false; // counters below were rebuilt from the trace file of the current sessionId
const seen = new Set<string>(); // message ids already written
let runCount = 0;
let llmCount = 0;
let recorded = false; // the current session has a trace file this extension wrote to (any process)
let run: any = null;
let nextRunMeta: { prompt?: string; sys?: string } | null = null;
let turn = -1;
let pendingLlm: string | null = null; // context captured, waiting for assistant message_start
let activeLlm: string | null = null; // assistant message streaming
let firstToken = false;
let lastLlm: string | null = null;

function now() {
  return Date.now();
}

function modelStr(ctx: ExtensionContext) {
  const m: any = ctx.model;
  return m ? `${m.provider}/${m.id}` : undefined;
}

function init(ctx: ExtensionContext) {
  const id = String(ctx.sessionManager.getSessionId() || "ephemeral");
  if (file && sessionId === id) return;
  sessionId = id;
  const safe = id.replace(/[^\w-]/g, "_");
  file = join(TRACE_DIR, `${safe}.jsonl`);
  seen.clear();
  runCount = 0;
  llmCount = 0;
  recorded = false;
  loaded = false;
  loadFile();
}

// Read the session's trace file once per sessionId: rebuild the dedup set and the counters so ids stay unique
// across /reload and resume, and learn whether this session was recorded before (by any process, e.g. before
// `pi -r`), which is what lets recording resume with the session.
function loadFile() {
  if (loaded || !file) return;
  loaded = true;
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const r = JSON.parse(line);
      if (r.t === "m") seen.add(r.id);
      else if (r.t === "run") runCount = Math.max(runCount, r.n || 0);
      else if (r.t === "llm") llmCount = Math.max(llmCount, r.n || 0);
      else if (r.t === "session") recorded = !!r.rec;
    } catch {}
  }
}

function write(rec: any) {
  if (!isRecording()) return;
  appendFileSync(file, JSON.stringify(rec) + "\n");
}

function writeMsg(msg: any): string {
  const json = JSON.stringify(msg);
  const id = createHash("md5").update(json).digest("hex").slice(0, 12);
  if (!seen.has(id)) {
    seen.add(id);
    write({ t: "m", id, msg });
  }
  return id;
}

function preview(result: any): string {
  let s: string;
  try {
    // pi tool results: { content: TextContent[], structuredContent?, details? } — show the text, not the envelope
    if (result && typeof result === "object" && Array.isArray(result.content)) {
      s = result.content.map((b: any) => (b?.type === "text" ? b.text : `[${b?.type}]`)).join("\n");
      const sc = result.structuredContent ?? result.details;
      if (sc && typeof sc === "object") {
        const x: string[] = [];
        if (sc.exit_code != null) x.push(`exit ${sc.exit_code}`);
        if (sc.truncated) x.push("truncated");
        if (x.length) s += `\n[${x.join(", ")}]`;
      }
    } else {
      s = typeof result === "string" ? result : JSON.stringify(result, null, 1);
    }
  } catch {
    s = String(result);
  }
  return s.length > PREVIEW_CHARS ? s.slice(0, PREVIEW_CHARS) + `\n… (+${s.length - PREVIEW_CHARS} chars)` : s;
}

// ---------- extension ----------
export default function (pi: ExtensionAPI) {
  piNow = pi;

  pi.on("session_start", (e, ctx) => {
    // Which pi process records this, and — for a subagent's session — which session spawned it. Subagents
    // run in the same process as their parent (pi-subagents creates an in-memory child session whose header
    // carries parentSession), so pid groups the sessions of one pi instance and parent builds the tree.
    const h: any = ctx.sessionManager.getHeader?.();
    ctxNow = ctx;
    init(ctx);
    // `pi -r` / --session on a session that was recorded before: keep recording it. The flag is per process and
    // starts off, so this is the one place a new process picks the session's recording back up. Top-level
    // sessions only: a subagent's session record would otherwise turn the whole instance back on after /trace off.
    // PI_TRACE=1 is the other way on: set by this extension when recording starts (so detached subagent runners
    // inherit it) or by the user for scripted runs; it applies to subagent sessions too, since that is its purpose.
    const forced = process.env.PI_TRACE === "1";
    if (ENABLED && !G.__piTraceRecording && (forced || (recorded && !h?.parentSession))) {
      setRecording(true);
      if (!h?.parentSession) ctx.ui?.notify?.(`Trace: recording resumed for this session (pid ${process.pid}), subagents included`, "info");
    }
    write({ t: "session", id: sessionId, rec: true, name: ctx.sessionManager.getSessionName(), cwd: ctx.cwd, ts: now(), model: modelStr(ctx), pid: process.pid, parent: sessionIdFromFile(h?.parentSession) });
    // Only a top-level session of a recording instance takes input from the viewer; subagents do not.
    if (isRecording() && !h?.parentSession) { listenSock(sessionId); write(stateRec()); }
  });
  pi.on("session_shutdown", () => { if (sessionId) { const s = sockets.get(sessionId); if (s) { try { s.close(); } catch {} sockets.delete(sessionId); } } });

  pi.on("before_agent_start", (e, _ctx) => {
    nextRunMeta = { prompt: e.messageType === "user" ? e.prompt : undefined, sys: e.systemPrompt };
  });

  pi.on("agent_start", (_e, ctx) => {
    ctxNow = ctx;
    idle = false; write(stateRec());
    init(ctx);
    runCount++;
    run = { t: "run", id: `r${runCount}`, n: runCount, ts: now(), prompt: nextRunMeta?.prompt, sys: nextRunMeta?.sys };
    nextRunMeta = null;
    turn = -1;
    write(run);
  });

  pi.on("turn_start", (e) => {
    turn = e.turnIndex;
  });

  pi.on("context_with_system", (e, ctx) => {
    init(ctx);
    llmCount++;
    const id = `l${llmCount}`;
    pendingLlm = id;
    firstToken = false;
    write({
      t: "llm", id, n: llmCount, run: run?.id, turn, ts: now(), model: modelStr(ctx), ctxWin: (ctx.model as any)?.contextWindow,
      input: e.messages.map((m: any) => writeMsg(m)),
    });
  });

  pi.on("message_start", (e) => {
    if (e.message.role === "assistant" && pendingLlm) {
      activeLlm = pendingLlm;
      lastLlm = activeLlm;
      pendingLlm = null;
    }
  });

  pi.on("message_update", () => {
    if (activeLlm && !firstToken) {
      firstToken = true;
      write({ t: "ttft", id: activeLlm, ts: now() });
    }
  });

  pi.on("message_end", (e) => {
    if (e.message.role !== "assistant" || !activeLlm) return;
    const m: any = e.message;
    write({ t: "llm_end", id: activeLlm, ts: now(), out: writeMsg(m), stop: m.stopReason, err: m.errorMessage, usage: m.usage, durMs: m.durationMs, model: `${m.provider}/${m.model}`, thinking: m.thinkingLevel });
    activeLlm = null;
  });

  pi.on("after_provider_response", (e) => {
    if (e.status >= 400) write({ t: "http", llm: activeLlm ?? pendingLlm, status: e.status });
  });

  pi.on("tool_execution_start", (e) => {
    write({ t: "tool", id: e.toolCallId, llm: lastLlm, run: run?.id, name: e.toolName, args: e.args, parent: e.parentToolCallId, ts: now() });
  });

  pi.on("tool_execution_end", (e) => {
    write({ t: "tool_end", id: e.toolCallId, ts: now(), ms: e.durationMs, ok: !e.isError, res: preview(e.result) });
  });

  pi.on("agent_settled", (e) => {
    if (run) write({ t: "run_end", id: run.id, ts: now(), aborted: !!e.aborted });
    run = null;
    activeLlm = null;
    pendingLlm = null;
    idle = true; write(stateRec());
  });

  pi.on("model_select", (_e, ctx) => write({ t: "model", model: modelStr(ctx) }));

  // /name, /title, or an extension calling setSessionName(): keep the viewer header and session list in sync
  pi.on("session_info_changed", (e) => write({ t: "name", name: e.name ?? null }));

  // ---------- /trace ----------
  const SUB = ["show", "on", "off", "start", "stop", "restart"];
  pi.registerCommand("trace", {
    description: "Trace: /trace = open current session in the viewer (starts it if needed) · on|off = record this pi instance · start|stop|restart = viewer server · show = URL",
    getArgumentCompletions: (prefix) => SUB.filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s })),
    handler: async (args, ctx) => {
      const arg = args.trim();
      const flag = () => (isRecording() ? "" : " · recording is off (/trace on)");

      if (arg === "on" || arg === "off") {
        if (arg === "on" && !ENABLED) { ctx.ui.notify("Trace: PI_TRACE=0 forbids recording", "error"); return; }
        setRecording(arg === "on");
        mkdirSync(TRACE_DIR, { recursive: true });
        if (arg === "on") {
          // The session record is written on session_start, which already happened while off: write it now so the
          // viewer has a file to open, and pick up the run counter from what is already on disk.
          init(ctx);
          loadFile();
          writeSessionRecord(ctx);
          listenSock(sessionId); write(stateRec());
        } else {
          // Off stays off: drop the resume marker so `pi -r` on this session does not pick recording back up.
          // (appended directly: write() is already off by now)
          recorded = false;
          if (file && existsSync(file)) appendFileSync(file, JSON.stringify({ t: "session", id: sessionId, rec: false, ts: now(), pid: process.pid }) + "\n");
        }
        ctx.ui.notify(arg === "on" ? `Trace: recording this pi instance (pid ${process.pid}), subagents included` : "Trace: recording off for this pi instance", "info");
        return;
      }

      if (arg === "start" || arg === "stop" || arg === "restart") {
        if (arg !== "start") await stopServer();
        if (arg !== "stop") {
          const ok = await startServer();
          if (!ok) { ctx.ui.notify(`Trace: viewer failed to start on ${baseUrl()}`, "error"); return; }
        }
        const up = await isUp();
        ctx.ui.notify(arg === "stop" ? (up ? "Trace: viewer still answering — is another one running?" : "Trace: viewer stopped") : `Trace: viewer ${arg === "restart" ? "restarted" : "started"} on ${baseUrl()} (pid ${up?.pid})`, arg === "stop" && up ? "warning" : "info");
        return;
      }

      // /trace and /trace show: make sure the viewer is up, then point at the current session
      if (!(await isUp()) && !(await startServer())) { ctx.ui.notify(`Trace: could not start the viewer on ${baseUrl()}`, "error"); return; }
      const base = baseUrl();
      const k = TOKEN ? `?k=${TOKEN}` : "";
      const target = `${base}/${sessionId.replace(/[^\w-]/g, "_")}${k}`;
      if (arg === "show") { ctx.ui.notify(`Trace: ${target}${flag()}`, "info"); return; }
      openBrowser(target);
      ctx.ui.notify(`Trace: ${target}${flag()}`, "info");
    },
  });

  function writeSessionRecord(ctx: ExtensionContext) {
    const h: any = ctx.sessionManager.getHeader?.();
    write({ t: "session", id: sessionId, rec: true, name: ctx.sessionManager.getSessionName(), cwd: ctx.cwd, ts: now(), model: modelStr(ctx), pid: process.pid, parent: sessionIdFromFile(h?.parentSession) });
  }
}

// ---------- viewer process control (server.mjs is a separate, detached process) ----------
const SERVER = join(dirname(fileURLToPath(import.meta.url)), "server.mjs");
const TOKEN = process.env.PI_TRACE_TOKEN || "";

async function startServer(): Promise<boolean> {
  if (await isUp()) return true;
  const code = await new Promise<number | null>((resolve) => {
    const c = spawn(process.execPath, [SERVER, "--detach"], { stdio: "ignore", detached: true }).on("exit", (c) => resolve(c)).on("error", () => resolve(null));
    c.unref();
  });
  return (await isUp()) != null;
}

async function stopServer(): Promise<boolean> {
  const h = await isUp();
  if (!h) return true;
  try { process.kill(h.pid, "SIGTERM"); } catch { return false; }
  for (let i = 0; i < 20 && (await isUp()); i++) await new Promise((r) => setTimeout(r, 100));
  return !(await isUp());
}

function openBrowser(url: string) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  spawn(cmd, args, { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
}
