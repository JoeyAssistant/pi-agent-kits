---
name: file-browser
description: Browse a directory or code repo in a LAN browser with files rendered inline (code, Markdown, images). Use whenever the user wants to view files in a browser - "浏览器里看目录/代码", "起个文件服务器", "共享目录到局域网", "open in browser" - or to start/stop the LAN file server. Trigger even when the user doesn't name this skill.
---

# File Browser（文件浏览器 · 局域网网页浏览）

把任意目录变成局域网内可用浏览器导航浏览的站点：目录可点、文本/代码页内渲染、Markdown 简单渲染（可切原文）、图片内联、二进制给下载。纯 Python 标准库，零依赖，任何有 python3 的设备克隆即用。

**本文件只写机制与规则，不记录运行状态**——起没起、共享的哪个目录，用脚本现查。

## 我想做什么 → 用哪条命令

在本仓目录下跑：

| 我想… | 命令 |
|------|------|
| 浏览某目录（默认端口 8000） | `scripts/start.sh <目录> [端口]` |
| 停止服务 | `scripts/stop.sh` |
| 确认起没起 | `kill -0 $(cat ~/.local/state/file-browser/http-share.pid) 2>/dev/null && echo 在跑` |

启动后输出局域网访问地址（形如 `http://192.168.x.x:8000`），在其他设备浏览器打开即可。已运行时不重复起（幂等），先 `stop.sh` 再改目录重启。

## 文档评审模式（打开 .md 自动进入）

打开任何 `.md` 得到「渲染后正文 + 右侧评论栏」，给 Bob review 文档用：

- **加评论**：拖选正文一段文字 → 松开后点浮动「评论」；或点段落右侧的 `+` 评论整段。类型三选一：疑问 / 改法 / 删除
- **侧栏**：列出全部评论（待处理 / 已处理 / 全部），点卡片正文滚动定位并高亮；待处理的可删除
- **锚定**：quote + 前后 40 字（与 Hypothesis / jot 同构），正文改了会自动重定位，定位不到标「正文已变·未定位」
- **存储**：`~/.local/state/file-browser/reviews/<文件路径>.jsonl`，不进被浏览的仓。agent 直接读 jsonl，或走 HTTP：
  - `GET /api/reviews?file=/PROFILE.md`
  - `POST /api/reviews {"action":"add"|"delete"|"update","file":…,"id":…,"status":"open|applied|answered|wontfix"}`
- 评审闭环：用户 review 完在飞书说一句；agent 逐条处理，改完 `update` 为 `applied`，页面刷新即见
- 代码：`scripts/review.py`（存储+页面壳）、`scripts/static/review.{js,css}`、`scripts/static/marked.min.js`（vendored, MIT）
- 端到端测试：`/tmp/rvtest/e2e.mjs`（jsdom 驱动真实页面 + 真实后端）

## 行为约定

- pid 与日志固定在 `~/.local/state/file-browser/`，跨会话可查
- 隐藏文件（点开头）展示，仅滤除 `.DS_Store`；路径锁定在共享根内，防目录穿越
- 超 2MB 的文本只内联前 2MB 并标注；`.html` 等按浏览器原生处理
- 服务器源码：`scripts/browse-server.py`（单文件，~150 行，改渲染样式直接编辑后重启）

## 规则

1. **仅限家庭 LAN 使用**：服务无认证、明文 HTTP，禁止把端口映射到公网或暴露到路由器外。
2. **注意共享范围**：含凭据的仓（如 mail-sender）在共享目录树下会被 LAN 内任何人读到；共享 `~/Workspace/repos` 整棵树时提醒用户这一点。
3. 端口被占时换端口而不是强杀占用者；默认 8000。
4. Mini 重启后服务不会自动恢复（nohup 前台脱管，非 launchd），需要时重新 start；要常驻再说。

## 使用前提

任何有 `python3`（≥3.7）的设备。本 skill 由 agent-factory 实践孵化：起因是想在 macbook 上用浏览器看 mini（跑 pi 的机器）的代码仓。
