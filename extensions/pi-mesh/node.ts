/**
 * pi-mesh glue: binds the pure modules (registry / inbox / client) to the pi extension API.
 *
 * Lifecycle (pi rebuilds the extension instance on newSession / switchSession / reload):
 *   session_start    → resolve config; client mode always; node mode when this session says so
 *                     (its registration, or --mesh-name): see registrations.ts
 *   before_agent_start → for peer-originated runs: apply tool whitelist + patch the `pi-mesh-peer` prompt section
 *   agent_settled    → reply to the peer, restore tools, admit the next queued ask
 *   session_shutdown → fail pending requests with session_replaced, close socket, deregister
 *
 * Every outbound promise is caught; a peer's failure can never take this process down.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { askPeer, cancelPeer, PeerDirectory, tellPeer, type AskResult, type PeerInfo } from "./client.js";
import { allowedTools, ensureDir, nameFromCwd, nodePaths, PEER_SECTION, peerSystemPrompt, resolveConfig, resolveHome } from "./config.js";
import { hintFor, MeshError, type ErrorCode } from "./errors.js";
import { Inbox, type InboxController, type InboxRequest, type TellRequest } from "./inbox.js";
import { MeshLogger } from "./log.js";
import { CAPS, CUSTOM_TYPE } from "./protocol.js";
import { makeRecord, probeSocket, Registry, sessionLabel } from "./registry.js";
import { pruneRegistrations, registrationFor, removeRegistration, setRegistration } from "./registrations.js";

type EvLog = (ev: string, data?: Record<string, unknown>) => void;
interface State {
  ctx: ExtensionContext | null;
  log: MeshLogger;
  registry: Registry | null;
  dir: PeerDirectory | null;
  inbox: Inbox | null;
  nodeName: string | null;
  savedTools: string[] | null;
  currentReq: InboxRequest | null;
  /** Hop of the peer message that started the current run (ask or tell); null outside a peer run, so a human run starts a new chain at 0. */
  peerHop: number | null;
  /** Session leaf id when the current peer run started: only assistant text appended after it may be replied with. */
  runFromId: string | null;
  /** True while the run that is executing was started by the inbox (ask or tell). */
  peerRunActive: boolean;
  runtimeOverride: { enabled: boolean; name?: string } | null;
  startedAt: number;
  /** True while this session is registered as a node (survives a restart). */
  registered: boolean;
  unregisterLiveness: (() => void) | null;
}

/**
 * pi-web's session-liveness registry: a registered node must outlive the host's idle shutdown,
 * since any peer may ask it at any time. pi-web stores the registry on globalThis under
 * `Symbol.for(key)` — a string key finds nothing there. A TUI or a plain rpc process has none.
 */
const LIVENESS_REGISTRY_KEY = "@agegr/pi-web/session-liveness/v1";
const LIVENESS_REGISTRY_SYMBOL = Symbol.for(LIVENESS_REGISTRY_KEY);
function livenessRegistry(): { register?: (provider: unknown) => () => void } | undefined {
  const g = globalThis as unknown as Record<PropertyKey, { register?: (provider: unknown) => () => void } | undefined>;
  return g[LIVENESS_REGISTRY_SYMBOL] ?? g[LIVENESS_REGISTRY_KEY];
}

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }], details: {} });

