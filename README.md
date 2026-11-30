# @codeinkit/flows-hoa

Higher-Order Actions (HOAs) for [@codeinkit/flows](https://github.com/CodeInKit/flows) v4. An HOA takes an action and returns a new action with extra behaviour: `withRetry`, `withFallback`, `withTimeout` (with real cancellation), `withGuard`, `withIdempotency` and `withCompensation`. The package has no runtime dependencies. It imports types only from `@codeinkit/flows`.

## Install

```sh
npm i @codeinkit/flows@next @codeinkit/flows-hoa@next
```

Core v4 is still in alpha and is published under the `next` tag. Since 0.2.0-alpha.0 the peer dependency range is `@codeinkit/flows` `^4.0.0-alpha.1` (the first core version with `ctx.signal` and `ctx.runId`). This package is alpha too.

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

`withRetry` is abort-aware, see [Cancellation](#cancellation).

## withFallback(primary, fallback, { fallbackOn? })

If `primary` throws (and `fallbackOn(error)` is not `false`), `fallback` runs with the original input plus `fallbackFrom: { action, message, code }`. `code` is `error.code` or `'error'`. Errors from `fallback` propagate.

## withTimeout(action, { ms })

Throws `ActionTimeoutError` (`code: 'ETIMEOUT'`, `action`, `ms`) when `action` takes longer than `ms`. The timer is cleared when the action settles. `ms` must be greater than 0.

On timeout the inner action is cancelled through `ctx.signal`, see [Cancellation](#cancellation).

## withGuard(predicate, action, { otherwise? })

Runs `action` when `predicate(data)` is true. Otherwise it runs `otherwise`, or returns the input unchanged.

## Cancellation

Core `4.0.0-alpha.1` accepts a signal in `execute` and gives it to every action as `ctx.signal`. `withTimeout` and `withRetry` build on it.

```ts
const loadUser = async (data, unsafe, ctx) => {
  const res = await fetch(`/api/users/${data.id}`, { signal: ctx?.signal as AbortSignal });
  return { ...data, user: await res.json() };
};

flows.register('profile', [
  withRetry(withTimeout(loadUser, { ms: 3000 }), { maxAttempts: 3, idempotent: true }),
]);

const controller = new AbortController();
const run = flows.execute('profile', { id: 7 }, {}, { signal: controller.signal });
controller.abort(); // e.g. the user left the page: the fetch stops and `run` rejects
```

**withTimeout**

- The inner action receives a copy of `ctx` whose `signal` is a **child signal**. Pass it to `fetch` (or anything else that takes a signal).
- On timeout the child is aborted with the `ActionTimeoutError` as its reason, then `withTimeout` rejects with that same error.
- When the parent `ctx.signal` aborts while the action runs, the child is aborted with the parent's reason and `withTimeout` rejects with it right away. When the parent is already aborted, the inner action is not called at all.
- The timer and the listener on the parent signal are always removed.
- An action that ignores the signal cannot be stopped. It keeps running and its late result or rejection is ignored.
- The attempt is reported as `timeout` for the wrapper's own timeout and as `error` for an abort.

**withRetry**

- No attempt is made when `ctx.signal` is already aborted. It throws the signal's reason.
- After a failed attempt it never retries an aborted run, whatever `retryOn` says. It rethrows the error of that attempt.
- The backoff sleep ends as soon as the signal aborts and rejects with the signal's reason.
- A timeout of an inner `withTimeout` only aborts that attempt's child signal, so `withRetry(withTimeout(x))` still retries it. Every attempt gets a fresh child signal.

> **Note:** `withRetry` and `withCompensation` only check the signal between attempts / steps (and `withRetry` aborts its backoff sleep). They do not interrupt an attempt or step that ignores the signal. To stop one mid-flight, wrap the step in `withTimeout` (which races the abort) or pass `ctx.signal` to `fetch`.

Signals are typed structurally (`{ aborted, reason? }`, exported as `AbortSignalLike` with optional `addEventListener` / `removeEventListener`), the DOM lib is not needed. A signal without `addEventListener` is only polled: before the call in `withTimeout`, before each attempt and after each sleep in `withRetry`. When a signal has no `reason`, an `Error` named `AbortError` is thrown. On a runtime without a global `AbortController` there is no child signal: `withTimeout` passes `ctx` on unchanged and behaves as it did in 0.1.

## withIdempotency(action, options?)

Dedupes repeat runs that carry the same Idempotency-Key, so a client can safely send a request again.

```ts
import { withIdempotency, withRetry, createMemoryIdempotencyStore } from '@codeinkit/flows-hoa';

const flows = new Flows({ ports: { payments, idempotency: createMemoryIdempotencyStore() } });
flows.register('checkout', [
  withIdempotency(chargeCard, { required: true }),
]);

await flows.execute('checkout', { headers: { 'Idempotency-Key': 'req-1' }, body: { amount: 5 } });
await flows.execute('checkout', { headers: { 'Idempotency-Key': 'req-1' }, body: { amount: 5 } }); // stored result, chargeCard is not called
```

| Option | Default | Meaning |
| --- | --- | --- |
| `key(data)` | `data.idempotencyKey`, else the `idempotency-key` header in `data.headers` (any letter case) | Returns the key, or `undefined` when there is none. |
| `required` | `false` | When `true`, a run without a key throws `IdempotencyKeyRequiredError`. |
| `scope` | name of the innermost action | Namespace of the keys. The storage key is `` `${scope}:${key}` ``. |
| `ttlMs` | 24 hours | How long a record is kept. |
| `port` | `'idempotency'` | Name of the store on `unsafe`. |
| `fingerprint(data)` | `data.body ?? data.input ?? data.detail ?? null` | The part of the input that identifies the request. |

What happens:

- **No key**: the action runs normally (or `IdempotencyKeyRequiredError` when `required`).
- **First run with a key**: the key is claimed, the action runs, its result is stored (as a JSON clone) and returned.
- **Repeat, same key and same fingerprint**: a clone of the stored result is returned, the action is not called. Reported as `skipped`.
- **Same key, different fingerprint**: `IdempotencyConflictError`.
- **Repeat while the first run is still going**: `IdempotencyInProgressError`.
- **The action throws**: the key is deleted, so a retry runs the action again. The error is rethrown.

### Errors

All three errors extend `IdempotencyError` (which extends `Error`) and carry plain, readonly fields:

| Error | `status` | `code` | `description` |
| --- | --- | --- | --- |
| `IdempotencyKeyRequiredError` | 400 | `EIDEMPOTENCY_KEY_REQUIRED` | `An Idempotency-Key is required for this request.` |
| `IdempotencyConflictError` | 422 | `EIDEMPOTENCY_CONFLICT` | `This Idempotency-Key was already used with a different request.` |
| `IdempotencyInProgressError` | 409 | `EIDEMPOTENCY_IN_PROGRESS` | `A request with this Idempotency-Key is still in progress. Try again later.` |

| Field | |
| --- | --- |
| `status` | The HTTP status that fits the error. |
| `code` | Stable machine-readable code (type `IdempotencyErrorCode`). |
| `description` | Short text that is safe to send to a client. It never holds the idempotency key, the scope or a stored result. |
| `message` | For logs. It **does** hold the scope and the key, so do not send it to a client. |
| `scope` | The scope of the `withIdempotency` that threw. |
| `key` | The idempotency key (`IdempotencyConflictError` and `IdempotencyInProgressError` only). |

**In `@codeinkit/http-trigger`**: a thrown error with a `status` is answered with that status and the body `err.response ?? err.description ?? 'Internal server error'`. So a flow that lets these errors through answers 400 / 422 / 409 with the `description` as the body, with no mapping of your own. This package does not depend on http-trigger, the fields are plain properties any HTTP layer can read.

To tell them apart from other errors use `instanceof IdempotencyError` or the `isIdempotencyError(e)` type guard:

```ts
import { isIdempotencyError } from '@codeinkit/flows-hoa';

try {
  await flows.execute('checkout', input);
} catch (e) {
  if (isIdempotencyError(e)) return { status: e.status, body: { code: e.code, error: e.description } };
  throw e;
}
```

`isIdempotencyError` also accepts an `Error` that has one of the three codes with its matching `status` and a string `description`. That keeps it working when two copies of this package are installed, where `instanceof` fails.

The fingerprint is a JSON text with sorted object keys, hashed with FNV-1a (32 bit, not cryptographic). Key order in the body does not matter, array order does.

Notes:

- The result must survive a JSON round trip. That is what a repeat gets back.
- A stored result is replayed as it was returned, including `$$: { jump }` or `$$: { done }`.
- When the action succeeded but storing the result fails, the store's error is thrown and the key stays claimed until its TTL (repeats get `IdempotencyInProgressError`). Releasing it could run the action twice.
- The default `scope` is the action's name. Give an explicit `scope` when two different steps wrap the same action, or when the function is anonymous.
- The default `scope` comes from the function's name, which a minifier can rename or make collide in browser bundles. Pass an explicit `scope` (for example the flow id) in client code and anywhere names may be mangled.
- `key` and `fingerprint` receive the action's input itself. Do not change it there.

### With withRetry

Put `withIdempotency` **inside** `withRetry` and state `idempotent: 'via-key'`. A failed attempt releases the key, so the next attempt runs. Once an attempt succeeds, every later run with that key gets the stored result.

```ts
withRetry(withIdempotency(chargeCard, { required: true }), { maxAttempts: 3, idempotent: 'via-key' });
```

### Store port

The store is read from `unsafe[port]`. Every method may return a value or a Promise.

```ts
interface IdempotencyStore {
  claim(key: string, record: IdempotencyRecord, ttlMs: number): boolean; // atomic set-if-absent, true when this call created the record
  get(key: string): IdempotencyRecord | undefined;
  set(key: string, record: IdempotencyRecord, ttlMs: number): void;
  delete(key: string): void;
}

interface IdempotencyRecord {
  state: 'in_progress' | 'done';
  fingerprint: string;
  result?: unknown; // set when state is 'done'
  createdAt: number;
}
```

`claim` has to be atomic. Two calls with the same key at the same moment must not both get `true`. When the port is missing, the HOA throws an `Error` that names it (only for runs that have a key).

### Memory store

`createMemoryIdempotencyStore({ now? })` keeps the records in a `Map` with TTL expiry. Use it in tests, in the browser and on a single-process server. `now` (default `Date.now`) can be injected for tests.

It is **not shared between processes**. A server with more than one instance needs a shared store, where the database does the atomic claim. A sketch for MongoDB, with a unique `_id` and a TTL index:

```ts
// once: await col.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
const mongoIdempotencyStore = (col: Collection<any>): IdempotencyStore => ({
  async claim(key, record, ttlMs) {
    try {
      await col.insertOne({ _id: key, ...record, expiresAt: new Date(Date.now() + ttlMs) });
      return true;
    } catch (e: any) {
      if (e.code === 11000) return false; // duplicate key: someone else has it
      throw e;
    }
  },
  async get(key) {
    // the TTL monitor runs about once a minute, so check expiresAt as well
    const doc = await col.findOne({ _id: key, expiresAt: { $gt: new Date() } });
    return doc ? { state: doc.state, fingerprint: doc.fingerprint, result: doc.result, createdAt: doc.createdAt } : undefined;
  },
  async set(key, record, ttlMs) {
    await col.replaceOne({ _id: key }, { ...record, expiresAt: new Date(Date.now() + ttlMs) }, { upsert: true });
  },
  async delete(key) {
    await col.deleteOne({ _id: key });
  },
});
```

In this sketch a record that passed its `expiresAt` but was not yet removed by the TTL monitor still blocks `claim` for up to a minute, and the caller gets `IdempotencyInProgressError`.

## withCompensation(steps)

A saga-style sequence. An HOA cannot see the later steps of a flow, so `withCompensation` wraps the steps that belong together and gives each one an optional `undo`.

```ts
import { withCompensation } from '@codeinkit/flows-hoa';

const reserveStock = async (data, unsafe) => ({ ...data, reservationId: await unsafe.stock.reserve(data.items) });
const releaseStock = async (data, unsafe) => { await unsafe.stock.release(data.reservationId); return {}; };
const chargeCard = async (data, unsafe) => ({ ...data, chargeId: await unsafe.payments.charge(data.amount) });
const refundCard = async (data, unsafe) => { await unsafe.payments.refund(data.chargeId); return {}; };
const confirmOrder = async (data, unsafe) => ({ ...data, confirmed: await unsafe.orders.confirm(data.orderId) });

flows.register('placeOrder', [
  withCompensation([
    { action: reserveStock, undo: releaseStock },
    { action: chargeCard, undo: refundCard },
    { action: confirmOrder },
  ]),
]);
```

When `confirmOrder` throws, `refundCard` runs, then `releaseStock`, and the flow rejects with the error of `confirmOrder`.

- The steps run in order. The first one gets a clone of the input, each next one gets the previous step's output. `unsafe` and `ctx` are passed through. The last step's output is returned.
- A step must return an object, like any action in a flow.
- When step k throws, the `undo` of every **completed** step runs in reverse order (k-1 down to 0). The failed step itself is not undone. Steps without an `undo` are skipped.
- Each undo receives `{ ...outputOfItsStep, compensation: { failedAction, message, code } }`, the same `unsafe`, and a `ctx` **without a signal**: an undo is never cancelled. Its return value is ignored.
- An undo that throws does not stop the other undos.
- The **original error** is rethrown, not wrapped. When it is an object it gets `compensation: { undone: string[], failed: Array<{ action, message }> }` with the names of the undo actions.
- When `ctx.signal` is aborted before a step, that counts as a failure of that step with the abort error, and the completed steps are undone.
- `$$.jump` is not supported inside: a step that returns it fails the sequence with a clear error (and the earlier steps are undone). `$$.done` is allowed on the last step only.
- Every step and every undo is reported through `ctx.reportAttempt` with `wrapper: 'withCompensation'` and outcome `success` or `error`.
- `steps` needs at least one step. Every `action` and `undo` must be a function, this is checked when the HOA is created.
- Metadata: `inner` lists each step action followed by its undo, `roles` holds the matching `'step'` / `'undo'` entries.

Steps can be HOAs themselves, for example `{ action: withRetry(withIdempotency(chargeCard), { maxAttempts: 3, idempotent: 'via-key' }), undo: refundCard }`.

## Invariants

- Retry and fallback trigger only on **thrown** errors. A returned result, including `$$: { done }` or `$$: { jump }`, passes through untouched.
- Each attempt, fallback and predicate call gets a **fresh clone** of the original input, so a failed attempt cannot leak mutations.
- The `unsafe` argument is passed on as the **same reference**.
- Do not keep state in factory closures. An HOA instance is shared by every execution of the flow.
- `withTimeout` cancels through the child `ctx.signal`. An inner action that does not use the signal keeps running and its late result or error is ignored.
- `withIdempotency` passes the input on as it is (no clone). `withCompensation` clones the input once, for the first step.
- Order matters. `withRetry(withTimeout(x))` is a timeout per attempt. `withTimeout(withRetry(x))` is one timeout for all attempts.
- If `unsafe.clock.now`, `unsafe.clock.sleep` or `unsafe.random` exist, they are used (handy for tests). Otherwise real timers and `Math.random` are used.

## How it reports attempts

Each HOA calls `ctx.reportAttempt(event)` when a `ctx` is given. The core forwards it to the `ACTION_ATTEMPT` hook with `flowName`, `i` and `actionFn` added:

```ts
flows.hook(SupportedHooks.ACTION_ATTEMPT, (e) => console.log(e.wrapper, e.attempt, e.outcome));
```

```ts
interface AttemptEvent {
  wrapper: string;          // 'withRetry' | 'withFallback' | 'withTimeout' | 'withGuard' | 'withIdempotency' | 'withCompensation' | your own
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
