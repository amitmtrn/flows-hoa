import { Flows, SupportedHooks } from '@codeinkit/flows'
import type { Action, ActionContext } from '@codeinkit/flows'
import {
  withIdempotency, withRetry, withTimeout, createMemoryIdempotencyStore, getHoaMeta,
  IdempotencyKeyRequiredError, IdempotencyConflictError, IdempotencyInProgressError,
} from '../src/index'
import type { IdempotencyRecord, IdempotencyStore } from '../src/index'

const makeCtx = (): ActionContext & { events: any[] } => {
  const events: any[] = []
  return {
    flowName: 'f',
    i: 0,
    actionFn: (d: any) => d,
    reportAttempt: (ev: any) => { events.push(ev) },
    clone: (v: unknown) => (v === undefined ? v : JSON.parse(JSON.stringify(v))),
    events,
  }
}

const rejection = (p: unknown): Promise<any> =>
  Promise.resolve(p).then(() => { throw new Error('expected a rejection') }, (e: unknown) => e)

const deferred = <T = any>() => {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** an action that counts its runs and returns a new charge id each time */
const charger = () => {
  let n = 0
  const chargeCard = jest.fn((d: any) => ({ ...d, chargeId: `ch_${++n}` }))
  Object.defineProperty(chargeCard, 'name', { value: 'chargeCard' }) // a jest.fn is named mockConstructor
  return chargeCard
}

/** records the calls to a store, to look at keys and records */
const spyStore = (inner: IdempotencyStore = createMemoryIdempotencyStore()) => {
  const calls: any[][] = []
  const store: IdempotencyStore = {
    claim: (key, record, ttlMs) => { calls.push(['claim', key, record, ttlMs]); return inner.claim(key, record, ttlMs) },
    get: (key) => { calls.push(['get', key]); return inner.get(key) },
    set: (key, record, ttlMs) => { calls.push(['set', key, record, ttlMs]); return inner.set(key, record, ttlMs) },
    delete: (key) => { calls.push(['delete', key]); return inner.delete(key) },
  }
  return { store, calls, names: () => calls.map((c) => c[0]) }
}

describe('withIdempotency', () => {
  it('runs every time when there is no key', async () => {
    const action = charger()
    const wrapped = withIdempotency(action)
    const ctx = makeCtx()
    expect(await wrapped({ body: { a: 1 } }, {}, ctx)).toEqual({ body: { a: 1 }, chargeId: 'ch_1' })
    expect(await wrapped({ body: { a: 1 } }, {}, ctx)).toEqual({ body: { a: 1 }, chargeId: 'ch_2' })
    expect(action).toHaveBeenCalledTimes(2)
    expect(ctx.events.map((e) => e.outcome)).toEqual(['success', 'success'])
  })

  it('passes data, unsafe and ctx through to the action', async () => {
    const action = jest.fn((d: any) => d)
    const data = { idempotencyKey: 'k', body: 1 }
    const unsafe = { idempotency: createMemoryIdempotencyStore() }
    const ctx = makeCtx()
    await withIdempotency(action)(data, unsafe, ctx)
    expect(action.mock.calls[0][0]).toBe(data)
    expect((action.mock.calls[0] as any[])[1]).toBe(unsafe)
    expect((action.mock.calls[0] as any[])[2]).toBe(ctx)
  })

  it('throws a 400 error when the key is required and missing', async () => {
    const action = charger()
    const ctx = makeCtx()
    const error = await rejection(withIdempotency(action, { required: true })({ body: 1 }, { idempotency: createMemoryIdempotencyStore() }, ctx))
    expect(error).toBeInstanceOf(IdempotencyKeyRequiredError)
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ name: 'IdempotencyKeyRequiredError', code: 'EIDEMPOTENCY_KEY_REQUIRED', status: 400 })
    expect(action).not.toHaveBeenCalled()
    expect(ctx.events.map((e) => e.outcome)).toEqual(['error'])
  })

  it('stores the first result and returns it for a repeat without calling the action', async () => {
    const action = charger()
    const wrapped = withIdempotency(action)
    const { store, calls } = spyStore()
    const unsafe = { idempotency: store, clock: { now: () => 1234 } }
    const ctx = makeCtx()

    const first = await wrapped({ idempotencyKey: 'k1', body: { amount: 5 } }, unsafe, ctx)
    expect(first).toEqual({ idempotencyKey: 'k1', body: { amount: 5 }, chargeId: 'ch_1' })

    const second = await wrapped({ idempotencyKey: 'k1', body: { amount: 5 } }, unsafe, ctx)
    expect(second).toEqual(first)
    expect(second).not.toBe(first)
    expect(action).toHaveBeenCalledTimes(1)
    expect(ctx.events.map((e) => [e.wrapper, e.inner, e.outcome])).toEqual([
      ['withIdempotency', action, 'success'],
      ['withIdempotency', action, 'skipped'],
    ])

    // claim with an in_progress record, then set a done record, under `${scope}:${key}`
    expect(calls[0]).toEqual(['claim', 'chargeCard:k1', { state: 'in_progress', fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/), createdAt: 1234 }, 24 * 60 * 60 * 1000])
    expect(calls[1]).toEqual(['set', 'chargeCard:k1', { state: 'done', fingerprint: calls[0][2].fingerprint, result: first, createdAt: 1234 }, 24 * 60 * 60 * 1000])
  })

  it('returns a fresh clone of the stored result on every repeat', async () => {
    const wrapped = withIdempotency((d: any) => ({ list: [1, 2], key: d.idempotencyKey }))
    const unsafe = { idempotency: createMemoryIdempotencyStore() }
    const first = await wrapped({ idempotencyKey: 'k' }, unsafe)
    first.list.push(3) // must not reach the store
    const second = await wrapped({ idempotencyKey: 'k' }, unsafe)
    expect(second).toEqual({ list: [1, 2], key: 'k' })
    second.list.push(4)
    expect(await wrapped({ idempotencyKey: 'k' }, unsafe)).toEqual({ list: [1, 2], key: 'k' })
  })

  it('throws 422 when the same key comes with a different body', async () => {
    const action = charger()
    const wrapped = withIdempotency(action)
    const unsafe = { idempotency: createMemoryIdempotencyStore() }
    const ctx = makeCtx()
    await wrapped({ idempotencyKey: 'k1', body: { amount: 5 } }, unsafe, ctx)
    const error = await rejection(wrapped({ idempotencyKey: 'k1', body: { amount: 6 } }, unsafe, ctx))
    expect(error).toBeInstanceOf(IdempotencyConflictError)
    expect(error).toMatchObject({ name: 'IdempotencyConflictError', code: 'EIDEMPOTENCY_CONFLICT', status: 422, key: 'k1', scope: 'chargeCard' })
    expect(action).toHaveBeenCalledTimes(1)
    expect(ctx.events.map((e) => e.outcome)).toEqual(['success', 'error'])
  })

  it('throws 409 for a second call while the first is still in progress', async () => {
    const gate = deferred()
    const action = jest.fn(async (d: any) => { await gate.promise; return { ...d, done: true } })
    const wrapped = withIdempotency(action, { scope: 'pay' })
    const unsafe = { idempotency: createMemoryIdempotencyStore() }

    const first = wrapped({ idempotencyKey: 'k1', body: 1 }, unsafe)
    const error = await rejection(wrapped({ idempotencyKey: 'k1', body: 1 }, unsafe))
    expect(error).toBeInstanceOf(IdempotencyInProgressError)
    expect(error).toMatchObject({ name: 'IdempotencyInProgressError', code: 'EIDEMPOTENCY_IN_PROGRESS', status: 409 })

    // a different body with the same key is a conflict even while in progress
    expect(await rejection(wrapped({ idempotencyKey: 'k1', body: 2 }, unsafe))).toBeInstanceOf(IdempotencyConflictError)

    gate.resolve(undefined)
    expect(await first).toEqual({ idempotencyKey: 'k1', body: 1, done: true })
    expect(await wrapped({ idempotencyKey: 'k1', body: 1 }, unsafe)).toEqual({ idempotencyKey: 'k1', body: 1, done: true })
    expect(action).toHaveBeenCalledTimes(1)
  })

  it('deletes the key when the action fails, so a retry runs', async () => {
    let n = 0
    const err = new Error('declined')
    const action = jest.fn((d: any) => { if (++n === 1) throw err; return { ...d, ok: n } })
    const wrapped = withIdempotency(action, { scope: 's' })
    const { store, names } = spyStore()
    const ctx = makeCtx()

    await expect(wrapped({ idempotencyKey: 'k', body: 1 }, { idempotency: store }, ctx)).rejects.toBe(err)
    expect(names()).toEqual(['claim', 'delete'])
    expect(await store.get('s:k')).toBeUndefined()

    expect(await wrapped({ idempotencyKey: 'k', body: 1 }, { idempotency: store }, ctx)).toMatchObject({ ok: 2 })
    expect(action).toHaveBeenCalledTimes(2)
    expect(ctx.events.map((e) => e.outcome)).toEqual(['error', 'success'])
  })

  it('rethrows the action error even when releasing the key fails', async () => {
    const err = new Error('declined')
    const store = { ...createMemoryIdempotencyStore(), delete: () => { throw new Error('store down') } }
    await expect(withIdempotency(() => { throw err })({ idempotencyKey: 'k' }, { idempotency: store })).rejects.toBe(err)
  })

  it('keeps the key claimed when storing the result fails (the action must not run twice)', async () => {
    const action = charger()
    const wrapped = withIdempotency(action)
    const base = createMemoryIdempotencyStore()
    const store = { ...base, set: () => { throw new Error('store down') } }
    await expect(wrapped({ idempotencyKey: 'k' }, { idempotency: store })).rejects.toThrow('store down')
    expect(await rejection(wrapped({ idempotencyKey: 'k' }, { idempotency: store }))).toBeInstanceOf(IdempotencyInProgressError)
    expect(action).toHaveBeenCalledTimes(1)
  })

  it('reads the key from the idempotency-key header, case-insensitively', async () => {
    const action = charger()
    const wrapped = withIdempotency(action)
    const unsafe = { idempotency: createMemoryIdempotencyStore() }
    const a = await wrapped({ headers: { 'Idempotency-Key': 'abc' }, body: { x: 1 } }, unsafe)
    const b = await wrapped({ headers: { 'idempotency-key': 'abc' }, body: { x: 1 } }, unsafe)
    const c = await wrapped({ headers: { 'IDEMPOTENCY-KEY': ['abc'] }, body: { x: 1 } }, unsafe)
    expect(action).toHaveBeenCalledTimes(1)
    expect(b.chargeId).toBe(a.chargeId)
    expect(c.chargeId).toBe(a.chargeId)

    // data.idempotencyKey wins over the header
    await wrapped({ idempotencyKey: 'other', headers: { 'idempotency-key': 'abc' }, body: { x: 1 } }, unsafe)
    expect(action).toHaveBeenCalledTimes(2)

    // an empty header is no key
    await wrapped({ headers: { 'idempotency-key': '' }, body: { x: 1 } }, unsafe)
    await wrapped({ headers: { 'idempotency-key': '' }, body: { x: 1 } }, unsafe)
    expect(action).toHaveBeenCalledTimes(4)
  })

  it('supports a custom key, scope, port, ttl and fingerprint', async () => {
    const action = charger()
    const { store, calls } = spyStore()
    const wrapped = withIdempotency(action, {
      key: (d: any) => d.meta && d.meta.requestId,
      scope: 'payments',
      port: 'dedupe',
      ttlMs: 5000,
      fingerprint: (d: any) => d.amount,
    })
    const unsafe = { dedupe: store }

    const first = await wrapped({ meta: { requestId: 'r1' }, amount: 5, noise: 1 }, unsafe)
    expect(calls[0].slice(0, 2)).toEqual(['claim', 'payments:r1'])
    expect(calls[0][3]).toBe(5000)
    expect(calls[1][3]).toBe(5000)

    // `noise` is not part of the fingerprint
    expect(await wrapped({ meta: { requestId: 'r1' }, amount: 5, noise: 2 }, unsafe)).toEqual(first)
    expect(await rejection(wrapped({ meta: { requestId: 'r1' }, amount: 6 }, unsafe))).toBeInstanceOf(IdempotencyConflictError)
    expect(action).toHaveBeenCalledTimes(1)

    // no key from the custom reader -> not deduped
    await wrapped({ amount: 5 }, unsafe)
    expect(action).toHaveBeenCalledTimes(2)
  })

  it('uses the innermost action name as the default scope and keeps scopes apart', async () => {
    function chargeCard(d: any) { return { ...d, by: 'charge' } }
    function refundCard(d: any) { return { ...d, by: 'refund' } }
    const { store, calls } = spyStore()
    const unsafe = { idempotency: store }
    const a = await withIdempotency(withTimeout(chargeCard, { ms: 1000 }))({ idempotencyKey: 'k' }, unsafe)
    const b = await withIdempotency(refundCard)({ idempotencyKey: 'k' }, unsafe)
    expect(a.by).toBe('charge')
    expect(b.by).toBe('refund')
    expect(calls.filter((c) => c[0] === 'claim').map((c) => c[1])).toEqual(['chargeCard:k', 'refundCard:k'])
  })

  it('uses body, then input, then detail as the default fingerprint', async () => {
    const action = charger()
    const wrapped = withIdempotency(action, { scope: 's' })
    const unsafe = { idempotency: createMemoryIdempotencyStore() }
    await wrapped({ idempotencyKey: 'a', input: { v: 1 } }, unsafe)
    expect(await rejection(wrapped({ idempotencyKey: 'a', input: { v: 2 } }, unsafe))).toBeInstanceOf(IdempotencyConflictError)
    await wrapped({ idempotencyKey: 'b', detail: { v: 1 } }, unsafe)
    expect(await rejection(wrapped({ idempotencyKey: 'b', detail: { v: 2 } }, unsafe))).toBeInstanceOf(IdempotencyConflictError)
    // nothing to fingerprint: the key alone decides
    await wrapped({ idempotencyKey: 'c', other: 1 }, unsafe)
    await wrapped({ idempotencyKey: 'c', other: 2 }, unsafe)
    expect(action).toHaveBeenCalledTimes(3)
  })

  it('computes a stable fingerprint that does not depend on key order', async () => {
    const action = charger()
    const { store, calls } = spyStore()
    const wrapped = withIdempotency(action, { scope: 's' })
    const unsafe = { idempotency: store }

    const first = await wrapped({ idempotencyKey: 'k', body: { a: 1, b: { c: [1, { x: 1, y: 2 }], d: 'é' }, skip: undefined } }, unsafe)
    const second = await wrapped({ idempotencyKey: 'k', body: { b: { d: 'é', c: [1, { y: 2, x: 1 }] }, a: 1 } }, unsafe)
    expect(second.chargeId).toBe(first.chargeId)
    expect(action).toHaveBeenCalledTimes(1)

    // array order does matter
    expect(await rejection(wrapped({ idempotencyKey: 'k', body: { a: 1, b: { c: [{ x: 1, y: 2 }, 1], d: 'é' } } }, unsafe))).toBeInstanceOf(IdempotencyConflictError)

    // different values give different hashes
    const fp = async (body: unknown, key: string) => {
      await wrapped({ idempotencyKey: key, body }, unsafe)
      return calls.filter((c) => c[0] === 'claim' && c[1] === `s:${key}`)[0][2].fingerprint as string
    }
    const prints = [await fp({ a: 1 }, 'f1'), await fp({ a: 2 }, 'f2'), await fp({ a: '1' }, 'f3'), await fp('日本', 'f4'), await fp('日本語', 'f5')]
    expect(new Set(prints).size).toBe(prints.length)
    expect(await fp({ a: 1 }, 'f6')).toBe(prints[0])
  })

  it('works with async store methods', async () => {
    const mem = createMemoryIdempotencyStore()
    const later = <T>(v: T): Promise<T> => new Promise((r) => setTimeout(() => r(v), 1))
    const store: IdempotencyStore = {
      claim: (k, r, t) => later(mem.claim(k, r, t) as boolean),
      get: (k) => later(mem.get(k) as IdempotencyRecord | undefined),
      set: (k, r, t) => later(mem.set(k, r, t)),
      delete: (k) => later(mem.delete(k)),
    }
    const action = charger()
    const wrapped = withIdempotency(action)
    const unsafe = { idempotency: store }
    const first = await wrapped({ idempotencyKey: 'k', body: 1 }, unsafe)
    expect(await wrapped({ idempotencyKey: 'k', body: 1 }, unsafe)).toEqual(first)
    expect(await rejection(wrapped({ idempotencyKey: 'k', body: 2 }, unsafe))).toBeInstanceOf(IdempotencyConflictError)
    expect(action).toHaveBeenCalledTimes(1)
  })

  it('claims again when the record vanished between claim and get, else reports in progress', async () => {
    const action = charger()
    const wrapped = withIdempotency(action, { scope: 's' })

    let claims = 0
    const vanishing: IdempotencyStore = { claim: () => ++claims > 1, get: () => undefined, set: () => undefined, delete: () => undefined }
    expect(await wrapped({ idempotencyKey: 'k' }, { idempotency: vanishing })).toMatchObject({ chargeId: 'ch_1' })
    expect(claims).toBe(2)

    claims = 0
    const stuck: IdempotencyStore = { claim: () => { claims++; return false }, get: () => null, set: () => undefined, delete: () => undefined }
    expect(await rejection(wrapped({ idempotencyKey: 'k' }, { idempotency: stuck }))).toBeInstanceOf(IdempotencyInProgressError)
    expect(claims).toBe(2)
    expect(action).toHaveBeenCalledTimes(1)
  })

  it('throws a clear error naming the port when the store is missing', async () => {
    const action = charger()
    await expect(withIdempotency(action)({ idempotencyKey: 'k' }, {})).rejects.toThrow(/unsafe\.idempotency/)
    await expect(withIdempotency(action, { port: 'dedupe' })({ idempotencyKey: 'k' }, { idempotency: createMemoryIdempotencyStore() })).rejects.toThrow(/unsafe\.dedupe/)
    await expect(withIdempotency(action)({ idempotencyKey: 'k' }, { idempotency: { get: () => undefined } })).rejects.toThrow(/unsafe\.idempotency/)
    await expect(withIdempotency(action)({ idempotencyKey: 'k' }, undefined)).rejects.toThrow(/unsafe\.idempotency/)
    expect(action).not.toHaveBeenCalled()
  })

  it('validates options at factory time', () => {
    const a: Action = (d) => d
    expect(() => withIdempotency(undefined as any)).toThrow(/action/)
    expect(() => withIdempotency(a, { ttlMs: 0 })).toThrow(/ttlMs/)
    expect(() => withIdempotency(a, { port: '' })).toThrow(/port/)
    expect(() => withIdempotency(a, {})).not.toThrow()
  })

  it('exposes HOA meta and a name', () => {
    function chargeCard(d: any) { return d }
    const opts = { scope: 'pay' }
    const wrapped = withIdempotency(chargeCard, opts)
    expect(wrapped.name).toBe('withIdempotency(chargeCard)')
    expect(getHoaMeta(wrapped)).toMatchObject({ wrapper: 'withIdempotency', inner: [chargeCard], options: opts })
    const retried = withRetry(wrapped, { maxAttempts: 2, idempotent: 'via-key' })
    expect(retried.name).toBe('withRetry(withIdempotency(chargeCard))')
  })

  it("works wrapped by withRetry with idempotent: 'via-key'", async () => {
    let n = 0
    const action = jest.fn((d: any) => { if (++n === 1) throw new Error('flaky'); return { ...d, chargeId: `ch_${n}` } })
    const wrapped = withRetry(withIdempotency(action, { scope: 'pay' }), { maxAttempts: 3, idempotent: 'via-key' })
    const unsafe = { idempotency: createMemoryIdempotencyStore(), clock: { sleep: async () => undefined, now: () => 0 }, random: () => 0 }

    const first = await wrapped({ idempotencyKey: 'k', body: { amount: 5 } }, unsafe)
    expect(first.chargeId).toBe('ch_2')
    expect(action).toHaveBeenCalledTimes(2)

    // the whole retried step is now deduped
    expect(await wrapped({ idempotencyKey: 'k', body: { amount: 5 } }, unsafe)).toEqual(first)
    expect(action).toHaveBeenCalledTimes(2)
  })

  it('dedupes inside a real Flows run and reports skipped', async () => {
    const action = charger()
    const store = createMemoryIdempotencyStore()
    const flows = new Flows()
    flows.register('checkout', [withIdempotency(action), (d: any) => ({ ...d, after: true })])
    const outcomes: string[] = []
    flows.hook(SupportedHooks.ACTION_ATTEMPT, (e) => outcomes.push(`${e.wrapper}:${e.outcome}`))

    const input = { headers: { 'Idempotency-Key': 'req-1' }, body: { amount: 5 } }
    const first: any = await flows.execute<any>('checkout', input, { idempotency: store })
    const second: any = await flows.execute<any>('checkout', input, { idempotency: store })
    expect(first).toMatchObject({ chargeId: 'ch_1', after: true })
    expect(second).toEqual(first)
    expect(action).toHaveBeenCalledTimes(1)
    expect(outcomes).toEqual(['withIdempotency:success', 'withIdempotency:skipped'])

    await expect(flows.execute<any>('checkout', { ...input, body: { amount: 9 } }, { idempotency: store })).rejects.toMatchObject({ status: 422 })
  })

  it('finds the store among Flows ports', async () => {
    const action = charger()
    const flows = new Flows({ ports: { idempotency: createMemoryIdempotencyStore() } })
    flows.register('f', [withIdempotency(action)])
    const first: any = await flows.execute<any>('f', { idempotencyKey: 'k' })
    const second: any = await flows.execute<any>('f', { idempotencyKey: 'k' })
    expect(second).toEqual(first)
    expect(action).toHaveBeenCalledTimes(1)
  })
})

