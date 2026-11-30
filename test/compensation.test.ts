import { Flows, SupportedHooks } from '@codeinkit/flows'
import type { Action, ActionContext } from '@codeinkit/flows'
import { withCompensation, withRetry, getHoaMeta, innermostAction } from '../src/index'

// @types/node 12 does not know AbortController, the runtime does
declare const AbortController: any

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

const rejection = (p: unknown): Promise<any> =>
  Promise.resolve(p).then(() => { throw new Error('expected a rejection') }, (e: unknown) => e)

/** reserve -> charge -> confirm with release / refund undos, and a log of what ran */
const saga = (failAt?: 'reserve' | 'charge' | 'confirm', error: unknown = Object.assign(new Error('boom'), { code: 'E_BOOM' })) => {
  const log: string[] = []
  const undoInputs: Record<string, any> = {}
  const undoCtxs: any[] = []
  const step = (name: string, extra: Record<string, unknown>): Action => {
    const fn: Action = async (d) => {
      log.push(name)
      if (failAt === name) throw error
      return { ...d, ...extra }
    }
    Object.defineProperty(fn, 'name', { value: name })
    return fn
  }
  const undo = (name: string): Action => {
    const fn: Action = async (d, _u, ctx) => {
      log.push(name)
      undoInputs[name] = d
      undoCtxs.push(ctx)
      return {}
    }
    Object.defineProperty(fn, 'name', { value: name })
    return fn
  }
  const steps = [
    { action: step('reserve', { reservationId: 'r1' }), undo: undo('release') },
    { action: step('charge', { chargeId: 'c1' }), undo: undo('refund') },
    { action: step('confirm', { confirmed: true }) },
  ]
  return { log, undoInputs, undoCtxs, steps, error }
}

