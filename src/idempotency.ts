import type { Action } from '@codeinkit/flows';
import { defineHoa, innermostAction } from './hoa';
import { jsonClone, nameOf, now, report } from './internal';

/* ---------- store port ---------- */

export interface IdempotencyRecord {
  state: 'in_progress' | 'done';
  /** hash of the request fingerprint, to detect a key reused with a different request */
  fingerprint: string;
  /** JSON-cloned result of the action, set when `state` is `'done'` */
  result?: unknown;
  createdAt: number;
}

type MaybePromise<T> = T | PromiseLike<T>;

/**
 * The store port `withIdempotency` reads from `unsafe[port]`. Every method may be sync or async.
 * `claim` must be an atomic set-if-absent: it returns true only for the call that created the record.
 */
export interface IdempotencyStore {
  claim(key: string, record: IdempotencyRecord, ttlMs: number): MaybePromise<boolean>;
  get(key: string): MaybePromise<IdempotencyRecord | undefined | null>;
  set(key: string, record: IdempotencyRecord, ttlMs: number): MaybePromise<unknown>;
  delete(key: string): MaybePromise<unknown>;
}

export interface IdempotencyOptions<D = any> {
  /** reads the key from the input. Default: `data.idempotencyKey`, else the `idempotency-key` header in `data.headers` */
  key?: (data: Partial<D>) => string | undefined;
  /** when true, a run without a key throws `IdempotencyKeyRequiredError`. Default false */
  required?: boolean;
  /** namespace of the keys. Default: the name of the innermost action */
  scope?: string;
  /** how long a record is kept. Default 24 hours */
  ttlMs?: number;
  /** name of the store on `unsafe`. Default `'idempotency'` */
  port?: string;
  /** the part of the input that identifies the request. Default: `data.body ?? data.input ?? data.detail ?? null` */
  fingerprint?: (data: Partial<D>) => unknown;
}

/* ---------- errors ---------- */

export type IdempotencyErrorCode = 'EIDEMPOTENCY_KEY_REQUIRED' | 'EIDEMPOTENCY_CONFLICT' | 'EIDEMPOTENCY_IN_PROGRESS';

/**
 * Base class of the errors `withIdempotency` throws. Every one carries plain `status`, `code` and
 * `description` fields, so an HTTP layer can answer from them without knowing this package
 * (`@codeinkit/http-trigger` answers `status` with `description` as the body).
 *
 * `description` is safe to show to a client: it never holds the idempotency key, the scope or a
 * stored result. `message` is for logs and does hold the key and the scope.
 */
export class IdempotencyError extends Error {
  /** HTTP status that fits the error: 400, 422 or 409 */
  readonly status: number;
  readonly code: IdempotencyErrorCode;
  /** short, client-safe text. No key, no scope, no stored result */
  readonly description: string;
  readonly scope: string;

  constructor(message: string, fields: { status: number; code: IdempotencyErrorCode; description: string; scope: string }) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'IdempotencyError';
    this.status = fields.status;
    this.code = fields.code;
    this.description = fields.description;
    this.scope = fields.scope;
  }
}

export class IdempotencyKeyRequiredError extends IdempotencyError {
  declare readonly status: 400;
  declare readonly code: 'EIDEMPOTENCY_KEY_REQUIRED';

  constructor(scope: string) {
    super(`an idempotency key is required for ${scope}`, {
      status: 400,
      code: 'EIDEMPOTENCY_KEY_REQUIRED',
      description: 'An Idempotency-Key is required for this request.',
      scope,
    });
    this.name = 'IdempotencyKeyRequiredError';
  }
}

export class IdempotencyConflictError extends IdempotencyError {
  declare readonly status: 422;
  declare readonly code: 'EIDEMPOTENCY_CONFLICT';
  readonly key: string;

  constructor(scope: string, key: string) {
    super(`idempotency key "${key}" was already used for ${scope} with a different request`, {
      status: 422,
      code: 'EIDEMPOTENCY_CONFLICT',
      description: 'This Idempotency-Key was already used with a different request.',
      scope,
    });
    this.name = 'IdempotencyConflictError';
    this.key = key;
  }
}

export class IdempotencyInProgressError extends IdempotencyError {
  declare readonly status: 409;
  declare readonly code: 'EIDEMPOTENCY_IN_PROGRESS';
  readonly key: string;

  constructor(scope: string, key: string) {
    super(`a request with idempotency key "${key}" is still in progress for ${scope}`, {
      status: 409,
      code: 'EIDEMPOTENCY_IN_PROGRESS',
      description: 'A request with this Idempotency-Key is still in progress. Try again later.',
      scope,
    });
    this.name = 'IdempotencyInProgressError';
    this.key = key;
  }
}

