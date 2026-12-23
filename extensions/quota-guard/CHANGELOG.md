# Changelog

## [0.1.0] - 2026-12-24

### Added
- Watch the GLM weekly limit while the session is on zai-coding-cn; switch to minimax-cn/MiniMax-M4 when ≤20% remains (configurable via `quotaGuard` settings).
- Cached (60 s) quota check with a 5 s hard timeout; failures never block a run.
- User notification and a transcript entry on every switch.
