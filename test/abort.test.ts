import { Flows, SupportedHooks } from '@codeinkit/flows'
import type { Action, ActionContext } from '@codeinkit/flows'
import { withRetry, withTimeout, ActionTimeoutError } from '../src/index'

const makeCtx = (signal?: any): ActionContext & { events: any[] } => {
  const events: any[] = []
  return {
    flowName: 'f',
    i: 0,
    actionFn: (d: any) => d,
    reportAttempt: (ev: any) => { events.push(ev) },
    clone: (v: unknown) => (v === undefined ? v : JSON.parse(JSON.stringify(v))),
    signal,
    runId: 'run-1',
    events,
  }
}

/** a signal that counts its listeners, to prove nothing is left behind */
const countingSignal = () => {
  const listeners = new Set<() => void>()
  const signal = {
    aborted: false,
    reason: undefined as unknown,
    added: 0,
    removed: 0,
    addEventListener(_type: string, fn: () => void) { signal.added++; listeners.add(fn) },
    removeEventListener(_type: string, fn: () => void) { if (listeners.delete(fn)) signal.removed++ },
    abort(reason: unknown) {
      signal.aborted = true
      signal.reason = reason
      Array.from(listeners).forEach((fn) => fn())
    },
    active: () => listeners.size,
  }
  return signal
}

const fakeClock = () => {
  const sleeps: number[] = []
  return { sleeps, clock: { sleep: async (ms: number) => { sleeps.push(ms) }, now: () => 0 }, random: () => 0.5 }
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))
const never = () => new Promise<any>(() => {})
const rejection = (p: unknown): Promise<any> =>
  Promise.resolve(p).then(() => { throw new Error('expected a rejection') }, (e: unknown) => e)

// @types/node 12 does not know AbortController, the runtime does
declare const AbortController: any

