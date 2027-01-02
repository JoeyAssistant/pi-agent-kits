/**
 * pi-spawn — copy the current session into a clone that comes up as a pi-mesh node.
 * Entry point. The logic is in spawn.ts.
 *
 *   spawn(name) → copies this session's active branch into a new session file named `name`,
 *   asks pi-web to start it and run `/mesh start <name>` there; without pi-web, registers
 *   the name only. Afterwards the caller drives the clone with peer_ask / peer_tell.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { piWebFromEnv, renderResult, SpawnError, spawnClone } from "./spawn.js";

export default function piSpawn(pi: ExtensionAPI): void {
  let ctx: ExtensionContext | null = null;
  pi.on("session_start", async (_event, c) => { ctx = c; });

  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });

  pi.registerTool({
    name: "spawn",
    label: "Spawn: 创建分身",
    description:
      "复制当前会话为一个分身并让它以 pi-mesh 节点上线（继承本会话到此为止的全部上下文）。" +
      "启动两个分身各做一件事：调用两次，name 不同。上线后用 peer_ask 给它派活（任务书自包含），用 peer_tell 下指令；" +
      "分身的结果不会自动回来，要结果就 peer_ask。",
    parameters: Type.Object({
      name: Type.String({ description: "节点名，也是分身的会话名：小写字母、数字、-，以字母开头，最长 64" }),
    }),
    async execute(_id, p, _signal, _onUpdate, toolCtx) {
      try {
        const sm = (toolCtx ?? ctx)?.sessionManager;
        const sessionFile = sm?.getSessionFile?.();
        if (!sessionFile) return text("❌ 当前会话还没有保存成文件；先发一条消息再 spawn");
        const r = await spawnClone({ sessionFile, leafId: sm.getLeafId?.() ?? null, name: p.name, piWeb: piWebFromEnv() });
        return text(renderResult(r));
      } catch (e) {
        return text(`❌ spawn 失败：${e instanceof SpawnError ? e.message : String(e)}`);
      }
    },
  });
}
