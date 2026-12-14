/**
 * pi-session-title: name sessions automatically so /resume shows what a session is about
 * instead of its first message (which is usually just "hi").
 *
 * After the 6th user turn has settled, one side-channel LLM call reads the conversation so far
 * and writes a short title with pi.setSessionName(). The title is stored in the session file
 * (session_info entry), so /resume, /tree and the trace viewer all show it.
 *
 * Rules:
 *   - never overwrites a name that already exists (yours via /name, or one set earlier)
 *   - runs once per session; later turns do not rename
 *   - naming happens off the conversation: no message is added to the context, nothing is shown
 *     except a small notification; failure is silent
 *   - sessions resumed without a name get one after their next settled turn
 *
 * Env:  PI_SESSION_TITLE=0            disable
 *       PI_SESSION_TITLE_TURNS=N      name after N user turns (default 6)
 *       PI_SESSION_TITLE_MODEL=p/m    provider/model for the side call (default: current model)
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const ENABLED = process.env.PI_SESSION_TITLE !== "0";
const TURNS = Math.max(1, Number(process.env.PI_SESSION_TITLE_TURNS || 6));
const MODEL = process.env.PI_SESSION_TITLE_MODEL || "";
const MAX_CHARS = 12_000; // conversation excerpt handed to the model

export default function (pi: ExtensionAPI) {
  if (!ENABLED) return;

  let busy = false; // a naming call is in flight
  let done = false; // named, or gave up for this session

  function countUserTurns(ctx: ExtensionContext): number {
    let n = 0;
    for (const e of ctx.sessionManager.getBranch()) {
      if (e.type === "message" && (e.message as any).role === "user") n++;
    }
    return n;
  }

  // Conversation as plain text: user/assistant text, tool calls summarised as one line each.
  function transcript(ctx: ExtensionContext): string {
    const lines: string[] = [];
    for (const e of ctx.sessionManager.getBranch()) {
      if (e.type !== "message") continue;
      const m = e.message as any;
      const c = m.content;
      if (m.role === "user") {
        const text = typeof c === "string" ? c : (c || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
        if (text.trim()) lines.push(`User: ${text.trim()}`);
      } else if (m.role === "assistant") {
        for (const b of c || []) {
          if (b.type === "text" && b.text.trim()) lines.push(`Assistant: ${b.text.trim()}`);
          else if (b.type === "toolCall") lines.push(`Assistant called ${b.name}(${JSON.stringify(b.arguments).slice(0, 200)})`);
        }
      }
    }
    // Keep the head (the opening request usually states the goal) and the tail (what it became).
    const s = lines.join("\n");
    return s.length <= MAX_CHARS ? s : s.slice(0, MAX_CHARS / 2) + "\n…\n" + s.slice(-MAX_CHARS / 2);
  }

  function parseTitle(raw: string): string | undefined {
    // Accept a bare line, or JSON {"title": "..."}; strip quotes and trailing punctuation.
    let t = raw.trim();
    if (/^\{[\s\S]*\}$/.test(t)) { try { const j = JSON.parse(t); t = String(j.title ?? j.name ?? ""); } catch {} }
    t = t
      .replace(/^(title|name|session title|标题|会话名)\s*[:：]\s*/i, "")
      .replace(/^["'「“]+|["'」”]+$/g, "")
      .replace(/[.。!！]+$/, "")
      .replace(/\s+/g, " ")
      .trim();
    return t || undefined;
  }

  /** Returns true when the session has a name afterwards. */
  async function nameSession(ctx: ExtensionContext, force = false): Promise<boolean> {
    const sm = ctx.sessionManager;
    if (sm.getSessionName()) { done = true; return true; }
    // A subagent session (pi-subagents creates it with a parentSession) gets one task and is done after a
    // turn or two: it would never reach TURNS, so name it after its first settled turn.
    const isChild = !!(ctx.sessionManager as any).getHeader?.()?.parentSession;
    if (busy || (!force && countUserTurns(ctx) < (isChild ? 1 : TURNS))) return false;

    let model = ctx.model as any;
    if (MODEL) {
      const i = MODEL.indexOf("/");
      const found = ctx.modelRegistry.find(MODEL.slice(0, i), MODEL.slice(i + 1));
      if (found) model = found;
    }
    if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) { done = true; return false; }

    busy = true;
    try {
      const text = transcript(ctx);
      if (!text) return false;
      const res = await ctx.modelRegistry.complete(model, {
        messages: [{
          role: "user",
          content: [{ type: "text", text:
            `Write a short title (at most 8 words, no quotes, no trailing punctuation) that lets the owner recognise this coding-agent session in a session list. Name the actual task or topic the session is about — not "greeting" or "chat". Write the title in the same language as the user's messages (Chinese in → Chinese title, English in → English title). Output the title only.\n\n<session>\n${text}\n</session>\n\nTitle:` }],
          timestamp: Date.now(),
        }],
      }, { maxTokens: 40, cacheRetention: "none", sessionId: `session-title-${Date.now()}` } as any);
      const raw = (res.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
      const title = parseTitle(raw);
      if (!title) return false;
      pi.setSessionName(title);
      done = true;
      ctx.ui.notify(`Session titled: ${title}`, "info");
      return true;
    } catch {
      // offline / provider error: stay quiet, retry after the next settled turn
      return false;
    } finally {
      busy = false;
    }
  }

  pi.on("session_start", () => { busy = false; done = false; });
  pi.on("session_shutdown", () => { busy = false; done = false; });
  // Return the promise so the runner awaits it: in print mode the process would otherwise exit
  // before the side-channel call finishes, and the title would never be written.
  pi.on("agent_settled", async (e, ctx) => {
    if (e.aborted || done) return;
    await nameSession(ctx);
  });

  pi.registerCommand("title", {
    description: "Title the current session now from its conversation (shown in /resume), or set one with /title <name>",
    getArgumentCompletions: () => [],
    handler: async (args, ctx) => {
      const arg = args.trim();
      if (arg) {
        pi.setSessionName(arg);
        done = true;
        ctx.ui.notify(`Session named: ${arg}`, "info");
        return;
      }
      const current = ctx.sessionManager.getSessionName();
      if (current) { done = true; ctx.ui.notify(`Session already titled: ${current} (use /title <name> to change)`, "info"); return; }
      if (!(await nameSession(ctx, true))) ctx.ui.notify("Could not title the session (model unavailable or empty conversation)", "warning");
    },
  });
}
