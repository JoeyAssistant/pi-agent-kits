---
name: coding-plan-usage
description: 查询智谱 GLM Coding Plan 与 MiniMax Coding Plan（coding plan / 订阅 / 配额 / 余量 / 用量）的剩余额度。用户问"余量还剩多少""用量""quota""coding plan 还能用吗""该不该换模型"时触发。运行脚本即可，不要凭记忆回答。
---

# coding-plan-usage

一条命令查两家订阅的剩余额度：智谱 GLM（5 小时窗口、周限额、MCP 工具次数）与 MiniMax（当前窗口、本周）。

## 用法

```bash
python3 ~/.pi/agent/skills/coding-plan-usage/scripts/usage.py
```

- 加 `--provider glm` 或 `--provider minimax` 只查一家；加 `--json` 取原始结构。
- key 自动从 pi 的 `auth.json` 读取（`zai-coding-cn`、`minimax-cn`），也可用环境变量 `ZHIPU_API_KEY`、`MINIMAX_API_KEY` 覆盖。脚本不打印 key。
- 任一家失败不影响另一家，错误直接显示在表里；退出码 1 表示至少一家失败。

## 汇报方式

1. 把脚本输出原样给用户（表格已是中文、带进度条和重置时间），不要改写数字。
2. 只在脚本标注 🔴（≤10%）或 🟡（≤25%）时追加一句建议，例如 GLM 偏紧时可提示用 `/model minimax-cn/<模型>` 切换；其余情况不加评论。

## 数据来源

- 智谱：`GET https://open.bigmodel.cn/api/monitor/usage/quota/limit`（社区工具 `opencode-glm-quota`、`zai-usage` 使用的同一监控接口，非官方公开文档）
- MiniMax：`GET https://api.minimaxi.com/v1/token_plan/remains`（与官方 `mmx quota show` 同源）
