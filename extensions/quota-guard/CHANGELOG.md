# Changelog

## [0.1.0] - 2026-12-24

### Added
- Watch the GLM weekly limit while the session is on zai-coding-cn; switch to minimax-cn/MiniMax-M4 when ≤20% remains (configurable via `quotaGuard` settings).
- Cached (60 s) quota check with a 5 s hard timeout; failures never block a run.
- User notification and a transcript entry on every switch.

## [Unreleased] - 2026-12-25

### Added (P0)
- Before switching, the **fallback's own remaining quota is checked**: if the fallback is at or below `fallbackMinRemaining` (default 5%) in any of its windows, or its quota cannot be fetched / has no key / the provider has no fetcher, the switch is **not performed** — the session stays on the current model and a `fallback_low` / `fallback_unknown` message is written to the transcript. Rationale: switching to an already-exhausted fallback turns every new session into a 429.
- A fallback that has its own rule is checked against `max(fallbackMinRemaining, its threshold)` so the next round does not bounce back.
- The fallback check is skipped only when the fallback shares the provider of the watched rule (same pool), and it notifies at most once per TTL.

### Fixed
- `#9` Failed quota fetches are cached for the same TTL as successful ones, so a disconnected network no longer stalls every turn for 5 s. A missing key is decided locally and never blocks.
- `#10` Quota fetching is provider-registered instead of hard-coded to GLM: `zai-coding-cn` → GLM, `minimax-cn` → MiniMax `token_plan/remains` (Bearer; only the `general` text pool counts, video/speech/music/image have separate quotas). Each side of a rule reads its own numbers. A rule referring to a provider without a fetcher is ignored with a single `rule_unsupported` notice.
- `cacheTtlSec` / `fallbackMinRemaining` ignore `Infinity` and out-of-range values.

### Changed
- 25 automated tests (was 14).
