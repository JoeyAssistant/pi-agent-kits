# heartbeat

> 7×24 的 agent 需要心跳：到点自己醒来干活，不等用户开口。

给 pi 注册：

- 定时任务：settings `heartbeat.jobs[]`，每条 `{ name, at: "HH:MM", days?: [0-6], prompt, model? }`（本地时间；`days` 0=周日）。到点用 `pi.sendMessage(..., { triggerTurn: true })` 注入一条 `heartbeat` 自定义消息，agent 带完整工具集运行（能发飞书、能问 peer）
- `model`：该任务运行的模型（`provider/id`），跑完自动切回会话原模型——晨报这类轻活可以固定跑 Flash
- 忙时不开工：agent 正在跑就按 `retryMinutes`（默认 5）重试，最多 12 次后放弃
- `/heartbeat` 命令：看下次触发时间；`/heartbeat run <name>` 立即触发
- `heartbeat_next` 工具：给 agent 自己查下次触发

## ⚙️ Settings

```json
{
  "heartbeat": {
    "enabled": true,
    "retryMinutes": 5,
    "jobs": [
      { "name": "brief", "at": "07:30", "days": [1,2,3,4,5], "model": "zai-coding-cn/glm-5.3-flash",
        "prompt": "生成今日晨报并用 feishu_send 发给 Bob（≤15 行）：…" }
    ]
  }
}
```

## 💤 睡眠与补跑

机器睡着时定时器会被冻结。唤醒后（`session_start`）扩展会检查**今天已过点但还没跑**的任务，**立刻补跑一次**（记录在 `~/.pi/agent/heartbeat/state.json`，同一天不重复）。

## 🚧 Limitations

- 定时器随进程存活：daemon 重启后从 `session_start` 重新计算下一次；机器睡眠时任务会推迟到醒来后（DarkWake 下最多晚几十秒）
- 没有「错过补偿」：daemon 在 07:30 没在跑，当天这一次就跳过
- 任务在当前会话里运行——长会话每轮重读上下文，定期 `/new`
