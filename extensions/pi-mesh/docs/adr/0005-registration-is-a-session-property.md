# 0005 · 节点身份是会话的属性

日期：2026-12-28 · 状态：已采纳

## 背景

0.1.0 有三种上线方式：`--mesh-name`（进程级）、项目 `.pi/settings.json` 的 `mesh.enabled/name`（**目录级**）、`/mesh start`（运行时，不持久）。接入 pi-web 后两者都出问题：

- 一个目录下同时打开十几条会话（pi-web 按需开会话进程），目录级设置让它们全部以同一个名字上线、互相抢名；
- `/mesh start` 不持久，pi-web 重启后节点全部离线，要人一条条重新敲。

## 决定

1. 新增 `registrations.json`（按会话文件记「这条会话 = 节点 X」）。`/mesh start` 写入、`/mesh stop` 删除；扩展在 `session_start` 读它，命中即自行上线。与 pi-feishu-handoff 的会话级绑定同构。
2. 一个名字只属于一条会话——与「运行中的节点名不可被遮蔽」同一条规则。
3. 删除 settings 里的 `enabled/name`。settings 只留调参（debug / peerTools / limits）。`--mesh-name` 保留为单次显式指定，优先级高于注册表。
4. pi-web 下在线节点通过 session-liveness 注册表报活（`Symbol.for` 键），避免被空闲回收。

## 后果

- 终端与 pi-web 行为一致：`/mesh start alpha` 一次，之后无需再管。
- 升级：旧的项目级 `mesh.enabled/name` 静默失效——每条需要的会话执行一次 `/mesh start`。
- 跨机器仍不支持（发现层是共享目录）；见 README「Limitations」。
