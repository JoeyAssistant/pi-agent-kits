# 远程模式：在你的电脑上执行

Agent 所在机器没有图形界面。浏览器开在你的电脑上，Agent 通过 SSH 隧道连过来操作。两步，做完告诉 Agent「好了」。

## macOS

1. 启动 Chrome（带调试端口，独立 profile）：

```bash
open -na "Google Chrome" --args --remote-debugging-port=9222 --user-data-dir="$HOME/.chrome-remote"
```

2. 建隧道（`-R` 是浏览器通道，`-L` 是标注面板）：

```bash
ssh -N -o ExitOnForwardFailure=yes -R 9222:127.0.0.1:9222 -L 8787:127.0.0.1:8787 <user>@<agent-host>
```

## Windows（PowerShell）

1. 启动 Chrome：

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" `
  --remote-debugging-port=9222 `
  --user-data-dir="$env:LOCALAPPDATA\chrome-remote"
```

2. 建隧道：

```powershell
ssh -N -o ExitOnForwardFailure=yes -R 9222:127.0.0.1:9222 -L 8787:127.0.0.1:8787 <user>@<agent-host>
```

## 注意

- `--user-data-dir` 必须是非默认目录——Chrome 136+ 在默认目录下会静默忽略调试端口
- PowerShell 里 `--` 开头的参数要放在 `&` 调用符后面，否则被当运算符
- 两个命令都要保持运行，关掉就断
- `ExitOnForwardFailure`：端口被占时直接报错，不会静默失败