describe('withCompensation', () => {
  it('returns the last output and runs no undo when every step succeeds', async () => {
    const s = saga()
    const ctx = makeCtx()
    const res = await withCompensation(s.steps)({ orderId: 'o1' }, {}, ctx)
    expect(res).toEqual({ orderId: 'o1', reservationId: 'r1', chargeId: 'c1', confirmed: true })
    expect(s.log).toEqual(['reserve', 'charge', 'confirm'])
    expect(ctx.events.map((e) => [e.wrapper, e.inner.name, e.attempt, e.outcome])).toEqual([
      ['withCompensation', 'reserve', 1, 'success'],
      ['withCompensation', 'charge', 1, 'success'],
      ['withCompensation', 'confirm', 1, 'success'],
    ])
  })

  it('gives the first step a clone of the input and passes unsafe and ctx through', async () => {
    const input = { nested: { a: 1 } }
    const unsafe = { u: 1 }
    const ctx = makeCtx()
    const seen: any[] = []
    const res = await withCompensation([
      { action: (d: any, u, c) => { seen.push([d, u, c]); d.nested.a = 2; return d } },
      { action: (d: any, u, c) => { seen.push([d, u, c]); return { ...d, second: true } } },
    ])(input, unsafe, ctx)
    expect(input).toEqual({ nested: { a: 1 } })
    expect(seen[0][0]).not.toBe(input)
    expect(seen[0][1]).toBe(unsafe)
    expect(seen[0][2]).toBe(ctx)
    expect(seen[1][1]).toBe(unsafe)
    expect(seen[1][2]).toBe(ctx)
    expect(res).toEqual({ nested: { a: 2 }, second: true })
  })

  it('undoes the completed steps in reverse order when step 3 fails', async () => {
    const s = saga('confirm')
    const ctx = makeCtx()
    const error = await rejection(withCompensation(s.steps)({ orderId: 'o1' }, {}, ctx))
    expect(error).toBe(s.error)
    expect(s.log).toEqual(['reserve', 'charge', 'confirm', 'refund', 'release'])

    // every undo gets the output of its own step plus the compensation info
    const compensation = { failedAction: 'confirm', message: 'boom', code: 'E_BOOM' }
    expect(s.undoInputs.refund).toEqual({ orderId: 'o1', reservationId: 'r1', chargeId: 'c1', compensation })
    expect(s.undoInputs.release).toEqual({ orderId: 'o1', reservationId: 'r1', compensation })

    expect(error.compensation).toEqual({ undone: ['refund', 'release'], failed: [] })
    expect(error.message).toBe('boom')
    expect(ctx.events.map((e) => [e.inner.name, e.outcome])).toEqual([
      ['reserve', 'success'], ['charge', 'success'], ['confirm', 'error'], ['refund', 'success'], ['release', 'success'],
    ])
    expect(ctx.events[2].error).toBe(s.error)
  })

  it('gives an undo the output its step returned, even when a later step changed that object', async () => {
    let undoInput: any
    const error = await rejection(withCompensation([
      { action: (d: any) => ({ ...d, items: ['a'] }), undo: (d: any) => { undoInput = d; return {} } },
      { action: (d: any) => { d.items.push('b'); throw new Error('late') } },
    ])({}, {}))
    expect(error.message).toBe('late')
    expect(undoInput.items).toEqual(['a'])
  })

  it('undoes nothing when the first step fails', async () => {
    const s = saga('reserve')
    const error = await rejection(withCompensation(s.steps)({}, {}))
    expect(error).toBe(s.error)
    expect(s.log).toEqual(['reserve'])
    expect(error.compensation).toEqual({ undone: [], failed: [] })
  })

  it('keeps undoing when an undo throws and lists it in failed', async () => {
    const s = saga('confirm')
    const log = s.log
    s.steps[1].undo = function refund() { log.push('refund'); throw new Error('refund failed') }
    const ctx = makeCtx()
    const error = await rejection(withCompensation(s.steps)({}, {}, ctx))
    expect(error).toBe(s.error)
    expect(log).toEqual(['reserve', 'charge', 'confirm', 'refund', 'release'])
    expect(error.compensation).toEqual({ undone: ['release'], failed: [{ action: 'refund', message: 'refund failed' }] })
    expect(ctx.events.slice(3).map((e) => [e.inner.name, e.outcome])).toEqual([['refund', 'error'], ['release', 'success']])
  })

  it('skips steps without an undo during compensation', async () => {
    const log: string[] = []
    const error = await rejection(withCompensation([
      { action: function a(d) { return d }, undo: function undoA() { log.push('undoA'); return {} } },
      { action: function b(d) { return d } },
      { action: function c(d) { return d }, undo: function undoC() { log.push('undoC'); return {} } },
      { action: function d() { throw new Error('x') }, undo: function undoD() { log.push('undoD'); return {} } },
    ])({}, {}))
    expect(log).toEqual(['undoC', 'undoA']) // the failed step itself is not undone
    expect(error.compensation.undone).toEqual(['undoC', 'undoA'])
  })

  it('treats an abort before step 2 as a failure and undoes step 1', async () => {
    const controller = new AbortController()
    const reason = Object.assign(new Error('user cancelled'), { code: 'E_CANCEL' })
    const s = saga()
    const first = s.steps[0].action
    s.steps[0].action = Object.assign(async (d: any, u: unknown, c?: ActionContext) => {
      const out = await first(d, u, c)
      controller.abort(reason)
      return out
    })
    Object.defineProperty(s.steps[0].action, 'name', { value: 'reserve' })
    const ctx = makeCtx(controller.signal)

    const error = await rejection(withCompensation(s.steps)({ orderId: 'o1' }, {}, ctx))
    expect(error).toBe(reason)
    expect(s.log).toEqual(['reserve', 'release'])
    expect(s.undoInputs.release).toEqual({
      orderId: 'o1', reservationId: 'r1',
      compensation: { failedAction: 'charge', message: 'user cancelled', code: 'E_CANCEL' },
    })
    expect(error.compensation).toEqual({ undone: ['release'], failed: [] })
  })

  it('fails with the abort error when the signal is aborted before the first step', async () => {
    const s = saga()
    const error = await rejection(withCompensation(s.steps)({}, {}, makeCtx({ aborted: true })))
    expect(error.name).toBe('AbortError')
    expect(s.log).toEqual([])
    expect(error.compensation).toEqual({ undone: [], failed: [] })
  })

  it('gives undos a ctx without a signal, steps keep the signal', async () => {
    const controller = new AbortController()
    const s = saga('confirm')
    let stepCtx: any
    const charge = s.steps[1].action
    s.steps[1].action = (d, u, c) => { stepCtx = c; return charge(d, u, c) }
    const ctx = makeCtx(controller.signal)
    await rejection(withCompensation(s.steps)({}, {}, ctx))
    expect(stepCtx.signal).toBe(controller.signal)
    expect(s.undoCtxs).toHaveLength(2)
    for (const undoCtx of s.undoCtxs) {
      expect(undoCtx.signal).toBeUndefined()
      expect(undoCtx).toMatchObject({ flowName: 'f', i: 0, runId: 'run-1' })
      expect(undoCtx.reportAttempt).toBe(ctx.reportAttempt)
    }
    expect(ctx.signal).toBe(controller.signal) // the caller's ctx is not changed
  })

  it('runs undos with an undefined ctx when called without one', async () => {
    const s = saga('charge')
    await rejection(withCompensation(s.steps)({}, {}))
    expect(s.undoCtxs).toEqual([undefined])
  })

  it('rethrows non-object errors as they are', async () => {
    const s = saga('charge', 'plain string')
    const error = await rejection(withCompensation(s.steps)({}, {}))
    expect(error).toBe('plain string')
    expect(s.undoInputs.release.compensation).toEqual({ failedAction: 'charge', message: 'plain string', code: 'error' })
  })

  it('rethrows a frozen error without the summary', async () => {
    const frozen = Object.freeze(new Error('frozen'))
    const s = saga('charge', frozen)
    expect(await rejection(withCompensation(s.steps)({}, {}))).toBe(frozen)
    expect(s.log).toEqual(['reserve', 'charge', 'release'])
  })

  it('validates the steps at definition time', () => {
    const a: Action = (d) => d
    expect(() => withCompensation([])).toThrow(/at least one step/)
    expect(() => withCompensation(undefined as any)).toThrow(/at least one step/)
    expect(() => withCompensation([{ action: 'nope' } as any])).toThrow(/step 0/)
    expect(() => withCompensation([{ action: a }, null as any])).toThrow(/step 1/)
    expect(() => withCompensation([{ action: a }, { action: a, undo: {} as any }])).toThrow(/undo of step 1/)
    expect(() => withCompensation([{ action: a }])).not.toThrow()
    expect(() => withCompensation([{ action: a, undo: undefined }])).not.toThrow()
  })

  it('throws when a step returns $$.jump and undoes the earlier steps', async () => {
    const s = saga()
    s.steps[1].action = function charge(d) { return { ...d, $$: { jump: 'other' } } }
    const error = await rejection(withCompensation(s.steps)({}, {}))
    expect(error.message).toMatch(/charge.*\$\$\.jump/)
    expect(s.log).toEqual(['reserve', 'release'])
  })

  it('throws when a step before the last returns $$.done, the last step may', async () => {
    const error = await rejection(withCompensation([
      { action: function early(d) { return { ...d, $$: { done: true } } } },
      { action: (d) => d },
    ])({}, {}))
    expect(error.message).toMatch(/early.*\$\$\.done/)

    const res = await withCompensation([
      { action: (d) => d },
      { action: (d) => ({ ...d, $$: { done: true } }) },
    ])({ a: 1 }, {})
    expect(res).toEqual({ a: 1, $$: { done: true } })
  })

  it('throws when a step does not return an object', async () => {
    const s = saga()
    s.steps[1].action = function charge() { return 5 as any }
    const error = await rejection(withCompensation(s.steps)({}, {}))
    expect(error.message).toMatch(/step 1 \(charge\) returned "5" instead of an object/)
    expect(s.log).toEqual(['reserve', 'release'])

    await expect(withCompensation([{ action: () => null as any }])({}, {})).rejects.toThrow(/instead of an object/)
  })

  it('exposes meta with every step and undo and their roles', () => {
    const s = saga()
    const wrapped = withCompensation(s.steps)
    const [reserve, charge, confirm] = s.steps.map((x) => x.action)
    const [release, refund] = s.steps.map((x) => x.undo)
    expect(getHoaMeta(wrapped)).toMatchObject({
      wrapper: 'withCompensation',
      inner: [reserve, release, charge, refund, confirm],
      roles: ['step', 'undo', 'step', 'undo', 'step'],
    })
    expect(wrapped.name).toBe('withCompensation(reserve, release, charge, refund, confirm)')
    expect(innermostAction(wrapped)).toBe(reserve)
  })

  it('is not affected by later changes to the steps array', async () => {
    const steps = [{ action: ((d) => ({ ...d, one: 1 })) as Action }]
    const wrapped = withCompensation(steps)
    steps.push({ action: () => { throw new Error('added later') } })
    expect(await wrapped({}, {})).toEqual({ one: 1 })
  })

  it('composes with other HOAs as steps', async () => {
    let n = 0
    const flaky: Action = function flaky(d) { if (++n < 2) throw new Error('x'); return { ...d, flaky: n } }
    const res = await withCompensation([
      { action: withRetry(flaky, { maxAttempts: 2, idempotent: true }) },
      { action: (d) => ({ ...d, end: true }) },
    ])({}, { clock: { sleep: async () => undefined, now: () => 0 } })
    expect(res).toEqual({ flaky: 2, end: true })
  })

  it('works inside a real Flows run', async () => {
    const ok = saga()
    const flows = new Flows()
    flows.register('order', [withCompensation(ok.steps), (d: any) => ({ ...d, after: true })])
    const res: any = await flows.execute<any>('order', { orderId: 'o1' })
    expect(res).toMatchObject({ orderId: 'o1', reservationId: 'r1', chargeId: 'c1', confirmed: true, after: true })

    const bad = saga('confirm')
    const after = jest.fn((d: any) => d)
    const wrapped = withCompensation(bad.steps)
    flows.register('failing', [wrapped, after])
    const events: any[] = []
    const exceptions: any[] = []
    flows.hook(SupportedHooks.ACTION_ATTEMPT, (e) => events.push(e))
    flows.hook(SupportedHooks.EXCEPTION, (e) => exceptions.push(e.error))

    const error = await rejection(flows.execute<any>('failing', { orderId: 'o2' }))
    expect(error).toBe(bad.error)
    expect(error.compensation).toEqual({ undone: ['refund', 'release'], failed: [] })
    expect(bad.log).toEqual(['reserve', 'charge', 'confirm', 'refund', 'release'])
    expect(bad.undoInputs.release).toMatchObject({ orderId: 'o2', reservationId: 'r1', compensation: { failedAction: 'confirm' } })
    expect(after).not.toHaveBeenCalled()
    expect(exceptions).toEqual([bad.error])
    expect(events.map((e) => `${e.inner.name}:${e.outcome}`)).toEqual([
      'reserve:success', 'charge:success', 'confirm:error', 'refund:success', 'release:success',
    ])
    expect(events[0]).toMatchObject({ flowName: 'failing', i: 0, actionFn: wrapped, wrapper: 'withCompensation' })
  })

  it('undoes completed steps when a Flows run is aborted between steps', async () => {
    const controller = new AbortController()
    const log: string[] = []
    const flows = new Flows()
    flows.register('order', [withCompensation([
      { action: function reserve(d) { log.push('reserve'); controller.abort(new Error('stop')); return { ...d, reservationId: 'r1' } },
        undo: function release(d: any, _u, ctx) { log.push(`release:${d.reservationId}:${ctx!.signal === undefined}`); return {} } },
      { action: function charge(d) { log.push('charge'); return d } },
    ])])
    await expect(flows.execute('order', {}, {}, { signal: controller.signal })).rejects.toThrow('stop')
    expect(log).toEqual(['reserve', 'release:r1:true'])
  })
})
