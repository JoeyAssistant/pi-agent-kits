#!/usr/bin/env node
/**
 * End-to-end: two REAL pi processes talking through pi-mesh over Unix sockets.
 *
 *   hub      — client mode (default), driven via RPC
 *   alpha — node mode (--mesh-name alpha), answers the hub's peer_ask
 *
 * Requires pi credentials (uses the configured model). Run: npm run test:e2e
 * Exit code 0 = all checks passed.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";

import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ext = join(here, "..", "..", "index.ts");
const PI_BIN = process.env.PI_BIN ?? (existsSync(join(process.env.HOME, ".pi", "agent", "bin", "pi")) ? join(process.env.HOME, ".pi", "agent", "bin", "pi") : "pi");
const MODEL = process.env.PI_MESH_E2E_MODEL ?? "zai-coding-cn/glm-5.3-flash";
const home = mkdtempSync("/tmp/pi-mesh-e2e-");
const env = { ...process.env, PI_MESH_HOME: home };
const results = [];
const ok = (name, pass, detail = "") => { results.push(pass); console.log(`${pass ? "✅" : "❌"} ${name}${detail ? " — " + detail : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startPi(cwd, args) {
  const child = spawn(PI_BIN, ["--mode", "rpc", "--no-session", "--model", MODEL, "-e", ext, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const events = [];
  let buf = "";
  child.stdout.on("data", (d) => { buf += d.toString(); let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l) { try { events.push(JSON.parse(l)); } catch { /* ignore */ } } } });
  let err = "";
  child.stderr.on("data", (d) => { err += d.toString(); });
  const lastAssistantText = () => {
    let out = "";
    for (const e of events) if (e.type === "message_end" && e.message?.role === "assistant") { const t = (e.message.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join(""); if (t.trim()) out = t; }
    return out;
  };
  const waitFor = async (pred, ms, what) => { const t0 = Date.now(); while (!pred()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`); await sleep(100); } };
  const prompt = (message) => new Promise((resolve, reject) => {
    const id = `p${Date.now()}`;
    const t = setTimeout(() => reject(new Error(`prompt ${id} timed out`)), 180_000);
    const check = setInterval(() => { const r = events.find((e) => e.type === "response" && e.id === id); if (r) { clearTimeout(t); clearInterval(check); resolve(r); } }, 100);
    child.stdin.write(JSON.stringify({ id, type: "prompt", message }) + "\n");
  });
  const stop = () => new Promise((resolve) => { child.once("exit", resolve); child.stdin.end(); setTimeout(() => child.kill("SIGTERM"), 3000).unref(); });
  return { child, events, lastAssistantText, waitFor, prompt, stop, stderr: () => err };
}

try {
  const fin = startPi(mkdtempSync(join(home, "alpha-")), ["--mesh-name", "alpha"]);
  await fin.waitFor(() => existsSync(join(home, "nodes", "alpha.json")), 30_000, "alpha node record");
  ok("alpha 上线：注册文件 + socket", existsSync(join(home, "nodes", "alpha.sock")) && JSON.parse(readFileSync(join(home, "nodes", "alpha.json"), "utf8")).name === "alpha");

  const hub = startPi(mkdtempSync(join(home, "hub-")), []);
  await hub.waitFor(() => hub.events.some((e) => e.type === "agent_settled") || hub.events.some((e) => e.type === "response"), 30_000, "hub startup").catch(() => {});
  await sleep(1500);
  ok("hub 默认客户端模式：无注册文件", !existsSync(join(home, "nodes", "hub.json")));

  // 1. peer_ask through a real LLM on both sides
  const r1 = await hub.prompt("调用 peer_ask 工具，向节点 alpha 提问：2+2 等于几？只回复对方给你的答案，不要加任何其他文字。");
  await hub.waitFor(() => hub.events.some((e) => e.type === "agent_settled"), 170_000, "hub ask settled");
  const toolEnd = hub.events.find((e) => e.type === "tool_execution_end" && e.toolName === "peer_ask");
  const answer = hub.lastAssistantText();
  ok("peer_ask 工具被执行并返回", !!toolEnd && !toolEnd.isError, JSON.stringify(toolEnd?.result?.content?.[0]?.text ?? "").slice(0, 80));
  ok("hub 最终回复包含 alpha 的答案", /4/.test(answer), answer.slice(0, 60));
  const finSettled = fin.events.filter((e) => e.type === "agent_settled").length;
  ok("alpha 真的跑了一个 run 来回答", finSettled >= 1);

  // 2. peer_list via /mesh status (extension command, no run)
  const r2 = await hub.prompt("/mesh status");
  await sleep(500);
  if (process.env.MESH_E2E_DEBUG) console.log("DEBUG response:", JSON.stringify(r2), "types:", [...new Set(hub.events.map((e) => e.type))].join(","), "\n", hub.events.slice(-6).map((e) => JSON.stringify(e).slice(0, 160)).join("\n"));
  const statusEntry = hub.events.find((e) => (e.type === "entry_appended" || e.type === "message_end") && JSON.stringify(e).includes("mesh-status"));
  ok("/mesh status 列出 alpha 在线", r2.data?.disposition === "handled" && !!statusEntry && /alpha/.test(JSON.stringify(statusEntry)) && /在线/.test(JSON.stringify(statusEntry)));

  // 3. tell + cancel path through real tools
  const r3 = await hub.prompt("先调用 peer_tell 告诉 alpha「记录：今天测试通过」，然后把工具返回的文本原样回复我。");
  await hub.waitFor(() => hub.events.some((e) => e.type === "tool_execution_end" && e.toolName === "peer_tell"), 120_000, "peer_tell");
  ok("peer_tell 送达并返回回执", /已送达/.test(JSON.stringify(hub.events.find((e) => e.type === "tool_execution_end" && e.toolName === "peer_tell")?.result ?? "")));

  // 4. shutdown deregisters
  await hub.stop();
  await fin.stop();
  await sleep(300);
  ok("alpha 下线后注册文件与 socket 已清理", !existsSync(join(home, "nodes", "alpha.json")) && !existsSync(join(home, "nodes", "alpha.sock")));
  if (fin.stderr().trim()) console.log("alpha stderr:\n" + fin.stderr().slice(0, 500));
  if (hub.stderr().trim()) console.log("hub stderr:\n" + hub.stderr().slice(0, 500));
} catch (e) {
  ok("e2e completed", false, String(e));
} finally {
  rmSync(home, { recursive: true, force: true });
}
const passed = results.filter(Boolean).length;
console.log(`\nE2E 结果：${passed}/${results.length} 通过`);
process.exit(passed === results.length ? 0 : 1);
