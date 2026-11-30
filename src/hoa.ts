import type { Action } from '@codeinkit/flows';
import { abortReason, cloner, createAbortController, messageOf, now, onAbort, random, report, sleep } from './internal';
import type { AbortSignalLike } from './internal';

export type FallbackInfo = { action: string; message: string; code: string };

export const HOA = Symbol.for('codeinkit.flows.hoa');

export interface HoaMeta {
  wrapper: string;
  inner: Action[];
  roles?: string[];
  options?: unknown;
}

export function getHoaMeta(fn: unknown): HoaMeta | undefined {
  if (typeof fn !== 'function') return undefined;
  return (fn as any)[HOA] as HoaMeta | undefined;
}

export function innermostAction(fn: Action): Action {
  let current = fn;
  for (;;) {
    const meta = getHoaMeta(current);
    if (!meta || !meta.inner.length) return current;
    current = meta.inner[0];
  }
}

/** A function that wraps an action using options `O`. */
export type HigherOrderAction<O = unknown> = (action: Action, options: O) => Action;

export function defineHoa<A extends Action>(fn: A, meta: HoaMeta): A {
  const names = meta.inner.map((a) => (a && a.name) || 'anonymous').join(', ');
  Object.defineProperty(fn, 'name', { value: `${meta.wrapper}(${names})`, configurable: true });
  Object.defineProperty(fn, HOA, { value: meta, enumerable: false, configurable: true, writable: false });
  return fn;
}

/* ---------- withRetry ---------- */

export interface RetryOptions {
  maxAttempts: number;
  backoffMs?: number;
  factor?: number;
  maxBackoffMs?: number;
  jitter?: boolean;
  retryOn?: (error: unknown, attempt: number) => boolean;
  idempotent: true | 'via-key';
}

/**
 * Delay in ms to wait after failed attempt number `attempt` (1-based).
 * With jitter (default) this is full jitter: rand() * min(maxBackoffMs, backoffMs * factor^(attempt-1)).
 */
export function backoffDelay(
  attempt: number,
  opts: Pick<RetryOptions, 'backoffMs' | 'factor' | 'maxBackoffMs' | 'jitter'>,
  rand: () => number
): number {
  const base = opts.backoffMs === undefined ? 100 : opts.backoffMs;
  const factor = opts.factor === undefined ? 2 : opts.factor;
  const max = opts.maxBackoffMs === undefined ? 5000 : opts.maxBackoffMs;
  const capped = Math.min(max, base * Math.pow(factor, attempt - 1));
  return opts.jitter === false ? capped : rand() * capped;
}

/**
 * Abort-aware: when `ctx.signal` is aborted no (further) attempt is made, and an abort during
 * the backoff sleep ends the sleep and rejects with the abort reason.
 */
export function withRetry<D = any, R = any>(action: Action<D, R>, opts: RetryOptions): Action<D, R> {
  if (!opts || typeof opts.maxAttempts !== 'number' || !Number.isInteger(opts.maxAttempts) || opts.maxAttempts < 1 || opts.maxAttempts > 10) {
    throw new Error('withRetry: maxAttempts must be an integer between 1 and 10');
  }
  if (opts.idempotent !== true && opts.idempotent !== 'via-key') {
    throw new Error("withRetry: `idempotent` is required (true | 'via-key'); retrying a non-idempotent action can repeat side effects");
  }

  const hoa: Action = async (data, unsafe, ctx) => {
    const clone = cloner(ctx);
    const snapshot = clone(data);
    const signal = ctx && (ctx.signal as AbortSignalLike | undefined);

    for (let attempt = 1; ; attempt++) {
      if (signal && signal.aborted) throw abortReason(signal);
      const start = now(unsafe);
      try {
        const result = await action(clone(snapshot), unsafe, ctx);
        report(ctx, { wrapper: 'withRetry', inner: action, attempt, outcome: 'success', durationMs: now(unsafe) - start });
        return result;
      } catch (error) {
        report(ctx, { wrapper: 'withRetry', inner: action, attempt, outcome: 'error', error, durationMs: now(unsafe) - start });
        // an aborted run is never retried, whatever retryOn says
        if ((signal && signal.aborted) || attempt >= opts.maxAttempts || (opts.retryOn && !opts.retryOn(error, attempt))) {
          throw error;
        }
        await sleep(unsafe, backoffDelay(attempt, opts, () => random(unsafe)), signal);
      }
    }
  };

  return defineHoa(hoa, { wrapper: 'withRetry', inner: [action as Action], options: opts }) as Action<D, R>;
}

/* ---------- withFallback ---------- */

export function withFallback<D = any, R1 = any, R2 = any>(
  primary: Action<D, R1>,
  fallback: Action<D & { fallbackFrom: FallbackInfo }, R2>,
  opts: { fallbackOn?: (error: unknown) => boolean } = {}
): Action<D, R1 | R2> {
  const hoa: Action = async (data, unsafe, ctx) => {
    const clone = cloner(ctx);
    const snapshot = clone(data);
    const start = now(unsafe);

    try {
      const result = await primary(clone(snapshot), unsafe, ctx);
      report(ctx, { wrapper: 'withFallback', inner: primary, attempt: 1, outcome: 'success', durationMs: now(unsafe) - start });
      return result;
    } catch (error: any) {
      if (opts.fallbackOn && !opts.fallbackOn(error)) {
        report(ctx, { wrapper: 'withFallback', inner: primary, attempt: 1, outcome: 'error', error, durationMs: now(unsafe) - start });
        throw error;
      }
      report(ctx, { wrapper: 'withFallback', inner: primary, attempt: 1, outcome: 'fallback', error, durationMs: now(unsafe) - start });

      const fbStart = now(unsafe);
      const input = {
        ...clone(snapshot),
        fallbackFrom: {
          action: primary.name,
          message: messageOf(error),
          code: (error && error.code) ?? 'error',
        },
      };
      try {
        const result = await fallback(input as any, unsafe, ctx);
        report(ctx, { wrapper: 'withFallback', inner: fallback, attempt: 1, outcome: 'success', durationMs: now(unsafe) - fbStart });
        return result;
      } catch (fbError) {
        report(ctx, { wrapper: 'withFallback', inner: fallback, attempt: 1, outcome: 'error', error: fbError, durationMs: now(unsafe) - fbStart });
        throw fbError;
      }
    }
  };

  return defineHoa(hoa, { wrapper: 'withFallback', inner: [primary as Action, fallback as Action], roles: ['primary', 'fallback'], options: opts }) as Action<D, R1 | R2>;
}

