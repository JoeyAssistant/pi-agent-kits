# quota-guard

> 在 Coding Plan 配额见底之前，自动把当前会话切到备胎模型。不丢上下文，任务不断。

**默认策略（Bob，2026-12-24）**：会话在 GLM（`zai-coding-cn`）上时，每轮开始前查 GLM **周限额**；剩余 ≤ **20%** 就 `setModel(minimax-cn/MiniMax-M4)`，并在飞书/终端提示一句。
**切之前先看备胎**：备胎自己在任何一个窗口里剩 ≤ **5%**（`fallbackMinRemaining`），或者它的余量查不到，就**不切**，提示"两边都紧"——两边都见底时切过去只会让每个新会话都 429。

## 🧭 How it works

- 钩在 `before_agent_start`：只在当前模型属于被监视的 provider 时检查；已经在备胎上（且备胎没有自己的规则）时什么都不做
- 每个 provider 各自的取数器（`quota.ts` 的 `fetchers`）：智谱 `open.bigmodel.cn/api/monitor/usage/quota/limit`、MiniMax `api.minimaxi.com/v1/token_plan/remains`；规则和备胎各读**自己的**数字。规则里出现没有取数器的 provider 会被忽略并提示一次
- key 读环境变量，再读 pi 的 `auth.json`（`zai-coding-cn` / `minimax-cn`），不打印
- 结果缓存 60 秒——**拉取失败也缓存同样的时长**，断网时不会每轮起跑先卡 5 秒；查询硬超时 5 秒；**任何失败只记日志，绝不阻塞或打断本轮**
- 切换 = `pi.setModel()`，与手敲 `/model` 等价，会话上下文完整保留；同时写一条 `quota-guard` 自定义消息进对话记录（没切的那次也记，`details.reason` = `fallback_low` | `fallback_unknown`）

## ⚙️ Settings

`~/.pi/agent/settings.json`：

```json
{ "quotaGuard": { "enabled": true, "cacheTtlSec": 60, "fallbackMinRemaining": 5, "rules": [ { "provider": "zai-coding-cn", "limit": "weekly", "threshold": 20, "switchTo": { "provider": "minimax-cn", "model": "MiniMax-M4" } } ] } }
```

- `rules` 里只写要改的字段即可，其余沿用默认；`limit` 可选 `weekly` · `window5h` · `monthly`
- 想加"5 小时窗口剩 10% 也切"就再加一条 `{ "limit": "window5h", "threshold": 10 }`
- 备胎若也有自己的规则，切过去的门槛取 `max(fallbackMinRemaining, 备胎规则的 threshold)`：落在备胎的切换线上只会下一轮又弹回来

## 🚧 Limitations

- **默认不自动切回**：GLM 窗口重置后仍是 MiniMax，要切回手敲 `/model zai-coding-cn/glm-5.4`；或给 MiniMax 加一条自己的规则（见上）
- **只防不治**：配额真的归零后报错的那一轮不会自动重发；本扩展的目标是让那一刻不发生

## 🧪 Testing

`npm test` 覆盖：策略解析、两家配额解析、key 读取、接口失败/超时、阈值切换、缓存（含失败负缓存）、备胎低/查不到/充足、备胎缺失/无凭证提示。测试注入假的取数器，不出网、不读真实 key。
