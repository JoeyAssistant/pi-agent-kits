# pi-schedule

让一条会话**按 cron 给自己发一条配好的消息**。用来定时推进一件事：比如每小时问一次「需求闭环了吗，没闭环就推进」。

一条会话一份定时，按会话文件记在 `~/.pi/agent/schedule/schedules.json`；pi-web 的设置页「定时消息」编辑同一个文件。扩展管行为，宿主只读写文件。

## 用法

```
/schedule 0 * * * * 检查需求闭环，没闭环就推进
/schedule off
/schedule
```

- `/schedule <cron> <消息>`：开启或修改。cron 是标准 5 段（分 时 日 月 周），按本机时区；消息是 cron 之后的所有文字
- `/schedule off`：关闭，保留已填的 cron 和消息
- `/schedule`：看当前状态和下次触发时间
- `/schedule reload`：pi-web 保存设置后调用，重读文件并重新定时

## 行为

- 到点给本会话投一条消息并起一轮；**上一条还没处理完就跳过本次**，不排队、不堆积
- 开着时向 pi-web 登记「我在干活」，会话不会因为空闲被关掉（同一套 liveness 机制，pi-mesh 也在用）
- 会话一打开就按文件里的设置开始计时；pi-web 重启后会重新拉起开着定时的会话
- cron 由扩展自己解析和推算（5 段写法），不依赖第三方库

## 文件

`~/.pi/agent/schedule/schedules.json`（`PI_SCHEDULE_HOME` 可改目录）：

```json
{
  "/path/to/session.jsonl": { "enabled": true, "cron": "0 * * * *", "message": "检查闭环", "at": "2027-01-03T10:00:00.000Z" }
}
```

## 已知边界

- 只支持 5 段 cron：不支持 `@hourly` 这类别名、不支持秒级、不支持 L、W、`#`
- 定时只跟着会话跑：会话被关掉后定时也停，直到会话重新打开（或 pi-web 重启把它拉起）
- 时区就是本机时区，没有单独设置

## 开发

```
npx vitest run extensions/pi-schedule
npx tsc --noEmit -p .
```
