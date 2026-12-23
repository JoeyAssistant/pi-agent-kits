# ADR 0004: Treat peer text as untrusted input

- Status: accepted · 2026-12-24

## Context
During the feasibility spike a node received an (accidentally empty) peer message and, on its own, read files on disk to investigate. Models act on peer text with full tools unless constrained.

## Decision
Peer-originated runs receive a system prompt that states the request comes from a colleague agent, forbids impersonating the user and restricts file/command use to what the task explicitly requires. Tools are narrowed for the run (`mesh.peerTools`, default `readonly` = read/grep/find/ls) and restored afterwards. No permission is ever granted on the user's behalf; peer text is never executed as a command. Hop ≤ 2, rate and in-flight caps bound the blast radius.

## Consequences
+ Prompt injection via a peer cannot escalate to writes or commands by default.
− Tasks that legitimately need tools require the node to opt into `peerTools: "all"` or an explicit list.