export function registerMesh(pi: ExtensionAPI): void {
  const st: State = { ctx: null, log: new MeshLogger(), registry: null, dir: null, inbox: null, nodeName: null, savedTools: null, currentReq: null, peerHop: null, runFromId: null, peerRunActive: false, runtimeOverride: null, startedAt: Date.now(), registered: false, unregisterLiveness: null };
  const ev: EvLog = (name, data) => st.log.log(name, data);

  pi.registerFlag("mesh-name", { type: "string", description: "以 pi-mesh 节点身份启动并注册该名字（默认仅客户端模式：可问别人，不被问）" });

  // ── helpers ───────────────────────────────────────────────────────────────

  const selfName = (): string => st.ctx ? nameFromCwd(st.ctx.cwd) : nameFromCwd(process.cwd());
  const modelLabel = (ctx: ExtensionContext | null): string | undefined => (ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
  const say = (ctx: ExtensionContext | null, msg: string, kind: "info" | "warning" | "error" = "info") => { try { ctx?.ui.notify(msg, kind); } catch { /* ignore */ } };
  /** Status-bar key; hosts may key on it (pi-web reads it to show why a start was refused). */
  const STATUS_KEY = "pi-mesh";
  /**
   * Say it, and leave it in the status bar too: a host (pi-web) shows that text where the person
   * clicked, not only in a terminal notification they may never see. `undefined` clears.
   */
  const report = (ctx: ExtensionContext | null, msg: string | undefined, kind: "info" | "warning" | "error" = "info") => {
    say(ctx, msg ?? "", kind);
    try { ctx?.ui.setStatus(STATUS_KEY, msg); } catch { /* ignore */ }
  };

  const leafId = (): string | null => (st.ctx ? st.ctx.sessionManager.getLeafId() : null);
  /** This session's file, or null before it has one (nothing to register by). */
  const sessionFile = (): string | null => {
    const file = st.ctx?.sessionManager?.getSessionFile?.();
    return typeof file === "string" && file ? file : null;
  };

  // ── liveness (pi-web) ────────────────────────────────────────────────────
  // While this session is a node it must outlive the host's idle shutdown: any peer may ask it at
  // any time. Hosts that care expose a liveness registry on globalThis; elsewhere nothing happens.
  // The host still owns the lifecycle — we only say "I am active".
  const registerLiveness = (): void => {
    const registry = livenessRegistry();
    const ctx = st.ctx;
    if (!registry?.register || !ctx) return;
    unregisterLiveness();
    st.unregisterLiveness = registry.register({
      name: "pi-mesh",
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: sessionFile() ?? undefined,
      isActive: () => st.inbox !== null,
    });
  };
  const unregisterLiveness = (): void => { st.unregisterLiveness?.(); st.unregisterLiveness = null; };

  /** Final assistant text appended after `afterId` (the leaf when the peer run started); "" when this run produced none. */
  function lastAssistantText(ctx: ExtensionContext, afterId: string | null): string {
    try {
      const branch = ctx.sessionManager.getBranch() as Array<{ id?: string; message?: { role?: string; content?: unknown } }>;
      let start = 0;
      if (afterId !== null) {
        const i = branch.findIndex((e) => e?.id === afterId);
        if (i < 0) { ev("run_marker_missing", { afterId, entries: branch.length }); return ""; }
        start = i + 1;
      }
      for (let i = branch.length - 1; i >= start; i--) {
        const m = branch[i]?.message;
        if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
        const t = (m.content as Array<{ type?: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
        if (t.trim()) return t;
      }
    } catch (e) { ev("last_assistant_text_failed", { message: String(e) }); }
    return "";
  }

  const controller = (): InboxController => ({
    isIdle: () => !!st.ctx && st.ctx.isIdle() && !st.peerRunActive,
    startAsk(req) {
      beginPeerRun(req.hop);
      st.currentReq = req;
      try {
        pi.sendMessage({ customType: CUSTOM_TYPE, content: `[mesh from:${req.from}] ${req.text}`, display: true,
          details: { origin: `agent:${req.from}`, requestId: req.id, hop: req.hop, kind: "ask" } }, { triggerTurn: true });
      } catch (e) { st.currentReq = null; endPeerRun(); throw e; }
    },
    startTell(req: TellRequest) {
      beginPeerRun(req.hop);
      try {
        pi.sendMessage({ customType: CUSTOM_TYPE, content: `[mesh from:${req.from}] ${req.text}`, display: true,
          details: { origin: `agent:${req.from}`, requestId: req.id, hop: req.hop, kind: "tell" } }, { triggerTurn: true });
      } catch (e) { endPeerRun(); throw e; }
    },
    abortCurrent() { if (!st.ctx) return false; st.ctx.abort(); return true; },
    info: () => ({ model: modelLabel(st.ctx), cwd: st.ctx?.cwd ?? process.cwd(), session: sessionFile() }),
  });

  /** A tell-triggered run counts hops too: without this, A→tell B→B ask C→C tell A… resets hop to 0 at every tell. */
  function beginPeerRun(hop: number): void {
    const fromId = leafId(); // read first: a stale ctx throws here and the inbox fails that request with nothing half-recorded
    st.peerHop = hop; st.runFromId = fromId;
  }
  function endPeerRun(): void { st.peerHop = null; st.runFromId = null; }

  // ── node lifecycle ────────────────────────────────────────────────────────

  /**
   * Come up as `name`. `quiet`: say nothing on a refusal — the caller is about to retry (a
   * restart race: the previous process that held the name is still shutting down).
   */
  async function startNode(ctx: ExtensionContext, name: string, quiet = false): Promise<boolean> {
    if (!st.registry) return false;
    const home = st.registry.home;
    const paths = nodePaths(home, name);
    ensureDir(paths.dir);
    if (await st.registry.isNameTaken(name)) {
      const holder = st.registry.get(name);
      if (!quiet) report(ctx, `⚠️ pi-mesh：节点名「${name}」已被占用（会话 ${sessionLabel(holder?.sessionFile)}），本会话保持客户端模式。换名：/mesh start <新名>`, "warning");
      ev("start_refused", { name, holder: holder?.sessionFile ?? null });
      return false;
    }
    // A node started before tokens were dropped left a token file beside its socket; nothing reads it now.
    try { rmSync(join(paths.dir, `${name}.token`), { force: true }); } catch { /* best effort */ }
    const inbox = new Inbox({
      sock: paths.sock, name, limits: cfg.limits, log: ev, controller: controller(),
      // A name claimed at auth is what the inbox pins `from` to: never this node's own, and never a record whose node is gone.
      // A name without a record (a client-mode session's) is fine — there is no node to impersonate.
      verifyPeer: async (n) => {
        if (n === name) return false;
        const rec = st.registry?.get(n);
        return !rec || (await probeSocket(rec.sock, 300)) === "connected";
      },
    });
    try { await inbox.listen(); }
    catch (e) { report(ctx, `⚠️ pi-mesh：监听 ${paths.sock} 失败：${String(e)}`, "error"); ev("listen_failed", { message: String(e) }); return false; }
    st.inbox = inbox;
    st.nodeName = name;
    st.registry.write(makeRecord({ name, sock: paths.sock, cwd: ctx.cwd, model: modelLabel(ctx), sessionFile: sessionFile() }));
    report(ctx, `🔌 pi-mesh 节点「${name}」在线`);
    ev("node_up", { name, sock: paths.sock });
    return true;
  }

  async function stopNode(reason: "stop" | "shutdown"): Promise<void> {
    const inbox = st.inbox;
    st.inbox = null;
    if (inbox) await inbox.close();
    if (st.nodeName && st.registry) st.registry.remove(st.nodeName);
    ev("node_down", { name: st.nodeName, reason });
    if (reason === "stop") report(st.ctx, undefined); // a shutdown leaves the bar to the host
    st.nodeName = null;
    st.currentReq = null;
    endPeerRun();
  }

  let cfg = resolveConfig({ cwd: process.cwd(), env: process.env });

  pi.on("session_start", async (_event, ctx) => {
    st.ctx = ctx;
    let settings: unknown;
    try { settings = (pi.getSettings() as Record<string, unknown> | undefined)?.mesh; } catch { settings = undefined; }
    const flag = pi.getFlag("mesh-name");
    st.log = new MeshLogger({ path: resolveConfig({ cwd: ctx.cwd, env: process.env }).logFile, debug: false });
    // The registration is this session's; registrations of sessions whose file is gone are dropped.
    const dropped = pruneRegistrations(resolveHome(process.env));
    if (dropped) ev("registrations_pruned", { dropped });
    const registration = registrationFor(resolveHome(process.env), sessionFile());
    st.registered = registration !== null;
    cfg = resolveConfig({
      flagName: typeof flag === "string" && flag ? flag : undefined, settings, runtime: st.runtimeOverride,
      registration: registration?.name ?? null, cwd: ctx.cwd, env: process.env,
    });
    st.log = new MeshLogger({ path: cfg.logFile, debug: cfg.debug });
    st.registry = new Registry(cfg.home, (name, data) => st.log.dbg(name, data));
    st.dir = new PeerDirectory({
      registry: st.registry, limits: cfg.limits, selfName: cfg.name, log: ev,
      // Runs inside a socket "data" callback; PeerConnection.route() contains a throw from pi.sendMessage (assertActive after /reload).
      onParkedLost: (peer, id, reason) => {
        ev("parked_lost", { peer, id, reason });
        pi.sendMessage({ customType: "mesh-parked-lost", content: `[mesh parked-lost from:${peer} request:${id} reason:${reason}]`, display: true, details: { peer, id, reason } }, {});
        say(st.ctx, `⚠️ ${peer} 的请求 ${id.slice(0, 12)} 已无法送达回复（${reason === "offline" ? "对方已下线" : "等待中的请求过多，被挤掉"}）。如仍需要结果，请重新发起。`);
      },
      onLateReply: (peer, m) => {
        ev("late_reply", { peer, id: m.id });
        // followUp + triggerTurn: idle → handled now; busy → handled when the current run ends. No user message needed.
        pi.sendMessage({ customType: "mesh-late-reply", content: `[mesh late-reply from:${peer} request:${m.id}] ${m.text}`, display: true, details: { origin: `agent:${peer}`, requestId: m.id, kind: "late-reply" } }, { deliverAs: "followUp", triggerTurn: true });
        say(st.ctx, `📩 ${peer} 的迟到回复已到达（request ${m.id.slice(0, 12)}），将自动处理。`);
      },
    });
    ev("session_start", { mode: ctx.mode ?? "?", node: cfg.nodeEnabled, name: cfg.name, registered: st.registered });
    if (!cfg.nodeEnabled) return;
    // A registered session comes up by itself. When the name is still held — a host restarting
    // brings the new process up while the old one is shutting down — wait for it to let go,
    // and only then say so if it never did.
    let up = await startNode(ctx, cfg.name, st.registered);
    for (let attempt = 1; !up && st.registered && attempt <= 3; attempt++) {
      ev("node_up_retry", { name: cfg.name, attempt });
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      if (st.runtimeOverride?.enabled === false) return; // /mesh stop meanwhile
      up = await startNode(ctx, cfg.name, attempt < 3);
    }
    if (up) registerLiveness();
  });

  // ── run shaping & routing ─────────────────────────────────────────────────

  pi.on("before_agent_start", async (event, _ctx) => {
    const msg = event.messageType === "custom" ? (event.message as { customType?: string; details?: { origin?: string; requestId?: string; hop?: number; kind?: string } }) : undefined;
    const sections = event.systemPromptOptions.sections;
    if (msg?.customType !== CUSTOM_TYPE) {
      // Any other run (human, another extension's custom message) must never carry the peer section.
      if (PEER_SECTION in sections) { const rest = { ...sections }; delete rest[PEER_SECTION]; event.systemPromptOptions.sections = rest; }
      return;
    }
    const from = (msg.details?.origin ?? "agent:?").replace(/^agent:/, "");
    const kind = msg.details?.kind;
    if (kind === "ask" || kind === "tell") st.peerRunActive = true;
    const active = pi.getActiveTools();
    st.savedTools = active;
    const allowed = allowedTools(cfg.peerTools, active);
    try { pi.setActiveTools(allowed); } catch (e) { ev("set_active_tools_failed", { message: String(e) }); }
    // Patch one named section instead of returning `systemPrompt` (which replaces the whole prompt and misses the
    // cache every time): pi diffs sections per run, so everything before <pi-mesh-peer> stays byte-identical.
    event.systemPromptOptions.sections = { ...sections, [PEER_SECTION]: peerSystemPrompt(from, kind ?? "") };
    ev("peer_run_start", { from, requestId: msg.details?.requestId, tools: allowed.length, policy: cfg.peerTools });
  });

  pi.on("agent_settled", async (event, ctx) => {
    if (st.savedTools) { try { pi.setActiveTools(st.savedTools); } catch (e) { ev("restore_tools_failed", { message: String(e) }); } st.savedTools = null; }
    const peerRun = st.peerRunActive;
    st.peerRunActive = false;
    const req = st.currentReq;
    st.currentReq = null;
    if (!st.inbox) { endPeerRun(); return; }
    // Only assistant text appended after the run's starting leaf counts: a run whose first LLM call failed must not
    // answer with the previous turn's text.
    const textOut = peerRun && !event.aborted ? lastAssistantText(ctx, st.runFromId) : "";
    endPeerRun();
    if (peerRun && textOut) ev("peer_run_settled", { id: req?.id, from: req?.from, aborted: event.aborted, bytes: textOut.length });
    st.inbox.hostSettled({ peerRun, text: textOut, aborted: event.aborted });
  });

  // /new, /resume and exit all abort → waitForIdle(); without this the settle→drain loop would keep starting queued peer runs and never go idle.
  pi.on("session_before_switch", async () => { st.inbox?.stop(); });
  pi.on("session_shutdown", async () => { st.inbox?.stop(); await stopNode("shutdown"); st.dir?.closeAll(); unregisterLiveness(); });

  // ── tools ─────────────────────────────────────────────────────────────────

  const requireDir = (): PeerDirectory => { if (!st.dir) throw new MeshError("internal", "mesh not initialized"); return st.dir; };
  const renderPeers = (peers: PeerInfo[]): string => {
    if (!peers.length) return "没有发现其他节点。节点需用 `--mesh-name <名>` 或 `/mesh start <名>` 显式上线；客户端模式只能发不能收。";
    const lines = peers.map((p) => {
      if (!p.online) return `  ${p.name}  离线  ${p.error ?? ""}`;
      const s = p.status;
      const busy = s ? (s.idle ? "空闲" : (s.queue ? `忙碌 · 排队 ${s.queue}` : "忙碌")) : "?";
      return `  ${p.name}  在线  ${busy}  session ${sessionLabel(s?.session ?? p.record.sessionFile)}  caps ${(s?.caps ?? p.record.caps).join("/")}${p.record.cwd ? `  ${p.record.cwd}` : ""}`;
    });
    return `pi-mesh 节点（${peers.length}）：\n${lines.join("\n")}`;
  };
  const renderAsk = (r: AskResult): string => {
    switch (r.status) {
      case "answered": return r.text ?? "";
      case "timeout": return `⏳ ${r.peer} 未在限定时间内回复（请求 ${r.id} 仍在对方队列）。晚到的回复会以 [mesh late-reply] 自动处理；可调 peer_cancel 取消。`;
      case "canceled": return `已取消对 ${r.peer} 的请求 ${r.id}。`;
      default: return `❌ 向 ${r.peer} 提问失败：${r.code ?? "unknown"}${r.message ? `（${r.message}）` : ""}\n${r.code ? hintFor(r.code, r.peer) : ""}`;
    }
  };
  /** Hop for an outbound message: a peer run (ask or tell) continues the chain, anything else starts at 0. */
  const nextHop = (): number => (st.peerHop === null ? 0 : st.peerHop + 1);

  pi.registerTool({
    name: "peer_list", label: "Mesh: 节点列表", description: "列出同机 pi-mesh 节点：在线、忙闲、排队、能力。向其他节点发消息前先调用。",
    parameters: Type.Object({}),
    async execute() {
      try { return text(renderPeers(await requireDir().list(cfg.name))); }
      catch (e) { return text(`❌ peer_list 失败：${String(e)}`); }
    },
  });

  pi.registerTool({
    name: "peer_ask", label: "Mesh: 问节点", description: "向同机另一个 pi 节点提问并等待回复。忙则排队（回执含位置）；最多等 waitSec 秒；超时返回 request_id，晚到的回复会以 [mesh late-reply] 到达并自动处理。回答 peer 问题时不得反问同一个 peer。",
    parameters: Type.Object({
      peer: Type.String({ description: "目标节点名" }),
      text: Type.String({ description: "问题或任务，纯文本；对方看不到本对话上下文，请自包含" }),
      waitSec: Type.Optional(Type.Number({ description: "最多等待秒数，默认 120" })),
      context_id: Type.Optional(Type.String({ description: "可选，同一多轮对话共用一个 id" })),
    }),
    async execute(_id, p, signal, onUpdate) {
      // No-ask-back rule: while answering a peer's ask, never ask that same peer (deadlock guard).
      if (st.currentReq && st.currentReq.from === p.peer) return text(`拒绝：当前正在回答 ${p.peer} 的请求，不能反问它（防死锁）。请基于现有信息作答，或在本轮结束后再问。`);
      const hop = nextHop();
      try {
        const r = await askPeer(requireDir(), p.peer, p.text, { waitMs: p.waitSec ? p.waitSec * 1000 : undefined, signal: signal ?? undefined, onUpdate: (text, details) => onUpdate?.({ content: [{ type: "text", text }], details }), contextId: p.context_id, hop });
        return text(renderAsk(r));
      } catch (e) { const me = e instanceof MeshError ? e : new MeshError("internal", String(e)); return text(renderAsk({ status: "error", peer: p.peer, id: "", code: me.code, message: me.message, ms: 0 })); }
    },
  });

  pi.registerTool({
    name: "peer_tell", label: "Mesh: 通知节点", description: "向同机另一个 pi 节点发一条不需要回复的消息。对方空闲时立即处理，忙时排队到下一轮。立即返回回执。",
    parameters: Type.Object({ peer: Type.String(), text: Type.String({ description: "消息，纯文本、自包含" }), context_id: Type.Optional(Type.String()) }),
    async execute(_id, p) {
      const hop = nextHop();
      try {
        const r = await tellPeer(requireDir(), p.peer, p.text, { contextId: p.context_id, hop });
        if (r.status === "error") return text(`❌ peer_tell 失败：${r.code ?? "unknown"}${r.message ? `（${r.message}）` : ""}\n${r.code ? hintFor(r.code, p.peer) : ""}`);
        return text(`已送达 ${p.peer}（${r.status === "handled" ? "对方空闲，已开始处理" : "对方忙碌，已排队"}）· ${r.id}`);
      } catch (e) { return text(`❌ peer_tell 失败：${String(e)}`); }
    },
  });

  pi.registerTool({
    name: "peer_cancel", label: "Mesh: 取消请求", description: "取消对某节点的 peer_ask（排队中的移除，运行中的中止）。",
    parameters: Type.Object({ peer: Type.String(), request_id: Type.String({ description: "peer_ask 超时返回的 request_id" }) }),
    async execute(_id, p) {
      try {
        const r = await cancelPeer(requireDir(), p.peer, p.request_id);
        return text(r.status === "canceled" ? `已取消 ${p.peer} 的请求 ${p.request_id}` : r.status === "not_found" ? `${p.peer} 找不到请求 ${p.request_id}（可能已完成）` : `❌ 取消失败：${r.code ?? ""} ${r.message ?? ""}`);
      } catch (e) { return text(`❌ peer_cancel 失败：${String(e)}`); }
    },
  });

  // ── /mesh command ─────────────────────────────────────────────────────────

  const SUB = ["status", "start", "stop", "ask", "tell", "doctor"];
  pi.registerCommand("mesh", {
    description: "pi-mesh 节点通信：/mesh 看状态 · /mesh start [名] 让这条会话作为节点上线并记住 · /mesh stop 下线并取消注册 · /mesh ask|tell|doctor",
    getArgumentCompletions: (prefix) => {
      const parts = prefix.split(/\s+/);
      if (parts.length <= 1) return SUB.filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
      return null;
    },
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = parts[0];
      const arg = parts.slice(1).join(" ");
      try {
        switch (sub) {
          case undefined:
          case "status": {
            if (!st.dir) return say(ctx, "pi-mesh 尚未初始化。", "warning");
            const peers = await st.dir.list(cfg.name);
            const me = st.inbox ? `本机：节点「${st.nodeName}」在线 · ${st.inbox.busy ? "忙碌" : "空闲"}${st.inbox.queueLength ? ` · 排队 ${st.inbox.queueLength}` : ""}${st.registered ? " · 已记住这条会话" : ""}` : `本机：客户端模式（${cfg.name}）· 只能发不能收 · /mesh start 上线`;
            return pi.sendMessage({ customType: "mesh-status", content: `${me}\n${renderPeers(peers)}`, display: true }, {});
          }
          case "start": {
            const name = arg || cfg.name;
            if (st.inbox) return say(ctx, `已是节点「${st.nodeName}」。先 /mesh stop 再换名。`, "warning");
            // Register first: a name another session holds is refused before anything is started.
            const home = cfg.home;
            const registered = setRegistration(home, sessionFile(), name);
            if (!registered.ok) return report(ctx, `⚠️ pi-mesh：${registered.reason}`, "warning");
            st.runtimeOverride = { enabled: true, name };
            if (!(await startNode(ctx, name))) { // a live process holds the name (--mesh-name, another host)
              removeRegistration(home, sessionFile());
              st.runtimeOverride = null;
              return; // startNode reported why
            }
            st.registered = true;
            registerLiveness();
            return report(ctx, `🔌 pi-mesh 节点「${name}」在线 · 已记住这条会话`);
          }
          case "stop": {
            st.runtimeOverride = { enabled: false };
            const forgotten = removeRegistration(cfg.home, sessionFile());
            st.registered = false;
            unregisterLiveness();
            if (!st.inbox) return report(ctx, forgotten ? "🔁 pi-mesh：已取消这条会话的节点注册；它当前没有在线" : "pi-mesh：当前不是节点");
            await stopNode("stop");
            return say(ctx, `🔁 pi-mesh 节点已下线，回到客户端模式${forgotten ? "，并不再自动上线" : ""}。`);
          }
          case "ask": {
            const sp = arg.indexOf(" ");
            if (sp < 0) return say(ctx, "用法: /mesh ask <节点> <问题>", "warning");
            const peer = arg.slice(0, sp), q = arg.slice(sp + 1);
            const r = await askPeer(requireDir(), peer, q, { onUpdate: (t) => ctx.ui.setStatus("pi-mesh", t) });
            ctx.ui.setStatus("pi-mesh", undefined);
            return pi.sendMessage({ customType: "mesh-status", content: `问 ${peer}：${q}\n\n${renderAsk(r)}`, display: true }, {});
          }
          case "tell": {
            const sp = arg.indexOf(" ");
            if (sp < 0) return say(ctx, "用法: /mesh tell <节点> <消息>", "warning");
            const peer = arg.slice(0, sp), m = arg.slice(sp + 1);
            const r = await tellPeer(requireDir(), peer, m, {});
            return say(ctx, r.status === "error" ? `❌ ${r.code ?? ""} ${r.message ?? ""}\n${r.code ? hintFor(r.code, peer) : ""}` : `已送达 ${peer}（${r.status === "handled" ? "已开始处理" : "已排队"}）`, r.status === "error" ? "error" : "info");
          }
          case "doctor": {
            const home = cfg.home;
            const lines = [
              `pi-mesh doctor`,
              `  能力      caps ${CAPS.join("/")}`,
              `  模式      ${st.inbox ? `节点「${st.nodeName}」` : `客户端（${cfg.name}）`}`,
              `  目录      ${home}`,
              `  socket    ${st.inbox ? nodePaths(home, st.nodeName!).sock + " (listening)" : "—（客户端模式无 socket）"}`,
              `  限制      连接 ${cfg.limits.maxConns} · 排队 ${cfg.limits.maxQueue} · 每节点并发 ${cfg.limits.maxInflightPerPeer} · 速率 ${cfg.limits.ratePerMin}/min · hop ≤ ${cfg.limits.hopLimit}`,
              `  peer 工具 ${typeof cfg.peerTools === "string" ? cfg.peerTools : cfg.peerTools.join(",")}`,
              `  日志      ${cfg.logFile}${cfg.debug ? " (debug on)" : ""}`,
              `  修复      节点名冲突 → /mesh start <新名>；连不上 → 对方 /mesh status 看是否在线；鉴权失败 → 对方 /mesh stop && /mesh start`,
            ];
            if (st.dir) lines.push(renderPeers(await st.dir.list(cfg.name)));
            return pi.sendMessage({ customType: "mesh-status", content: lines.join("\n"), display: true }, {});
          }
          default:
            return say(ctx, `未知子命令 ${sub}。可用：${SUB.join(" / ")}`, "warning");
        }
      } catch (e) {
        ev("command_failed", { sub, message: String(e) });
        say(ctx, `❌ /mesh ${sub ?? ""} 失败：${String(e)}`, "error");
      }
    },
  });
}

