# ADR 0002: Inject peer messages as custom messages with `triggerTurn`

- Status: accepted · 2026-12-24

## Context
A peer's question must start a run in the target node, be recognizable as peer-originated (not the user), and its answer must be routed back only to the requester.

## Decision
Use `pi.sendMessage({ customType: "mesh-inbound", content, details: { origin, requestId, hop, kind } }, { triggerTurn: true })` while idle. pi exposes `before_agent_start.messageType === "custom"` for such runs, which lets this extension (and others such as pi-feishu-handoff) classify the run as agent-originated without any handshake. The final text is read at `agent_settled` from the session branch.

## Consequences
+ Origin rides with the message; no run-id guessing.
+ Feishu mirroring can be suppressed for agent runs (handoff: "run identity" rule).
− Custom messages do not fire `input` events; classifiers must hook `before_agent_start`.
