# Changelog

## 0.1.0-alpha.0

Initial release. Ported from the Higher-Order Action work done inside `@codeinkit/flows` v4 before the core was slimmed down (https://github.com/amitmtrn/flows PR #23).

### Added
- `withRetry` (+ `RetryOptions`, `backoffDelay`), `withFallback` (+ `FallbackInfo`), `withTimeout` (+ `ActionTimeoutError`), `withGuard`.
- `defineHoa`, `getHoaMeta`, `innermostAction`, `HOA`, `HoaMeta`, `HigherOrderAction`.
- Attempt reporting through `ctx.reportAttempt` (the core turns these into `ACTION_ATTEMPT` hook calls).
- Input snapshots use `ctx.clone`, so the Flows `clone` option is honoured (JSON clone when called without a ctx).

### Changed compared to the pre-split code
- No `U` (unsafe) generic. HOAs use the core's loose `Action<V, R>` type.
- `@codeinkit/flows` is a peer dependency, imported for types only. There are no runtime dependencies.