/* ---------- withTimeout ---------- */

export class ActionTimeoutError extends Error {
  code = 'ETIMEOUT';
  action: string;
  ms: number;

  constructor(action: string, ms: number) {
    super(`action ${action} timed out after ${ms}ms`);
    Object.setPrototypeOf(this, ActionTimeoutError.prototype);
    this.name = 'ActionTimeoutError';
    this.action = action;
    this.ms = ms;
  }
}

/**
 * Rejects with `ActionTimeoutError` when the action takes longer than `ms`.
 *
 * Cancellation: the inner action gets a copy of `ctx` whose `signal` is a child signal. The child
 * is aborted on timeout (reason: the `ActionTimeoutError`) and when the parent `ctx.signal` aborts
 * (reason: the parent's reason), so an action that passes `ctx.signal` to `fetch` really stops.
 * An action that ignores the signal keeps running in the background and its late result or
 * rejection is ignored. Without a `ctx`, or on a runtime without `AbortController`, there is no
 * child signal and `ctx` is passed on unchanged.
 */
export function withTimeout<D = any, R = any>(action: Action<D, R>, opts: { ms: number }): Action<D, R> {
  if (!opts || typeof opts.ms !== 'number' || !(opts.ms > 0)) {
    throw new Error('withTimeout: ms must be a number greater than 0');
  }

  const hoa: Action = async (data, unsafe, ctx) => {
    const clone = cloner(ctx);
    const snapshot = clone(data);
    const start = now(unsafe);
    const parent = ctx && (ctx.signal as AbortSignalLike | undefined);

    if (parent && parent.aborted) {
      const error = abortReason(parent);
      report(ctx, { wrapper: 'withTimeout', inner: action, attempt: 1, outcome: 'error', error, durationMs: now(unsafe) - start });
      throw error;
    }

    const child = ctx ? createAbortController() : undefined;
    const innerCtx = ctx && child ? { ...ctx, signal: child.signal } : ctx;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unlisten: (() => void) | undefined;
    let timeoutError: ActionTimeoutError | undefined;

    const interrupted = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timeoutError = new ActionTimeoutError(action.name, opts.ms);
        if (child) child.abort(timeoutError);
        reject(timeoutError);
      }, opts.ms);
      unlisten = onAbort(parent, () => {
        const reason = abortReason(parent as AbortSignalLike);
        if (child) child.abort(reason);
        reject(reason);
      });
    });

    let running: Promise<unknown>;
    try {
      running = Promise.resolve(action(snapshot, unsafe, innerCtx));
    } catch (e) {
      running = Promise.reject(e);
    }
    running.catch(() => undefined); // avoid unhandled rejection after a timeout or an abort

    try {
      const result = await Promise.race([running, interrupted]);
      report(ctx, { wrapper: 'withTimeout', inner: action, attempt: 1, outcome: 'success', durationMs: now(unsafe) - start });
      return result;
    } catch (error) {
      // only this wrapper's own timeout is a 'timeout'; an outer one arrives here as an abort reason
      const outcome = timeoutError !== undefined && error === timeoutError ? 'timeout' : 'error';
      report(ctx, { wrapper: 'withTimeout', inner: action, attempt: 1, outcome, error, durationMs: now(unsafe) - start });
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (unlisten) unlisten();
    }
  };

  return defineHoa(hoa, { wrapper: 'withTimeout', inner: [action as Action], options: opts }) as Action<D, R>;
}

/* ---------- withGuard ---------- */

export function withGuard<D = any, R = any>(
  predicate: (data: any) => boolean,
  action: Action<D, R>,
  opts: { otherwise?: Action<D, any> } = {}
): Action<D, R | D> {
  const inner: Action[] = opts.otherwise ? [action as Action, opts.otherwise as Action] : [action as Action];

  const hoa: Action = async (data, unsafe, ctx) => {
    const clone = cloner(ctx);
    const snapshot = clone(data);
    const start = now(unsafe);

    if (predicate(clone(snapshot))) {
      const result = await action(clone(snapshot), unsafe, ctx);
      report(ctx, { wrapper: 'withGuard', inner: action, attempt: 1, outcome: 'success', durationMs: now(unsafe) - start });
      return result;
    }

    report(ctx, { wrapper: 'withGuard', inner: action, attempt: 1, outcome: 'skipped', durationMs: now(unsafe) - start });
    return opts.otherwise ? opts.otherwise(clone(snapshot), unsafe, ctx) : data;
  };

  return defineHoa(hoa, { wrapper: 'withGuard', inner, roles: opts.otherwise ? ['guarded', 'otherwise'] : ['guarded'], options: opts }) as Action<D, R | D>;
}
