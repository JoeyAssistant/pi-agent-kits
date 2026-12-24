# Security Policy — pi-mesh

## Scope

pi-mesh lets pi processes owned by the same OS user talk to each other over Unix sockets. It does not cross machines or users.

## Threat model & controls

| Threat | Control |
|---|---|
| Another user on the machine connecting to a node | Socket file 0600 inside a 0700 directory; per-node random token required on the first line of every connection |
| A stray process of the same user (e.g. a subagent) connecting | Token is stored 0600 next to the node record; nodes refuse a name already held by a live process |
| Prompt injection through a peer's message | Peer text is wrapped as a colleague request with an explicit system prompt (do not impersonate the user, do not touch files or run commands unless the task says so); peer-originated runs are limited to read-only tools by default (`mesh.peerTools`) |
| A peer driving a node into a loop / storm | hop ≤ 2, per-sender rate limit (10/min), per-peer in-flight cap (4), bounded queue (20), idempotency on `message_id` (20 min) |
| Malformed or hostile wire data | Strict LF framing, 1 MiB line cap, 32 KiB text cap, first-line timeout, idle timeout, connection cap; `from` / `requestId` are pattern-validated and escaped; every failure returns a coded error and never throws into the host process (every socket `data` handler has a top-level `try/catch`) |
| Identity spoofing inside one connection | The optional `name` field on the `auth` line pins the connection to one identity; every later `from` must match it (`from_mismatch` → disconnect). Rate-limit and in-flight buckets are keyed by connection identity (`ident`), so rotating `from` buys nothing. `verifyPeer` refuses the node's own name and the names of dead records |
| Credential leakage in logs | Tokens are never logged; logger scrubs keys matching token/secret/password/key |
| Reply misattribution | Only runs started by the inbox are answered; a non-peer run settling while an ask is pending is ignored (`peerRunActive` guard) |

## What it does not do

- No encryption: Unix sockets are local; traffic never leaves the host.
- No authentication of *who wrote* a peer's text beyond the token and the per-connection name pinning: a compromised same-user process can still send messages. Treat peer text as untrusted input (the extension already does).
- No cross-machine discovery. If you need it, put a discovery layer in front; the wire protocol is location-independent.

## Reporting a vulnerability

Open a private issue or contact the maintainer listed in the repository root. Please include the pi-mesh version (`/mesh doctor`), the OS, and a minimal reproduction. You can expect an initial response within 72 hours.
