# ADR 0001: File registry with socket-probed liveness

- Status: accepted · 2026-12-24

## Context
Nodes are started independently by launchd; no process owns another. Discovery must work without a central service and must not report crashed nodes as online.

## Decision
One JSON record per node under `<home>/nodes/`, written atomically (tmp + rename, 0600) in a 0700 directory. Liveness is determined at read time by connecting to the node's Unix socket (300 ms). Records whose pid is gone are garbage-collected. A name is "taken" when its pid is alive or its socket answers.

## Consequences
+ Zero dependencies, no single point of failure, `cat` to inspect, restart-safe.
+ Ghost records are impossible: connect failure = offline.
− Same machine only; cross-machine discovery needs another layer.
− Polling cost is one connect per peer per `peer_list` (negligible on UDS).
