# ADR 0003: One FIFO owned by the inbox instead of pi's follow-up queue

- Status: accepted · 2026-12-24

## Context
Tells could be delivered with `deliverAs: "followUp"` into the running session. That interleaves peer work with human-initiated runs, so the next `agent_settled` might belong to the wrong run and a reply could be misattributed.

## Decision
All peer work (asks and tells) enters one bounded FIFO inside the inbox. The inbox starts exactly one peer run at a time, only while the host is idle, and tracks `peerRunActive`. A `agent_settled` for a non-peer run while an ask is pending is ignored.

## Consequences
+ Deterministic mapping run ↔ request; replies cannot be misattributed.
+ Queue position and cancel semantics are trivially correct.
− A tell waits until the host is idle (acceptable: "processed when free").