const STATUS_BY_CODE: Record<IdempotencyErrorCode, number> = {
  EIDEMPOTENCY_KEY_REQUIRED: 400,
  EIDEMPOTENCY_CONFLICT: 422,
  EIDEMPOTENCY_IN_PROGRESS: 409,
};

/**
 * True for the errors `withIdempotency` throws. Besides `instanceof IdempotencyError` it accepts
 * an error with the same `code`, `status` and a string `description`, so it also works when two
 * copies of this package are installed (where `instanceof` fails).
 */
export function isIdempotencyError(e: unknown): e is IdempotencyError {
  if (e instanceof IdempotencyError) return true;
  if (!(e instanceof Error)) return false;
  const { code, status, description } = e as Partial<IdempotencyError>;
  return (
    typeof code === 'string' &&
    Object.prototype.hasOwnProperty.call(STATUS_BY_CODE, code) &&
    STATUS_BY_CODE[code] === status &&
    typeof description === 'string'
  );
}

/* ---------- key and fingerprint ---------- */

const DAY_MS = 24 * 60 * 60 * 1000;

const asKey = (v: unknown): string | undefined => {
  if (Array.isArray(v)) v = v[0]; // node gives repeated headers as an array
  if (typeof v === 'number') v = String(v);
  return typeof v === 'string' && v !== '' ? v : undefined;
};

function defaultKey(data: any): string | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const direct = asKey(data.idempotencyKey);
  if (direct !== undefined) return direct;

  const headers = data.headers;
  if (!headers || typeof headers !== 'object') return undefined;
  if (typeof headers.get === 'function') return asKey(headers.get('idempotency-key')); // fetch Headers
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() === 'idempotency-key') return asKey(headers[name]);
  }
  return undefined;
}

const defaultFingerprint = (data: any): unknown => (data ? data.body ?? data.input ?? data.detail ?? null : null);

