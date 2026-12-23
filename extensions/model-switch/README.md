# model-switch

> 让 agent 按任务难度自己切模型：简单任务用 Flash，复杂任务用高级模型——把每一个 token 用在点上。

给 pi 注册一个工具 `switch_model(model, reason)`：

- `model` 写 `provider/id`（如 `minimax-cn/MiniMax-M3.1-Flash`）或模型 id（如 `glm-5.3-flash`），解析规则与 `/model` 一致
- 切换 = `pi.setModel()`，保留会话上下文；切换时通知用户并在对话记录里写一条 `model-switch` 条目（含原因）
- 工具描述里写明了切换准则：简单、短、机械的任务切 Flash；复杂推理、长任务切高级模型；同一任务中途不反复切换

## ⚙️ Settings

```json
{ "modelSwitch": { "allow": ["zai-coding-cn/glm-5.4", "minimax-cn/MiniMax-M4", "zai-coding-cn/glm-5.3-flash"], "confirm": [] } }
```

- `allow`：允许切换的目标；不写 = 会话里所有可用模型
- `confirm`：切换前需要用户确认的模型（工具会拒绝并提示先说明理由）

## 🚧 Limitations

- 切换只影响当前会话，不改默认模型；想改默认用 `/model` 或 settings
- "任务难度"由 agent 判断；配额维度的自动切换见 `quota-guard`
