/**
 * model-switch — let the agent switch the session's model by task difficulty.
 *
 * Registers one tool, `switch_model(model, reason)`. Resolution mirrors `/model`:
 * "provider/id" exactly, or a bare id among the session's available models.
 * Guardrails: optional allowlist (`modelSwitch.allow`), user notification and a transcript
 * entry on every switch, and the same model / unknown targets are refused with a clear message.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isAllowed, needsConfirm, readSettings, ref, resolveTarget, type ModelRef } from "./policy.js";

type Model = ModelRef & { name?: string };

export default function modelSwitch(pi: ExtensionAPI): void {
  const settingsOf = () => readSettings((pi.getSettings() as Record<string, unknown> | undefined)?.modelSwitch);
  const available = (ctx: { modelRegistry: { getAvailable(): unknown[] } }): ModelRef[] =>
    ctx.modelRegistry.getAvailable().map((m) => m as Model);

  pi.registerTool({
    name: "switch_model",
    label: "切换模型",
    description: [
      "切换当前会话的模型（保留上下文），用于按任务难度匹配模型、节省额度：",
      "简单、短、机械的任务（改格式、查一个值、总结一小段、回答一句话）切到 Flash；",
      "复杂推理、长任务、多步工具调用切到高级模型（glm-5.4 / MiniMax-M4）。",
      "只在任务难度明显变化时切换，并说明理由；同一任务中途不要反复切换。",
    ].join(""),
    parameters: Type.Object({
      model: Type.String({ description: '目标模型："provider/id"（如 minimax-cn/MiniMax-M3.1-Flash）或模型 id（如 glm-5.3-flash）' }),
      reason: Type.String({ description: "一句话说明为什么现在切换（会展示给用户）" }),
    }),
    async execute(_id, p, _signal, _onUpdate, ctx) {
      const text = (s: string) => ({ content: [{ type: "text" as const, text: s }], details: {} });
      const settings = settingsOf();
      const list = available(ctx);
      const r = resolveTarget(p.model, list, (prov, id) => ctx.modelRegistry.find(prov, id) as Model | undefined);
      if (!r.ok) return text(`❌ ${r.error}`);
      const target = r.model as Model;
      const current = ctx.model as Model | undefined;
      if (current && current.provider === target.provider && current.id === target.id) return text(`当前已经是 ${ref(target)}，无需切换。`);
      if (!isAllowed(target, settings.allow)) return text(`❌ ${ref(target)} 不在允许范围（modelSwitch.allow）。允许：${settings.allow!.join(" · ")}`);
      if (needsConfirm(target, settings.confirm)) return text(`⏸ ${ref(target)} 需要用户确认后才能切换（modelSwitch.confirm）。请先向用户说明理由。`);
      const ok = await pi.setModel(target as never);
      if (!ok) return text(`❌ 切换到 ${ref(target)} 失败：该 provider 未配置凭证。`);
      const note = `🔁 模型已切到 ${ref(target)}（原因：${p.reason}）`;
      try { ctx.ui.notify(note, "info"); } catch { /* rpc mode without UI */ }
      pi.sendMessage({ customType: "model-switch", content: note, display: true, details: { from: current ? ref(current) : null, to: ref(target), reason: p.reason } }, {});
      return text(`${note}。下一轮起由 ${ref(target)} 响应。`);
    },
  });
}