/** JSON with sorted object keys, so equal values give equal text whatever the key order. */
function stableStringify(value: any, ancestors: unknown[] = []): string {
  if (value !== null && typeof value === 'object' && typeof value.toJSON === 'function') value = value.toJSON();
  if (value === null || typeof value !== 'object') {
    const text = JSON.stringify(value);
    return text === undefined ? 'null' : text;
  }
  if (ancestors.indexOf(value) !== -1) throw new TypeError('withIdempotency: the fingerprint value is circular');

  const path = ancestors.concat([value]);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v, path)).join(',')}]`;

  const parts: string[] = [];
  for (const k of Object.keys(value).sort()) {
    const v = value[k];
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue; // same as JSON.stringify
    parts.push(`${JSON.stringify(k)}:${stableStringify(v, path)}`);
  }
  return `{${parts.join(',')}}`;
}

/** FNV-1a (32 bit) over the UTF-16 code units, as 8 hex chars. Not cryptographic. */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    hash = Math.imul(hash ^ (c & 0xff), 0x01000193);
    hash = Math.imul(hash ^ (c >>> 8), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/* ---------- withIdempotency ---------- */

/**
 * Dedupes repeat runs that carry the same Idempotency-Key. The first run claims the key in the
 * store, runs the action and stores its (JSON-cloned) result. A repeat with the same key and the
 * same request fingerprint returns the stored result without running the action. The same key
 * with a different fingerprint throws `IdempotencyConflictError` (422), a repeat while the first
 * run is still going throws `IdempotencyInProgressError` (409). When the action throws, the key
 * is released so a retry can run. Runs without a key are not deduped (or rejected with
 * `IdempotencyKeyRequiredError` (400) when `required` is set).
 */
export function withIdempotency<D = any, R = any>(action: Action<D, R>, opts: IdempotencyOptions<D> = {}): Action<D, R> {
  if (typeof action !== 'function') {
    throw new Error('withIdempotency: action must be a function');
  }
  if (opts.ttlMs !== undefined && (typeof opts.ttlMs !== 'number' || !(opts.ttlMs > 0))) {
    throw new Error('withIdempotency: ttlMs must be a number greater than 0');
  }
  if (opts.port !== undefined && (typeof opts.port !== 'string' || opts.port === '')) {
    throw new Error('withIdempotency: port must be a non-empty string');
  }

  const readKey = opts.key || defaultKey;
  const readFingerprint = opts.fingerprint || defaultFingerprint;
  const scope = opts.scope !== undefined ? opts.scope : nameOf(innermostAction(action as Action));
  const ttlMs = opts.ttlMs === undefined ? DAY_MS : opts.ttlMs;
  const port = opts.port === undefined ? 'idempotency' : opts.port;

  const hoa: Action = async (data, unsafe, ctx) => {
    const start = now(unsafe);
    const fail = (error: unknown): never => {
      report(ctx, { wrapper: 'withIdempotency', inner: action, attempt: 1, outcome: 'error', error, durationMs: now(unsafe) - start });
      throw error;
    };
    const succeed = <T>(result: T): T => {
      report(ctx, { wrapper: 'withIdempotency', inner: action, attempt: 1, outcome: 'success', durationMs: now(unsafe) - start });
      return result;
    };

    const key = asKey(readKey(data));
    if (key === undefined) {
      if (opts.required) return fail(new IdempotencyKeyRequiredError(scope));
      let result: unknown;
      try {
        result = await action(data, unsafe, ctx);
      } catch (error) {
        return fail(error);
      }
      return succeed(result);
    }

    const store = unsafe ? ((unsafe as any)[port] as IdempotencyStore | undefined) : undefined;
    if (!store || typeof store.claim !== 'function' || typeof store.get !== 'function' || typeof store.set !== 'function' || typeof store.delete !== 'function') {
      return fail(new Error(`withIdempotency: no idempotency store on unsafe.${port} (it needs claim, get, set and delete)`));
    }

    const storageKey = `${scope}:${key}`;
    const fingerprint = fnv1a(stableStringify(readFingerprint(data)));
    const pending: IdempotencyRecord = { state: 'in_progress', fingerprint, createdAt: now(unsafe) };

    let existing: IdempotencyRecord | undefined | null;
    try {
      let claimed = await store.claim(storageKey, pending, ttlMs);
      if (!claimed) {
        existing = await store.get(storageKey);
        // the record expired or was released between claim and get: one more try
        if (!existing) claimed = await store.claim(storageKey, pending, ttlMs);
        if (!existing && !claimed) throw new IdempotencyInProgressError(scope, key);
      }
    } catch (error) {
      return fail(error);
    }

    if (existing) {
      if (existing.fingerprint !== fingerprint) return fail(new IdempotencyConflictError(scope, key));
      if (existing.state !== 'done') return fail(new IdempotencyInProgressError(scope, key));
      report(ctx, { wrapper: 'withIdempotency', inner: action, attempt: 1, outcome: 'skipped', durationMs: now(unsafe) - start });
      return jsonClone(existing.result);
    }

    let result: unknown;
    try {
      result = await action(data, unsafe, ctx);
    } catch (error) {
      try {
        await store.delete(storageKey); // release the key so a retry can run
      } catch (e) {
        // the record then stays in progress until its ttl. The action's error matters more
      }
      return fail(error);
    }

    try {
      // The action has run. When storing fails the key is NOT released (that could run it twice):
      // the error is thrown and repeats get "in progress" until the ttl.
      await store.set(storageKey, { state: 'done', fingerprint, result: jsonClone(result), createdAt: now(unsafe) }, ttlMs);
    } catch (error) {
      return fail(error);
    }
    return succeed(result);
  };

  return defineHoa(hoa, { wrapper: 'withIdempotency', inner: [action as Action], options: opts }) as Action<D, R>;
}

/* ---------- in-memory store ---------- */

/**
 * In-memory `IdempotencyStore` with TTL expiry, for tests, browsers and single-process servers.
 * It is not shared between processes: a server with more than one instance needs a shared store
 * (for example a Mongo collection with a unique key and a TTL index, see the README).
 */
export function createMemoryIdempotencyStore(opts: { now?: () => number } = {}): IdempotencyStore {
  const clock = typeof opts.now === 'function' ? opts.now : Date.now;
  const records = new Map<string, { record: IdempotencyRecord; expiresAt: number }>();
  let writes = 0;

  const live = (key: string): IdempotencyRecord | undefined => {
    const entry = records.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= clock()) {
      records.delete(key);
      return undefined;
    }
    return entry.record;
  };

  const write = (key: string, record: IdempotencyRecord, ttlMs: number): void => {
    // every now and then drop the expired records, so keys that are never read again do not pile up
    if (++writes % 256 === 0) {
      const t = clock();
      records.forEach((entry, k) => {
        if (entry.expiresAt <= t) records.delete(k);
      });
    }
    records.set(key, { record: jsonClone(record), expiresAt: clock() + ttlMs });
  };

  return {
    claim(key, record, ttlMs) {
      if (live(key)) return false;
      write(key, record, ttlMs);
      return true;
    },
    get(key) {
      const record = live(key);
      return record ? jsonClone(record) : undefined;
    },
    set(key, record, ttlMs) {
      write(key, record, ttlMs);
    },
    delete(key) {
      records.delete(key);
    },
  };
}