describe('withTimeout cancellation', () => {
  it('aborts the child signal with the ActionTimeoutError on timeout', async () => {
    let seen: any
    const slow: Action = function slow(_d, _u, ctx) { seen = ctx!.signal; return never() }
    const ctx = makeCtx(new AbortController().signal)
    const p = withTimeout(slow, { ms: 10 })({}, {}, ctx)
    await tick()
    expect(seen).not.toBe(ctx.signal)
    expect(seen.aborted).toBe(false)
    const error = await rejection(p)
    expect(error).toBeInstanceOf(ActionTimeoutError)
    expect(error).toMatchObject({ code: 'ETIMEOUT', action: 'slow', ms: 10 })
    expect(seen.aborted).toBe(true)
    expect(seen.reason).toBe(error)
    expect(ctx.signal!.aborted).toBe(false) // the parent is left alone
    expect(ctx.events.map((e) => e.outcome)).toEqual(['timeout'])
  })

  it('gives the inner action a child signal even when ctx has no signal', async () => {
    let seen: any
    const ctx = makeCtx()
    const p = withTimeout((_d, _u, c) => { seen = c; return never() }, { ms: 10 })({}, {}, ctx)
    await expect(p).rejects.toBeInstanceOf(ActionTimeoutError)
    expect(seen).toMatchObject({ flowName: 'f', i: 0, runId: 'run-1' })
    expect(seen.reportAttempt).toBe(ctx.reportAttempt)
    expect(seen.signal.aborted).toBe(true)
  })

  it('does not abort the child when the action finishes in time', async () => {
    let seen: any
    const res = await withTimeout((d, _u, c) => { seen = c!.signal; return { ...d, ok: 1 } }, { ms: 1000 })({ a: 1 }, {}, makeCtx())
    expect(res).toEqual({ a: 1, ok: 1 })
    expect(seen.aborted).toBe(false)
  })

  it('rejects with the parent reason without calling the action when the parent is already aborted', async () => {
    const reason = new Error('user left')
    const controller = new AbortController()
    controller.abort(reason)
    const action = jest.fn((d: any) => d)
    const ctx = makeCtx(controller.signal)
    await expect(withTimeout(action, { ms: 50 })({}, {}, ctx)).rejects.toBe(reason)
    expect(action).not.toHaveBeenCalled()
    expect(ctx.events).toHaveLength(1)
    expect(ctx.events[0]).toMatchObject({ wrapper: 'withTimeout', outcome: 'error', error: reason })
  })

  it('throws an AbortError when an aborted structural signal has no reason', async () => {
    const action = jest.fn((d: any) => d)
    const error = await rejection(withTimeout(action, { ms: 50 })({}, {}, makeCtx({ aborted: true })))
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('AbortError')
    expect(action).not.toHaveBeenCalled()
  })

  it('rejects promptly with the parent reason when the parent aborts mid-run, and aborts the child', async () => {
    const reason = new Error('cancelled')
    const controller = new AbortController()
    let seen: any
    const ctx = makeCtx(controller.signal)
    const started = Date.now()
    const p = withTimeout((_d, _u, c) => { seen = c!.signal; return never() }, { ms: 5000 })({}, {}, ctx)
    setTimeout(() => controller.abort(reason), 10)
    await expect(p).rejects.toBe(reason)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(seen.aborted).toBe(true)
    expect(seen.reason).toBe(reason)
    expect(ctx.events.map((e) => [e.outcome, e.error])).toEqual([['error', reason]])
  })

  it('removes the parent listener and the timer after success, error, timeout and abort', async () => {
    jest.useFakeTimers()
    try {
      const signal = countingSignal()
      const ctx = makeCtx(signal)

      await withTimeout((d) => d, { ms: 1000 })({}, {}, ctx)
      expect([signal.added, signal.removed, signal.active()]).toEqual([1, 1, 0])
      expect(jest.getTimerCount()).toBe(0)

      await expect(withTimeout(() => { throw new Error('x') }, { ms: 1000 })({}, {}, ctx)).rejects.toThrow('x')
      expect([signal.added, signal.removed, signal.active()]).toEqual([2, 2, 0])
      expect(jest.getTimerCount()).toBe(0)

      const timedOut = withTimeout(never, { ms: 1000 })({}, {}, ctx)
      const caught = rejection(timedOut)
      await jest.advanceTimersByTimeAsync(1000)
      expect(await caught).toBeInstanceOf(ActionTimeoutError)
      expect([signal.added, signal.removed, signal.active()]).toEqual([3, 3, 0])
      expect(jest.getTimerCount()).toBe(0)

      const aborted = rejection(withTimeout(never, { ms: 1000 })({}, {}, ctx))
      await jest.advanceTimersByTimeAsync(1)
      signal.abort('stop')
      expect(await aborted).toBe('stop')
      expect(signal.active()).toBe(0)
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })

  it('checks a structural signal without addEventListener only before the call', async () => {
    const signal = { aborted: false }
    const res = await withTimeout(async (d) => { signal.aborted = true; return { ...d, ok: 1 } }, { ms: 1000 })({}, {}, makeCtx(signal))
    expect(res).toEqual({ ok: 1 })
  })

  it('ignores a late rejection after the timeout (no unhandled rejection)', async () => {
    const unhandled = jest.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const late: Action = () => new Promise((_, reject) => setTimeout(() => reject(new Error('late')), 20))
      await expect(withTimeout(late, { ms: 5 })({}, {}, makeCtx())).rejects.toBeInstanceOf(ActionTimeoutError)
      await tick(40)
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.removeListener('unhandledRejection', unhandled)
    }
  })

  it('ignores a late rejection after a parent abort', async () => {
    const unhandled = jest.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const controller = new AbortController()
      const fetchLike: Action = (_d, _u, c: any) =>
        new Promise((_, reject) => c.signal.addEventListener('abort', () => setTimeout(() => reject(c.signal.reason), 5)))
      const p = withTimeout(fetchLike, { ms: 5000 })({}, {}, makeCtx(controller.signal))
      controller.abort(new Error('bye'))
      await expect(p).rejects.toThrow('bye')
      await tick(20)
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.removeListener('unhandledRejection', unhandled)
    }
  })

  it('keeps the old behaviour without a ctx', async () => {
    const action = jest.fn((d: any) => ({ ...d, ok: 1 }))
    expect(await withTimeout(action, { ms: 100 })({ a: 1 }, { u: 1 })).toEqual({ a: 1, ok: 1 })
    expect(action).toHaveBeenCalledWith({ a: 1 }, { u: 1 }, undefined)
    await expect(withTimeout(never, { ms: 5 })({}, {})).rejects.toBeInstanceOf(ActionTimeoutError)
  })

  it('keeps the old behaviour when there is no AbortController global', async () => {
    const original = (globalThis as any).AbortController
    delete (globalThis as any).AbortController
    try {
      expect((globalThis as any).AbortController).toBeUndefined()
      const ctx = makeCtx()
      let seen: any
      const res = await withTimeout((d, _u, c) => { seen = c; return { ...d, ok: 1 } }, { ms: 100 })({}, {}, ctx)
      expect(res).toEqual({ ok: 1 })
      expect(seen).toBe(ctx) // unchanged, no child signal
      await expect(withTimeout(never, { ms: 5 })({}, {}, ctx)).rejects.toBeInstanceOf(ActionTimeoutError)
      expect(ctx.events.map((e) => e.outcome)).toEqual(['success', 'timeout'])

      // a parent abort still stops the wait, there is just no child to abort
      const signal = countingSignal()
      const p = withTimeout(never, { ms: 5000 })({}, {}, makeCtx(signal))
      await tick()
      signal.abort('stop')
      await expect(p).rejects.toBe('stop')
      expect(signal.active()).toBe(0)
    } finally {
      (globalThis as any).AbortController = original
    }
  })

  it('reports an outer timeout as an error in a nested withTimeout', async () => {
    const outcomes: string[] = []
    const flows = new Flows()
    flows.register('f', [withTimeout(withTimeout(never, { ms: 5000 }), { ms: 10 })])
    flows.hook(SupportedHooks.ACTION_ATTEMPT, (e) => outcomes.push(`${e.inner.name}:${e.outcome}`))
    await expect(flows.execute('f', {})).rejects.toBeInstanceOf(ActionTimeoutError)
    await tick()
    expect(outcomes.sort()).toEqual(['never:error', 'withTimeout(never):timeout'])
  })
})

