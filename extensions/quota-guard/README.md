# quota-guard

> 在 Coding Plan 配额见底之前，自动把当前会话切到备胎模型。不丢上下文，任务不断。

**默认策略（Bob，2026-12-24）**：会话在 GLM（`zai-coding-cn`）上时，每轮开始前查 GLM **周限额**；剩余 ≤ **20%** 就 `setModel(minimax-cn/MiniMax-M4)`，并在飞书/终端提示一句。

## 🧭 How it works

- 钩在 `before_agent_start`：只在当前模型属于被监视的 provider 时检查；已经在备胎上时什么都不做
- 查询走智谱监控接口 `open.bigmodel.cn/api/monitor/usage/quota/limit`，key 读 pi 的 `auth.json`（`zai-coding-cn`），不打印
- 结果缓存 60 秒；查询硬超时 5 秒；**任何失败只记日志，绝不阻塞或打断本轮**
- 切换 = `pi.setModel()`，与手敲 `/model` 等价，会话上下文完整保留；同时写一条 `quota-guard` 自定义消息进对话记录

## ⚙️ Settings

`~/.pi/agent/settings.json`：

```json
{ "quotaGuard": { "enabled": true, "cacheTtlSec": 60, "rules": [ { "provider": "zai-coding-cn", "limit": "weekly", "threshold": 20, "switchTo": { "provider": "minimax-cn", "model": "MiniMax-M4" } } ] } }
```

- `rules` 里只写要改的字段即可，其余沿用默认；`limit` 可选 `weekly` · `window5h` · `monthly`
- 想加"5 小时窗口剩 10% 也切"就再加一条 `{ "limit": "window5h", "threshold": 10 }`

## 🚧 Limitations

- **不自动切回**：GLM 窗口重置后仍是 MiniMax，要切回手敲 `/model zai-coding-cn/glm-5.4`（后续可加切回规则）
- **只防不治**：配额真的归零后报错的那一轮不会自动重发；本扩展的目标是让那一刻不发生
- 只支持智谱的配额接口；MiniMax 余量查询见 `coding-plan-usage` skill

## 🧪 Testing

`npm test` 覆盖：策略解析、配额解析、key 读取、接口失败/超时、阈值切换、缓存、备胎缺失/无凭证提示。
