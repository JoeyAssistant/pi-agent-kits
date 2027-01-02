# Changelog

All notable changes to this project are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed (breaking)
- **Liveness is the socket, and a record names its session.** Node records and `status` carry `sessionFile` instead of `pid`: under pi-web every node shares one process, so a pid never said which node was alive. A record is dropped when nothing answers on its socket (refused or gone — a probe timeout is not proof and never drops one), and a name is taken exactly when something answers on it. A `mesh start` that finds the name held says which session holds it.
- **No token auth.** The `auth` handshake line carries no token and the node keeps no token file (one left by an older node is removed at its next start): a same-user process can already read everything the node can, so the token guarded nothing the 0600 socket had not. The handshake stays — it binds a connection to one name (`from_mismatch`) — and refuses anything but `auth` as the first line (`handshake` replaces the `unauthorized` error code).
- **No protocol version check.** All nodes on a machine load the same single copy of the extension, so a steady state of mixed versions does not exist; the check only ever fired during an upgrade, and restarting the nodes is the fix. `protocolVersion` is gone from `hello`, `status` and node records; `version_unsupported` is gone.
- **A node is a session's property.** `/mesh start <name>` records the session in `~/.pi/agent/mesh/registrations.json` (keyed by session file, 0600) and it comes up as that node by itself whenever opened again — a terminal resume, a pi-web restart. `/mesh stop` forgets it. One name belongs to one session: a second session registering a taken name is refused and told which session holds it.
- **`mesh.enabled` / `mesh.name` in settings no longer apply.** They were a directory's switch: every session opened there would come up as the same node. `--mesh-name` stays, for one explicit process.

### Added
- Under pi-web an online node reports itself alive through the host's session-liveness registry (keyed by `Symbol.for`), so it is not recycled as idle while a peer may ask it.
- Registrations of sessions whose file is gone are dropped at the next start.

### Fixed
- A tell queued behind a busy node is no longer dropped: the requester closes its socket once it has the "queued" receipt, and the inbox used to discard queued entries of a closed connection, so the tell never ran. Tells now outlive their connection; only asks (whose reply needs it) are dropped with it.
- A late reply (the answer to a timed-out `peer_ask`) is now handled automatically: an idle node starts a run for it, a busy node handles it when the current run ends. Previously it waited for the next user message.

## [0.1.0] - 2026-12-24

### Added
- Peer-to-peer messaging between pi processes on one machine: `peer_ask` (wait for reply), `peer_tell` (fire and forget with receipt), `peer_cancel`, `peer_list`.
- File registry with liveness probing and dead-pid GC; per-node Unix socket inbox with token auth.
- Client mode by default; a process becomes a node only via `--mesh-name`, project/user settings, or `/mesh start`.
- Bounded FIFO shared by asks and tells with position receipts; one peer run at a time per node.
- Reply routing by origin: only runs started by the inbox are answered; replies never leak to Feishu or the terminal.
- Peer-originated runs get a dedicated system prompt and a read-only tool whitelist (`mesh.peerTools`, default `readonly`), restored after the run.
- Guards: hop limit 2, per-sender rate limit, per-peer in-flight cap, idempotency on `message_id`, connection/line/text caps, first-line and idle timeouts.
- `peer_ask` progress updates every 5 s, Esc cancels via `cancel`, late replies are injected as `[mesh late-reply]` on the next turn.
- `/mesh` command: status, start, stop, ask, tell, doctor (with argument completion).
- 63 automated tests (protocol, registry, inbox state machine, client↔inbox, two fake pi nodes end-to-end) plus a real-process E2E harness (`npm run test:e2e`).

### Safety
- Directories 0700, files 0600, sockets same-user only; tokens never logged.
- Malformed input never throws into the host; every outbound promise is caught.

## [Unreleased] - 2026-12-25

### Fixed (P0)
- `/new` and `/resume` in rpc/daemon mode no longer hang behind the peer queue: the queue is bypassed (guard on `stop()`), so the host can always answer a session-switch command.
- `from` and `requestId` are validated on the wire (`NAME_RE` / `ID_RE` + escaping); malformed frames are rejected instead of being logged and executed.
- UTF-8 no longer breaks across TCP packets: the socket is set to `setEncoding("utf8")`, so Chinese text is reassembled correctly.

### Fixed (P1)
- `#4` Top-level `try/catch` around every socket `data` handler (`inbox.ts`, `client.ts`); a throwing handler now logs `data_handler_failed` / `late_reply_failed`, fails the in-flight requests and destroys the socket instead of crashing the process.
- `#5` The `seen` / `rate` tables are swept (TTL) and capped (`maxSeen` 4096, `maxRateKeys` 1024, overridable via `mesh.limits`) — a long-lived node no longer grows them without bound. Rate-limit and in-flight buckets are keyed by connection identity (`ident`), not by the self-reported `from` string. The optional `name` field on the `auth` line pins every later `from` to that connection; a mismatch is `unauthorized` (`from_mismatch`). `verifyPeer` rejects the node's own name and names of dead records.
- `#6` Reply attribution only accepts the assistant text produced by the current run (`lastAssistantText(ctx, runFromId)`); a missing marker returns `run_marker_missing` instead of a stale answer.
- `#7` The peer system prompt is patched as one section (`pi-mesh-peer`) instead of replacing the whole `systemPrompt`, keeping the prompt cache warm.
- `#8` `peer_tell` also increments the hop counter, so the hop limit covers tells.
- Authentication carries the node name (`name`), binding a connection to one identity.

### Changed
- 78 automated tests (was 63) covering all of the above.

[0.1.0]: https://github.com/JoeyAssistant/pi-agent-kits/releases/tag/pi-mesh-v0.1.0

## 2026-12-28

- **去掉晚到回复的 10 分钟上限。** `peer_ask` 超时后连接留在后台池，此前 10 分钟一到就关，长任务的回复会静默丢失。现在不设时间上限，只在对方下线或池满（上限由 8 提到 32）被挤时丢失，并向提问方会话发 `[mesh parked-lost]` 明确通知原因，由提问方决定是否重发。
