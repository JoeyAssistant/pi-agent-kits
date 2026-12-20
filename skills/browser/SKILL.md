---
name: browser
description: 替用户操作有图形界面的浏览器——凡是要在浏览器里完成的事，都可以替用户做，例如讨论页面效果、点击验证、打开搜索到的页面给用户看。需要打开网页、截图、填表、或让用户看到浏览器上的操作时使用；通过 playwright-cli，命令用法见 playwright-cli skill。
---

# Browser

## 何时用

替用户操作**用户看得见**的浏览器——凡是要在浏览器里完成的事，都可以替用户做。例如讨论页面效果、点击验证、打开搜索到的页面给用户看。

不做 UI 自动化测试——那是写测试代码的事，不需要用户看见。

## 启动

每次会话首次用浏览器时按序执行：

**工具**：`playwright-cli --version`——不存在则 `npm install -g @playwright/cli@latest`，装不了请用户装；低于 0.1.25 时 `show --annotate` 返回不全，同样升级。playwright-cli skill 不存在则 `playwright-cli install --skills=agents --global`。

**图形界面**：

- macOS：`stat -f%Su /dev/console` 返回登录用户名（不是 `_mbsetupuser` 或 `root`）→ 有
- Linux：`$DISPLAY` 或 `$WAYLAND_DISPLAY` 非空 → 有
- 都不满足 → 无

**通道**：

- macOS `launchctl managername` 返回 `Aqua`，或 Linux 本地终端 → **本机**
- macOS 返回 `Background`（SSH 进来的）但机器有图形界面 → **问用户**：操作这台机器的浏览器，还是你本地电脑的浏览器？
- 无图形界面 → **远程**，不问

**本机**：`open --browser=chrome --headed --persistent`。要用用户日常 Chrome（已有登录态）时 `attach --cdp=chrome`——要求 Chrome ≥144 且用户已在 `chrome://inspect/#remote-debugging` 勾选；连接时 Chrome 弹权限框，提示用户点允许。

**远程**：读 `references/remote-setup.md`，按用户系统取命令原样给用户；用户确认后 `attach --cdp=http://127.0.0.1:9222`。

## 操作

命令用法查 playwright-cli skill，本 skill 不重复。会话命名 `-s=<任务名>`，同一任务所有命令带同一个名字。多步操作能一次做完的，用 `run-code` 合并，不要每步都交给 LLM 重新判断。

## 标注

打开页面给用户看时固定加一句：「要指着页面说事就说『标注』。」不自动开。

用户说「标注」→ `show --annotate --port=8787`（被占就换）→ 告诉用户 `http://localhost:<端口>` → 等它返回（阻塞到用户点 Submit，不轮询）。返回含：标注截图、框选坐标、备注文字、框内元素快照（带 `ref`）。按坐标和 `ref` 定位元素，按备注理解意图。

远程模式用户侧已转发同一端口，地址不变；端口换了，转发也要同步换。

## 收尾

- 只关自己开的标签页，不碰用户已有的
- `attach` 的会话用 `detach`（浏览器留给用户），`open` 的会话用 `close`
- 任何一步失败就停下问用户：不换端口重试、不杀端口占用者、不用 `close-all` / `kill-all`
