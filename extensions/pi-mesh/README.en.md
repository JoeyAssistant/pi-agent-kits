# pi-mesh (English)

> Peer-to-peer messaging between [pi](https://pi.dev) processes on one machine. Identity · discovery · inbox · outbox. No central node.

Install it and a pi process can `peer_ask` another pi process and get the reply, `peer_tell` a note, `peer_list` who is online. Nobody depends on anybody: launchd starts each process, crashed nodes drop offline automatically, restarted ones come back by themselves.

## 🧭 How it works

| Part | Mechanism |
|---|---|
| **Identity** | `--mesh-name <name>` / project settings / `/mesh start`; **client mode by default** (can send, cannot be asked) |
| **Discovery** | File registry `~/.pi/agent/mesh/nodes/<name>.json` (0600, atomic writes); sockets are probed at read time; dead pids are GC'd |
| **Inbox** | Unix socket `nodes/<name>.sock` (0600), JSON Lines, first line must be `auth` |
| **Outbox** | Tools `peer_ask` / `peer_tell` / `peer_cancel` / `peer_list` |
| **Injection** | A peer's question enters the node as a custom message `[mesh from:hub] …` with a "colleague request, not the user" system prompt |
| **Reply** | Last assistant text is captured at `agent_settled` and routed back to the requester only |
| **Queueing** | One peer run at a time per node; busy → bounded FIFO with a `queued · position N` receipt |
| **Safety** | Peer-originated runs keep read-only tools by default (`read/grep/find/ls`), restored afterwards; hop ≤ 2; per-node rate and in-flight caps |

## 💬 Commands

`/mesh` (status) · `/mesh start [name]` · `/mesh stop` · `/mesh ask <peer> <text>` · `/mesh tell <peer> <text>` · `/mesh doctor`

Go online as a node: `--mesh-name <name>` (daemons) · `.pi/settings.json` `{"mesh":{"enabled":true,"name":"…"}}` (trusted projects) · `/mesh start <name>` (runtime).

## 🛠️ Tools

- `peer_list()` — name · online · idle/busy · queue · pid · version
- `peer_ask(peer, text, waitSec=120)` — the peer's reply; busy → queued; on timeout returns `request_id`, the late reply is injected as `[mesh late-reply]` next turn
- `peer_tell(peer, text)` — receipt only
- `peer_cancel(peer, request_id)`

While waiting, progress is reported every 5 s; Esc cancels and sends `cancel` to the peer. Deadlock guard: a node answering a peer may not ask that same peer back.

## ⚙️ Settings

`mesh: { enabled?, name?, debug?, peerTools?: "readonly"|"all"|"none"|string[], limits?: {...} }` in user or project settings. `PI_MESH_HOME` overrides the root directory (tests). Environment variables are deliberately not a switch (subagents inherit them).

## 🔒 Security and privacy

Directories 0700, files 0600, sockets same-user only, per-node random token on every connection. The optional `name` field on the `auth` line pins the connection to one identity — every later `from` must match it, and rate-limit / in-flight buckets are keyed by connection identity, so rotating `from` buys nothing. Peer text is untrusted: a system prompt forbids impersonating the user and restricts tools; no permission is granted on behalf of the user; hop limit, rate limit, in-flight caps. Framing/size/timeout limits and idempotency are tested against half packets, 2 MB lines, garbage, missing tokens and duplicate ids. See [SECURITY.md](./SECURITY.md).

## 🚧 Limitations

Same machine only · one ask at a time per node · text only (no images) · macOS socket path limit 104 bytes (checked at startup).

## 🧪 Testing

`npm run check` · `npm test` (63 cases) · `npm run test:e2e` (two real pi processes + a real model; needs local pi credentials).

## 📄 License

MIT
