# pi-mesh (English)

> Peer-to-peer messaging between [pi](https://pi.dev) processes on one machine. Identity · discovery · inbox · outbox. No central node.

Install it and a pi process can `peer_ask` another pi process and get the reply, `peer_tell` a note, `peer_list` who is online. Nobody depends on anybody: launchd starts each process, crashed nodes drop offline automatically, restarted ones come back by themselves.

## 🧭 How it works

| Part | Mechanism |
|---|---|
| **Identity** | Per session: `/mesh start <name>` records **this session** in `registrations.json`, and whenever it is opened again (a terminal resume, a pi-web restart) it comes up as that node; `--mesh-name <name>` for one explicit run. **Client mode by default** (can send, cannot be asked) |
| **Discovery** | File registry `~/.pi/agent/mesh/nodes/<name>.json` (0600, atomic writes); sockets are probed at read time; dead pids are GC'd |
| **Inbox** | Unix socket `nodes/<name>.sock` (0600), JSON Lines, first line must be `auth` |
| **Outbox** | Tools `peer_ask` / `peer_tell` / `peer_cancel` / `peer_list` |
| **Injection** | A peer's question enters the node as a custom message `[mesh from:hub] …` with a "colleague request, not the user" system prompt |
| **Reply** | Last assistant text is captured at `agent_settled` and routed back to the requester only |
| **Queueing** | One peer run at a time per node; busy → bounded FIFO with a `queued · position N` receipt |
| **Safety** | Peer-originated runs keep read-only tools by default (`read/grep/find/ls`), restored afterwards; hop ≤ 2; per-node rate and in-flight caps |

## 📦 Install

One extension of [pi-agent-kits](../../README.md), usable on its own:

```bash
pi install ~/repos/pi-agent-kits/extensions/pi-mesh   # just this one, from a clone
```

or add that directory to `packages` in `~/.pi/agent/settings.json`. Same on macOS and Linux (plain TypeScript; directories 0700, files 0600; keep the socket path short). Then every pi session — terminal or pi-web — has the four `peer_*` tools and `/mesh`.

## 💬 Commands

`/mesh` (status) · `/mesh start [name]` · `/mesh stop` · `/mesh ask <peer> <text>` · `/mesh tell <peer> <text>` · `/mesh doctor`

Go online as a node: `/mesh start <name>` records this session in `registrations.json` (recommended; a terminal and pi-web alike) and it comes up by itself whenever opened again · `--mesh-name <name>` for this one process only. There is no third way: `mesh.enabled` / `mesh.name` in a project's `.pi/settings.json` no longer apply — a directory's setting would bring every session opened there (a dozen at once under pi-web) up as the same node.

## 🛠️ Tools

- `peer_list()` — name · online · idle/busy · queue · session · caps
- `peer_ask(peer, text, waitSec=120)` — the peer's reply; busy → queued; on timeout returns `request_id`, the late reply arrives as `[mesh late-reply]` and is handled automatically
- `peer_tell(peer, text)` — receipt only
- `peer_cancel(peer, request_id)`

While waiting, progress is reported every 5 s; Esc cancels and sends `cancel` to the peer. Deadlock guard: a node answering a peer may not ask that same peer back.

## ⚙️ Settings

`mesh: { debug?, peerTools?: "readonly"|"all"|"none"|string[], limits?: {...} }` in user or project settings — tuning only, no node switch. `PI_MESH_HOME` overrides the root directory (tests). Neither settings nor environment variables turn a process into a node (subagents inherit the environment; settings are a directory's): only this session's registration, `--mesh-name`, or `/mesh start` do.

Under pi-web an online node reports itself alive through the host's session-liveness registry, so it is not recycled as idle while a peer may ask it.

## 🔒 Security and privacy

Directories 0700, files 0600, sockets same-user only, no token: a same-user process can already read everything the node can, so a token would add nothing (see SECURITY.md). The optional `name` field on the `auth` line pins the connection to one identity — every later `from` must match it, and rate-limit / in-flight buckets are keyed by connection identity, so rotating `from` buys nothing. Peer text is untrusted: a system prompt forbids impersonating the user and restricts tools; no permission is granted on behalf of the user; hop limit, rate limit, in-flight caps. Framing/size/timeout limits and idempotency are tested against half packets, 2 MB lines, garbage, missing tokens and duplicate ids. See [SECURITY.md](./SECURITY.md).

## 🚧 Limitations

Same machine only · one ask at a time per node · text only (no images) · macOS socket path limit 104 bytes (checked at startup).

## 🧪 Testing

`npm run check` · `npm test` (63 cases) · `npm run test:e2e` (two real pi processes + a real model; needs local pi credentials).

## 📄 License

MIT
