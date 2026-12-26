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
import { isAllowed, needsConfirm, parseTarget, readSettings, ref, resolveTarget, usableModels, type ModelRef } from "./policy.js";

type Model = ModelRef & { name?: string };

export default function modelSwitch(pi: ExtensionAPI): void {
  const settingsOf = () => readSettings((pi.getSettings() as Record<string, unknown> | undefined)?.modelSwitch);
  /** #11: resolve inside the session's model scope when one is configured — the same set `/model` offers first. */
  const available = (ctx: { modelRegistry: { getAvailable(): unknown[] }; scopedModels?: readonly { model?: unknown }[] }): ModelRef[] =>
    usableModels(ctx.modelRegistry.getAvailable().map((m) => m as Model), (ctx.scopedModels ?? []).map((s) => s.model as ModelRef));

  pi.registerTool({
    name: "switch_model",
    label: "切换模型",
    description: [
      "切换当前会话的模型（保留上下文）。",
      "传入 provider/id 或模型 id，解析规则与 /model 一致（含 --models / enabledModels 的作用域）；解析失败会返回可用列表。",
      "何时切换、切到哪个由用户的系统提示或 settings（modelSwitch.allow / confirm）决定；本工具只负责执行、通知并记录切换。",
    ].join(""),
    parameters: Type.Object({
      model: Type.String({ description: '目标模型："provider/id"（如 anthropic/claude-sonnet-4-5）或裸模型 id（如 claude-sonnet-4-5）' }),
      reason: Type.String({ description: "一句话说明为什么现在切换（会展示给用户）" }),
    }),
    async execute(_id, p, _signal, _onUpdate, ctx) {
      const text = (s: string) => ({ content: [{ type: "text" as const, text: s }], details: {} });
      const settings = settingsOf();
      const list = available(ctx);
      const inList = (m: ModelRef) => list.some((x) => x.provider === m.provider && x.id === m.id);
      const find = (p: string, id: string) => { const m = ctx.modelRegistry.find(p, id) as Model | undefined; return m && inList(m) ? m : undefined; };
      const r = resolveTarget(p.model, list, find);
      if (!r.ok) {
        // A real model the session's scope excludes deserves its own explanation, not "找不到".
        const t = parseTarget(p.model);
        const hidden = t?.provider ? (ctx.modelRegistry.find(t.provider, t.id) as Model | undefined) : undefined;
        if (hidden) return text(`❌ ${ref(hidden)} 不在本会话的模型范围内（--models / enabledModels）。可用：${list.map(ref).join(" · ")}`);
        return text(`❌ ${r.error}`);
      }
      // r.model may be a bare ref (bare-id path): resolve the full Model before setModel.
      const target = (ctx.modelRegistry.find(r.model.provider, r.model.id) as Model | undefined);
      if (!target) return text(`❌ 找不到模型 ${ref(r.model)}。`);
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
