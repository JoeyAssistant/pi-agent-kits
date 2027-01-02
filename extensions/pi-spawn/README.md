# pi-spawn

复制当前会话为一个**分身**，并让它以 pi-mesh 节点上线。分身继承本会话到此为止的全部上下文，是一个普通会话：在 pi-web 侧栏可见、可对话、可并行。

> 分身上线后，用它干活的是 pi-mesh：`peer_ask` 派活、`peer_tell` 下指令。本扩展只负责「创建 + 上线」。

## 用法

```
spawn(name)
```

- `name`：节点名，也是分身的会话名。小写字母、数字、`-`，以字母开头，最长 64
- 起多个分身各做一件事：调用多次，`name` 各不相同

返回分身的会话 id、文件、是否上线，以及下一步。

## 流程

1. **复制**：把当前会话的活动分支复制成新会话文件（与 pi-web 侧栏 Fork 同一个调用），并以 `name` 命名
2. **上线**：调 pi-web 的 `POST /api/mesh/nodes`——pi-web 启动这个会话并在其中执行 `/mesh start <name>`，pi-mesh 完成登记与监听
3. **降级**：pi-web 不可达时只登记节点名；在侧栏打开分身即自动上线

```
父会话                    pi-web                     分身会话
    │ spawn(name)           │                            │
    │──复制活动分支─────────▶│                            │
    │──POST /api/mesh/nodes─▶│──启动会话 + /mesh start───▶│
    │◀── online ─────────────│                            │
    │──peer_ask(name, 任务)──────────────────────────────▶│
    │◀── 回复 ────────────────────────────────────────────│
```

## 与 pi-web 的关系

只依赖一个公开 HTTP 接口。端口与密码取自 pi-web 进程的环境变量（`PI_WEB_PORT`、`PI_WEB_PASSWORD` 或 `PI_WEB_PASSWORD_FILE`），无需配置；不在 pi-web 里运行时自动降级。

## 已知边界

- 收尾：让分身下线走 pi-web 的 `DELETE /api/mesh/nodes`（设置 › 组网里也有按钮），它执行 `/mesh stop` 并清除登记；会话文件另行删除。扩展暂未提供停止工具
- 分身继承父会话的全部上下文，token 成本随之增长；父会话很长时先 `/compact` 再 spawn
- 多个分身在同一工作目录并行改代码会互相冲突，试点阶段不处理
- 分身的结果不会自动回到父会话；要结果就 `peer_ask`

## 开发

```
npx vitest run extensions/pi-spawn
npx tsc --noEmit -p .
```
