# Changelog

## 0.2.0-alpha.1

The idempotency errors can be answered by an HTTP layer as they are. Additive, no behaviour change in `withIdempotency`.

### Added
- `description` on `IdempotencyKeyRequiredError`, `IdempotencyConflictError` and `IdempotencyInProgressError`: a short client-safe text without the idempotency key, the scope or the stored result. `@codeinkit/http-trigger` uses it as the response body, so these errors now answer 400 / 422 / 409 with a real message instead of `Internal server error`.
- `IdempotencyError`: the shared base class of the three errors, for `instanceof` checks.
- `isIdempotencyError(e)`: type guard. Also matches by `code` + `status` + `description`, for when two copies of the package are installed.
- `IdempotencyErrorCode` type.

### Changed
- `status`, `code`, `scope` and `key` of the idempotency errors are typed `readonly`, and `status` / `code` have literal types (for example `400` and `'EIDEMPOTENCY_KEY_REQUIRED'`). Values, `name`, `message` and `instanceof` are as in 0.2.0-alpha.0. TypeScript code that assigned to these fields no longer compiles.

## 0.2.0-alpha.0

Cancellation, idempotency and compensation. Needs `@codeinkit/flows` `4.0.0-alpha.1` or newer.

### Added
- `withIdempotency` (+ `IdempotencyOptions`, `IdempotencyStore`, `IdempotencyRecord`): dedupes repeat runs with the same Idempotency-Key through a store port on `unsafe`.
- `IdempotencyKeyRequiredError` (400), `IdempotencyConflictError` (422), `IdempotencyInProgressError` (409).
- `createMemoryIdempotencyStore`: in-memory store with TTL expiry for tests, browsers and single-process servers.
- `withCompensation` (+ `CompensationStep`, `CompensationInfo`, `CompensationResult`): saga-style steps with `undo` actions that run in reverse order when a later step fails.
- `AbortSignalLike` type (structural signal with optional listener methods).

### Changed
- Peer dependency `@codeinkit/flows` is now `^4.0.0-alpha.1` (for `ctx.signal` and `ctx.runId`).
- `withTimeout` really cancels: the inner action gets a child `ctx.signal` that is aborted on timeout and when the parent signal aborts.
- `withRetry` is abort-aware: no attempt on an aborted signal, no retry after an abort, and the backoff sleep can be aborted.
- The dev dependency on the core comes from the npm registry, the vendored tarball is gone.

### Behaviour changes
- The inner action of `withTimeout` receives a **copy** of `ctx` with a child `signal`, not the same `ctx` object (only when a `ctx` is given and the runtime has `AbortController`).
- `withTimeout` and `withRetry` reject with the signal's abort reason (or an `AbortError`) when `ctx.signal` is aborted. `withTimeout` reports that attempt as `error`.
- `withTimeout` reports `timeout` only for its own timeout. An `ActionTimeoutError` that reaches it as the abort reason of an outer `withTimeout` is reported as `error`.
- Without a `ctx`, or with a `ctx` that has no signal, `withRetry`, `withFallback` and `withGuard` behave as in 0.1.0-alpha.0.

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
