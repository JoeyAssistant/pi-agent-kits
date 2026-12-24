# Changelog

## [0.1.0] - 2026-12-24

### Added
- `switch_model(model, reason)` tool: switch the session model at the agent's discretion; resolution like `/model`; optional `modelSwitch.allow` / `modelSwitch.confirm`; notification + transcript entry on every switch.

### Changed
- Tool description is provider-neutral: no built-in model-selection policy — policy belongs to the user's profile / settings.

## [Unreleased] - 2026-12-25

### Fixed
- `#11` The extension respects the session's scoped model list (`ExtensionContext.scopedModels`, i.e. `--models` / `enabledModels`): the switch tool's candidates and its model lookup are limited to the scoped models. A model that exists in the catalogue but is outside the scope is rejected with "不在本会话的模型范围内（--models / enabledModels）" and the list of usable models. `/model` also lists only the scoped models by default (it can still be switched to the full catalogue manually).

### Changed
- 8 automated tests (was 5).
