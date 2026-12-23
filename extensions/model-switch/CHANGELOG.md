# Changelog

## [0.1.0] - 2026-12-24

### Added
- `switch_model(model, reason)` tool: switch the session model at the agent's discretion; resolution like `/model`; optional `modelSwitch.allow` / `modelSwitch.confirm`; notification + transcript entry on every switch.

### Changed
- Tool description is provider-neutral: no built-in model-selection policy — policy belongs to the user's profile / settings.