describe('createMemoryIdempotencyStore', () => {
  const record = (state: IdempotencyRecord['state'], result?: unknown): IdempotencyRecord => ({ state, fingerprint: 'f', result, createdAt: 0 })

  it('claims a key once', () => {
    const store = createMemoryIdempotencyStore()
    expect(store.claim('k', record('in_progress'), 1000)).toBe(true)
    expect(store.claim('k', record('in_progress'), 1000)).toBe(false)
    expect(store.get('k')).toEqual({ state: 'in_progress', fingerprint: 'f', createdAt: 0 })
    store.set('k', record('done', { a: 1 }), 1000)
    expect(store.get('k')).toEqual({ state: 'done', fingerprint: 'f', result: { a: 1 }, createdAt: 0 })
    store.delete('k')
    expect(store.get('k')).toBeUndefined()
    expect(store.claim('k', record('in_progress'), 1000)).toBe(true)
  })

  it('expires records after their ttl, using the injected now', () => {
    let t = 1000
    const store = createMemoryIdempotencyStore({ now: () => t })
    expect(store.claim('k', record('in_progress'), 500)).toBe(true)
    t = 1499
    expect(store.get('k')).toBeDefined()
    expect(store.claim('k', record('in_progress'), 500)).toBe(false)
    t = 1500
    expect(store.get('k')).toBeUndefined()
    expect(store.claim('k', record('in_progress'), 500)).toBe(true)

    // set restarts the ttl
    t = 1900
    store.set('k', record('done', 1), 500)
    t = 2399
    expect(store.get('k')).toMatchObject({ state: 'done' })
    t = 2400
    expect(store.get('k')).toBeUndefined()
  })

  it('does not share object references with its callers', () => {
    const store = createMemoryIdempotencyStore()
    const result = { list: [1] }
    store.set('k', record('done', result), 1000)
    result.list.push(2)
    const read: any = store.get('k')
    read.result.list.push(3)
    expect(store.get('k')).toMatchObject({ result: { list: [1] } })
  })

  it('lets the action run again after the ttl', async () => {
    let t = 0
    const store = createMemoryIdempotencyStore({ now: () => t })
    let n = 0
    const action = jest.fn((d: any) => ({ ...d, n: ++n }))
    const wrapped = withIdempotency(action, { ttlMs: 1000 })
    expect(await wrapped({ idempotencyKey: 'k' }, { idempotency: store })).toMatchObject({ n: 1 })
    t = 999
    expect(await wrapped({ idempotencyKey: 'k' }, { idempotency: store })).toMatchObject({ n: 1 })
    t = 1000
    expect(await wrapped({ idempotencyKey: 'k' }, { idempotency: store })).toMatchObject({ n: 2 })
  })
})