describe('withRetry abort awareness', () => {
  it('makes no attempt when the signal is already aborted', async () => {
    const reason = new Error('gone')
    const controller = new AbortController()
    controller.abort(reason)
    const action = jest.fn((d: any) => d)
    const ctx = makeCtx(controller.signal)
    await expect(withRetry(action, { maxAttempts: 3, idempotent: true })({}, fakeClock(), ctx)).rejects.toBe(reason)
    expect(action).not.toHaveBeenCalled()
    expect(ctx.events).toEqual([])
  })

  it('throws an AbortError when the aborted signal has no reason', async () => {
    const error = await rejection(withRetry((d) => d, { maxAttempts: 3, idempotent: true })({}, fakeClock(), makeCtx({ aborted: true })))
    expect(error.name).toBe('AbortError')
  })

  it('does not retry after an abort during attempt 1, even when retryOn allows it', async () => {
    const controller = new AbortController()
    const err = new Error('failed while aborting')
    const action = jest.fn(() => { controller.abort(new Error('stop')); throw err })
    const retryOn = jest.fn(() => true)
    const fc = fakeClock()
    await expect(withRetry(action, { maxAttempts: 5, idempotent: true, retryOn })({}, fc, makeCtx(controller.signal))).rejects.toBe(err)
    expect(action).toHaveBeenCalledTimes(1)
    expect(retryOn).not.toHaveBeenCalled()
    expect(fc.sleeps).toEqual([])
  })

  it('stops a default backoff sleep on abort and clears its timer', async () => {
    jest.useFakeTimers()
    try {
      const controller = new AbortController()
      const reason = new Error('stop')
      const action = jest.fn(() => { throw new Error('boom') })
      const p = withRetry(action, { maxAttempts: 3, idempotent: true, backoffMs: 60000, jitter: false })({}, {}, makeCtx(controller.signal))
      const caught = rejection(p)
      await jest.advanceTimersByTimeAsync(10)
      expect(action).toHaveBeenCalledTimes(1)
      expect(jest.getTimerCount()).toBe(1) // sleeping
      controller.abort(reason)
      expect(await caught).toBe(reason)
      expect(jest.getTimerCount()).toBe(0)
      await jest.advanceTimersByTimeAsync(120000)
      expect(action).toHaveBeenCalledTimes(1)
    } finally {
      jest.useRealTimers()
    }
  })

  it('stops an injected clock sleep on abort', async () => {
    const signal = countingSignal()
    const action = jest.fn(() => { throw new Error('boom') })
    const unsafe = { clock: { sleep: () => never(), now: () => 0 }, random: () => 0.5 }
    const p = withRetry(action, { maxAttempts: 3, idempotent: true })({}, unsafe, makeCtx(signal))
    await tick()
    expect(signal.active()).toBe(1)
    signal.abort('stop')
    await expect(p).rejects.toBe('stop')
    expect(action).toHaveBeenCalledTimes(1)
    expect(signal.active()).toBe(0)
  })

  it('removes the sleep listener when the sleep ends normally', async () => {
    const signal = countingSignal()
    let n = 0
    const fc = fakeClock()
    const res = await withRetry((d) => { if (++n < 3) throw new Error('x'); return { ...d, ok: 1 } }, { maxAttempts: 3, idempotent: true })({}, fc, makeCtx(signal))
    expect(res).toEqual({ ok: 1 })
    expect(fc.sleeps).toEqual([50, 100])
    expect([signal.added, signal.removed, signal.active()]).toEqual([2, 2, 0])
  })

  it('checks a signal without addEventListener after the sleep', async () => {
    const signal: { aborted: boolean; reason?: unknown } = { aborted: false }
    const action = jest.fn(() => { throw new Error('boom') })
    const unsafe = { clock: { sleep: async () => { signal.aborted = true; signal.reason = 'late stop' }, now: () => 0 } }
    await expect(withRetry(action, { maxAttempts: 3, idempotent: true })({}, unsafe, makeCtx(signal))).rejects.toBe('late stop')
    expect(action).toHaveBeenCalledTimes(1)
  })

  it('still retries a timeout of an inner withTimeout while the parent is fine', async () => {
    const controller = new AbortController()
    const signals: any[] = []
    let n = 0
    const action: Action = function sometimesSlow(d, _u, ctx) {
      signals.push(ctx!.signal)
      return ++n === 1 ? never() : { ...d, ok: n }
    }
    const ctx = makeCtx(controller.signal)
    const res = await withRetry(withTimeout(action, { ms: 10 }), { maxAttempts: 3, idempotent: true })({}, fakeClock(), ctx)
    expect(res).toEqual({ ok: 2 })
    expect(signals[0].aborted).toBe(true)
    expect(signals[0].reason).toBeInstanceOf(ActionTimeoutError)
    expect(signals[1].aborted).toBe(false)
    expect(controller.signal.aborted).toBe(false)
    expect(ctx.events.map((e) => `${e.wrapper}:${e.outcome}`)).toEqual([
      'withTimeout:timeout', 'withRetry:error', 'withTimeout:success', 'withRetry:success',
    ])
  })
})

