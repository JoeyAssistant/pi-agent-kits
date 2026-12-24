# model-switch

> 让 agent 自己切会话模型——通用机制，不带任何模型策略；策略写在用户的 profile / AGENTS.md，护栏写在 settings。

给 pi 注册一个工具 `switch_model(model, reason)`：

- `model` 写 `provider/id`（如 `anthropic/claude-sonnet-4-5`）或模型 id（如 `claude-sonnet-4-5`），解析规则与 `/model` 一致，解析失败会返回可用列表
- 可用范围 = 会话的模型作用域（`--models` / `enabledModels`，即 `/model` 默认列出的那组）；作用域外的模型会被拒绝并说明，作用域为空时才是整个目录
- 切换 = `pi.setModel()`，保留会话上下文；切换时通知用户并在对话记录里写一条 `model-switch` 条目（含原因）
- 何时切换、切到哪个模型，由用户的系统提示（profile / AGENTS.md）或 settings 决定——工具本身不内置任何模型选用策略

## ⚙️ Settings

```json
{ "modelSwitch": { "allow": ["zai-coding-cn/glm-5.4", "minimax-cn/MiniMax-M4", "zai-coding-cn/glm-5.3-flash"], "confirm": [] } }
```

- `allow`：允许切换的目标；不写 = 会话作用域内所有可用模型
- `confirm`：切换前需要用户确认的模型（工具会拒绝并提示先说明理由）

## 🚧 Limitations

- 切换只影响当前会话，不改默认模型；想改默认用 `/model` 或 settings
- "任务难度"由 agent 判断；配额维度的自动切换见 `quota-guard`
- 工具描述刻意保持 provider 中立：面向公开发布，个人模型策略不进通用工具
