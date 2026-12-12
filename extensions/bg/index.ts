/**
 * bg — run shell commands in the background without blocking the agent.
 *
 * One tool, three actions:
 *   start  → spawn detached, return at once; the result is delivered to the
 *            agent when the process exits (triggerTurn wakes it)
 *   status → list tasks / show one task (running or recently finished)
 *   kill   → SIGTERM the process group, SIGKILL after 5s if still alive
 *
 * Output is capped at TAIL_BYTES; the full log stays on disk.
 * Finished tasks are kept for RETAIN_MS so `status` can still answer for them.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, openSync, closeSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";

const LOG_DIR = join(homedir(), ".pi", "bg");
const TAIL_BYTES = 8 * 1024;
const RETAIN_MS = 10 * 60 * 1000;
const KILL_GRACE_MS = 5000;

type Task = {
  id: number;
  command: string;
  log: string;
  pid?: number;
  startedAt: number;
  endedAt?: number;
  code?: number | null;
  signal?: string | null;
};

let tasks = new Map<number, Task>();
let nextId = 1;

function tail(path: string): string {
  const size = statSync(path).size;
  const len = Math.min(size, TAIL_BYTES);
  const buf = Buffer.alloc(len);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function describe(t: Task, now = Date.now()): string {
  if (t.endedAt == null) {
    return `#${t.id} running for ${Math.round((now - t.startedAt) / 1000)}s: ${t.command}`;
  }
  const how = t.signal ? `killed by ${t.signal}` : `exit code ${t.code}`;
  return `#${t.id} finished ${Math.round((now - t.endedAt) / 1000)}s ago (${how}): ${t.command}`;
}

function sweep() {
  const cutoff = Date.now() - RETAIN_MS;
  for (const [id, t] of tasks) if (t.endedAt != null && t.endedAt < cutoff) tasks.delete(id);
}

export default function (pi: ExtensionAPI) {
  mkdirSync(LOG_DIR, { recursive: true });

  pi.registerTool({
    name: "bg",
    label: "Background",
    description:
      "Manage background shell commands without blocking the conversation. " +
      "action=start: run a command in the background; returns at once with a task id, and the output is delivered to you automatically when it finishes, so end your turn and do not poll. " +
      "action=status: show one task by id, or all tasks when id is omitted. " +
      "action=kill: stop a running task (SIGTERM to its process group). " +
      "Use start for any command that may take minutes: installs, downloads, builds, full-disk scans, long scripts.",
    promptSnippet: "Start, check, or kill a long-running shell command in the background; results are delivered to you when they finish",
    promptGuidelines: [
      "Before each tool call, consider how long it will take; if it may take minutes, use bg with action start instead of bash, then end your turn: the result is delivered to you when it finishes, so never wait with sleep or polling.",
      "Use bg with action status to check a background task, action kill to stop it.",
    ],
    parameters: Type.Object({
      action: StringEnum(["start", "status", "kill"] as const),
      command: Type.Optional(Type.String({ description: "Shell command to run (action=start)" })),
      id: Type.Optional(Type.Number({ description: "Task id (action=status without it lists all; action=kill)" })),
      cwd: Type.Optional(Type.String({ description: "Working directory (action=start; default: session cwd)" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const now = Date.now();
      const text = (s: string) => ({ content: [{ type: "text" as const, text: s }], details: {} });

      // ---- status ----
      if (params.action === "status") {
        sweep();
        if (params.id != null) {
          const t = tasks.get(params.id);
          if (!t) return text(`No task #${params.id}.`);
          let s = describe(t, now);
          if (t.endedAt != null) s += `\nOutput (last ${TAIL_BYTES / 1024} KB):\n${tail(t.log) || "(no output)"}\nLog: ${t.log}`;
          return text(s);
        }
        if (tasks.size === 0) return text("No background tasks.");
        return text([...tasks.values()].map(t => describe(t, now)).join("\n"));
      }

      // ---- kill ----
      if (params.action === "kill") {
        if (params.id == null) return text("kill requires id.");
        const t = tasks.get(params.id);
        if (!t) return text(`No task #${params.id}.`);
        if (t.endedAt != null) return text(`${describe(t, now)}\nNothing to kill.`);
        if (t.pid == null) return text(`#${t.id} has no pid; cannot kill.`);
        try {
          process.kill(-t.pid, "SIGTERM");
        } catch (e) {
          try { process.kill(t.pid, "SIGTERM"); } catch { /* already gone */ }
        }
        const pid = t.pid;
        setTimeout(() => { try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } }, KILL_GRACE_MS).unref();
        return text(`Sent SIGTERM to bg task #${t.id} (pid ${pid}, process group). Its exit will be reported as "killed by SIGTERM".`);
      }

      // ---- start ----
      if (!params.command) return text("start requires command.");
      const id = nextId++;
      const log = join(LOG_DIR, `${id}.log`);
      const out = openSync(log, "w");
      const child: ChildProcess = spawn(params.command, {
        cwd: params.cwd || ctx.cwd,
        shell: true,
        detached: true,
        stdio: ["ignore", out, out],
      });
      closeSync(out);
      child.unref();

      const task: Task = { id, command: params.command, log, pid: child.pid, startedAt: now };
      tasks.set(id, task);

      child.on("exit", (code, signal) => {
        task.endedAt = Date.now();
        task.code = code;
        task.signal = signal;
        const status = signal ? `killed by ${signal}` : `exit code ${code}`;
        const output = tail(log) || "(no output)";
        pi.sendMessage(
          {
            customType: "bg-result",
            content:
              `Background task #${id} finished with ${status}.\nCommand: ${task.command}\n` +
              `Output (last ${TAIL_BYTES / 1024} KB):\n${output}\nLog: ${log}\n` +
              (signal ? "It was stopped, not completed; do not present its output as a final result." : "Report this result to the user."),
            display: true,
            details: { id, command: task.command, code, signal, log },
          },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      });

      child.on("error", (err) => {
        if (task.endedAt != null) return;
        task.endedAt = Date.now();
        task.signal = "spawn error";
        pi.sendMessage(
          {
            customType: "bg-result",
            content: `Background task #${id} failed to start: ${err.message}\nCommand: ${task.command}`,
            display: true,
            details: { id, command: task.command, error: err.message },
          },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      });

      return text(
        `Started bg task #${id} (pid ${task.pid}): ${task.command}\n` +
        `The result will be delivered to you when it finishes. Do not wait or poll; end your turn now.`,
      );
    },
  });
}
