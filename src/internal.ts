import type { ActionContext, AttemptEvent, FlowsAbortSignal } from '@codeinkit/flows';

/* ---------- helpers shared by the HOAs (not exported from the package) ---------- */

export const jsonClone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

export const cloner = (ctx: ActionContext | undefined): (<T>(v: T) => T) =>
  ctx && typeof ctx.clone === 'function' ? (ctx.clone as <T>(v: T) => T) : jsonClone;

/* duck-typed clock / random on the unsafe object */

export function now(unsafe: any): number {
  return unsafe && unsafe.clock && typeof unsafe.clock.now === 'function' ? unsafe.clock.now() : Date.now();
}

export function random(unsafe: any): number {
  return unsafe && typeof unsafe.random === 'function' ? unsafe.random() : Math.random();
}

export function report(ctx: ActionContext | undefined, ev: AttemptEvent): void {
  if (ctx && typeof ctx.reportAttempt === 'function') ctx.reportAttempt(ev);
}

export const nameOf = (fn: unknown): string => (typeof fn === 'function' && fn.name) || 'anonymous';

export const messageOf = (error: any): string => String((error && error.message) ?? error);

/* ---------- abort signals (structural, the DOM lib is not used) ---------- */

/** A `FlowsAbortSignal` that may also have the listener methods of a real `AbortSignal`. */
export interface AbortSignalLike extends FlowsAbortSignal {
  addEventListener?: (type: 'abort', listener: () => void, options?: { once?: boolean }) => void;
  removeEventListener?: (type: 'abort', listener: () => void) => void;
}

export interface AbortControllerLike {
  readonly signal: AbortSignalLike;
  abort(reason?: unknown): void;
}

/** The signal's abort reason, or an `AbortError` when it has none. */
export function abortReason(signal: FlowsAbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const error = new Error('aborted') as Error & { code: string };
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

/** A new AbortController, or undefined on runtimes that do not have one. */
export function createAbortController(): AbortControllerLike | undefined {
  const Ctor = (globalThis as any).AbortController;
  if (typeof Ctor !== 'function') return undefined;
  try {
    return new Ctor() as AbortControllerLike;
  } catch (e) {
    return undefined;
  }
}

const noop = (): void => undefined;

/**
 * Calls `listener` once when `signal` aborts. Returns a function that removes the listener.
 * A structural signal without `addEventListener` cannot be listened to, then nothing happens.
 */
export function onAbort(signal: AbortSignalLike | undefined, listener: () => void): () => void {
  if (!signal || typeof signal.addEventListener !== 'function') return noop;
  signal.addEventListener('abort', listener, { once: true });
  return () => {
    if (typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', listener);
  };
}

/**
 * Sleeps `ms` (with `unsafe.clock.sleep` when present, else a timer). When `signal` aborts
 * during the sleep it rejects with the abort reason right away and clears its own timer.
 * A signal without `addEventListener` is checked once, after the sleep.
 */
export function sleep(unsafe: any, ms: number, signal?: AbortSignalLike): Promise<void> {
  const custom = unsafe && unsafe.clock && typeof unsafe.clock.sleep === 'function';
  if (!signal) {
    if (custom) return Promise.resolve(unsafe.clock.sleep(ms));
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unlisten = onAbort(signal, () => {
      unlisten(); // for signals that do not honour `once`
      if (timer !== undefined) clearTimeout(timer);
      reject(abortReason(signal));
    });
    const done = (): void => {
      unlisten();
      if (signal.aborted) reject(abortReason(signal));
      else resolve();
    };
    const fail = (error: unknown): void => {
      unlisten();
      reject(error);
    };

    if (custom) {
      try {
        Promise.resolve(unsafe.clock.sleep(ms)).then(done, fail);
      } catch (error) {
        fail(error);
      }
    } else {
      timer = setTimeout(done, ms);
    }
  });
}