describe('cancellation inside a real Flows run', () => {
  it('aborting the controller cancels the in-flight action and rejects the flow', async () => {
    const controller = new AbortController()
    const reason = new Error('navigated away')
    let fetchAborted = false
    const fetchLike = jest.fn((_d: any, _u: unknown, ctx?: ActionContext) =>
      new Promise<any>((_, reject) => {
        const signal: any = ctx!.signal
        signal.addEventListener('abort', () => { fetchAborted = true; reject(signal.reason) })
      }))
    const after = jest.fn((d: any) => d)

    const flows = new Flows()
    flows.register('load', [
      withRetry(withTimeout(fetchLike, { ms: 5000 }), { maxAttempts: 3, idempotent: true, backoffMs: 5000, jitter: false }),
      after,
    ])
    const outcomes: string[] = []
    flows.hook(SupportedHooks.ACTION_ATTEMPT, (e) => outcomes.push(`${e.wrapper}:${e.outcome}`))

    const started = Date.now()
    const p = flows.execute('load', {}, {}, { signal: controller.signal })
    setTimeout(() => controller.abort(reason), 10)
    await expect(p).rejects.toBe(reason)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(fetchAborted).toBe(true)
    expect(fetchLike).toHaveBeenCalledTimes(1)
    expect(after).not.toHaveBeenCalled()
    expect(outcomes).toEqual(['withTimeout:error', 'withRetry:error'])
  })

  it('a per-attempt timeout cancels the fetch and the retry gets a fresh signal', async () => {
    const seen: any[] = []
    let n = 0
    const fetchLike: Action = (d, _u, ctx) => {
      const signal: any = ctx!.signal
      seen.push(signal)
      if (++n === 1) return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
      return { ...d, loaded: true }
    }
    const flows = new Flows()
    flows.register('load', [withRetry(withTimeout(fetchLike, { ms: 10 }), { maxAttempts: 2, idempotent: true, backoffMs: 1 })])
    const res: any = await flows.execute<any>('load', {}, {}, { signal: new AbortController().signal })
    expect(res).toMatchObject({ loaded: true })
    expect(seen.map((s) => s.aborted)).toEqual([true, false])
  })

  it('does not start when the signal is aborted before execute', async () => {
    const controller = new AbortController()
    controller.abort(new Error('early'))
    const action = jest.fn((d: any) => d)
    const flows = new Flows()
    flows.register('f', [withRetry(withTimeout(action, { ms: 100 }), { maxAttempts: 2, idempotent: true })])
    await expect(flows.execute('f', {}, {}, { signal: controller.signal })).rejects.toThrow('early')
    expect(action).not.toHaveBeenCalled()
  })
})
