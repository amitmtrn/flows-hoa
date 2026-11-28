# @codeinkit/flows-hoa

Higher-Order Actions (HOAs) for [@codeinkit/flows](https://github.com/CodeInKit/flows) v4. An HOA takes an action and returns a new action with extra behaviour: `withRetry`, `withFallback`, `withTimeout` and `withGuard`. The package has no runtime dependencies. It imports types only from `@codeinkit/flows`.

## Install

```sh
npm i @codeinkit/flows@alpha @codeinkit/flows-hoa@alpha
```

Core v4 is still in alpha, so it needs the `alpha` tag (the peer dependency range is `@codeinkit/flows` `^4.0.0-alpha.0`). This package is alpha too.

## Usage

```ts
import { Flows } from '@codeinkit/flows';
import { withRetry, withTimeout, withFallback, withGuard } from '@codeinkit/flows-hoa';

const chargeCard = async (data, unsafe) => ({ ...data, charged: await unsafe.payments.charge(data.amount) });
const queuePayment = (data) => ({ ...data, queued: true });

const flows = new Flows({ ports: { payments } });
flows.register('checkout', [
  withGuard(
    (data) => data.amount > 0,
    withFallback(
      withRetry(withTimeout(chargeCard, { ms: 2000 }), { maxAttempts: 3, idempotent: 'via-key' }),
      queuePayment
    )
  ),
]);
```

## withRetry(action, options)

Runs `action` again when it throws.

| Option | Default | Meaning |
| --- | --- | --- |
| `maxAttempts` | required | Integer from 1 to 10 (total attempts). |
| `idempotent` | required | `true` or `'via-key'`. You must state that repeating the action is safe. |
| `backoffMs` | 100 | Base delay after the first failure. |
| `factor` | 2 | Multiplier per attempt. |
| `maxBackoffMs` | 5000 | Upper bound of the delay. |
| `jitter` | true | Full jitter: `random() * delay`. |
| `retryOn(error, attempt)` | always | Return `false` to stop and rethrow. |

`backoffDelay(attempt, options, rand)` is exported and computes the delay. The last error is rethrown unchanged. Invalid options throw when the HOA is created.

## withFallback(primary, fallback, { fallbackOn? })

If `primary` throws (and `fallbackOn(error)` is not `false`), `fallback` runs with the original input plus `fallbackFrom: { action, message, code }`. `code` is `error.code` or `'error'`. Errors from `fallback` propagate.

## withTimeout(action, { ms })

Throws `ActionTimeoutError` (`code: 'ETIMEOUT'`, `action`, `ms`) when `action` takes longer than `ms`. The timer is cleared when the action settles. `ms` must be greater than 0.

## withGuard(predicate, action, { otherwise? })

Runs `action` when `predicate(data)` is true. Otherwise it runs `otherwise`, or returns the input unchanged.

## Invariants

- Retry and fallback trigger only on **thrown** errors. A returned result, including `$$: { done }` or `$$: { jump }`, passes through untouched.
- Each attempt, fallback and predicate call gets a **fresh clone** of the original input, so a failed attempt cannot leak mutations.
- The `unsafe` argument is passed on as the **same reference**.
- Do not keep state in factory closures. An HOA instance is shared by every execution of the flow.
- `withTimeout` does **not cancel** the inner promise. It keeps running and its late result or error is ignored.
- Order matters. `withRetry(withTimeout(x))` is a timeout per attempt. `withTimeout(withRetry(x))` is one timeout for all attempts.
- If `unsafe.clock.now`, `unsafe.clock.sleep` or `unsafe.random` exist, they are used (handy for tests). Otherwise real timers and `Math.random` are used.

## How it reports attempts

Each HOA calls `ctx.reportAttempt(event)` when a `ctx` is given. The core forwards it to the `ACTION_ATTEMPT` hook with `flowName`, `i` and `actionFn` added:

```ts
flows.hook(SupportedHooks.ACTION_ATTEMPT, (e) => console.log(e.wrapper, e.attempt, e.outcome));
```

```ts
interface AttemptEvent {
  wrapper: string;          // 'withRetry' | 'withFallback' | 'withTimeout' | 'withGuard' | your own
  inner: Action;            // the action that was attempted
  attempt: number;          // 1-based
  outcome: 'success' | 'error' | 'timeout' | 'fallback' | 'skipped';
  error?: unknown;
  durationMs: number;
}
```

## Writing your own HOA with defineHoa

`defineHoa(fn, { wrapper, inner, roles?, options? })` names the function (`wrapper(innerName, ...)`) and attaches metadata.

```ts
import { defineHoa, type HigherOrderAction } from '@codeinkit/flows-hoa';

const withLog: HigherOrderAction<{ label: string }> = (action, opts) =>
  defineHoa(
    async (data, unsafe, ctx) => {
      console.log(opts.label);
      return action(data, unsafe, ctx);
    },
    { wrapper: 'withLog', inner: [action], options: opts }
  );
```

`getHoaMeta(fn)` returns the metadata and `innermostAction(fn)` follows the first inner action down to the plain action.

## HOA metadata symbol

The metadata is stored under `Symbol.for('codeinkit.flows.hoa')`, exported as `HOA`. This package owns that symbol. Monitors and scanners can read `fn[Symbol.for('codeinkit.flows.hoa')]` without importing this package.

## License

MIT
