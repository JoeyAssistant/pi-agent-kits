## [0.2.0] - 2026-12-25

### Added
- **Catch-up after sleep**: on `session_start`, if a job's slot already passed today and it has not run yet, it fires immediately (state persisted in `~/.pi/agent/heartbeat/state.json`). The Mini sleeps aggressively (USB wake storm), which silently skipped the 07:30 brief on 2026-12-25.

# Changelog

## [0.1.0] - 2026-12-24

### Added
- Scheduled `heartbeat.jobs` (local time, weekdays) → `triggerTurn` custom message; optional per-job model with automatic restore; busy retry; `/heartbeat` command (`run <name>`); `heartbeat_next` tool.
