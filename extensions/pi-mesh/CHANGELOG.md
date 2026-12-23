# Changelog

All notable changes to this project are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

[0.1.0]: https://github.com/JoeyAssistant/pi-agent-kits/releases/tag/pi-mesh-v0.1.0
