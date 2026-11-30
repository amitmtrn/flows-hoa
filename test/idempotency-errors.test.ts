import { Flows } from '@codeinkit/flows'
import {
  withIdempotency, createMemoryIdempotencyStore, isIdempotencyError,
  IdempotencyError, IdempotencyKeyRequiredError, IdempotencyConflictError, IdempotencyInProgressError,
} from '../src/index'
import type { IdempotencyErrorCode } from '../src/index'

const KEY = 'secret-key-7f3a91'
const SCOPE = 'chargeCard'

const rejection = (p: unknown): Promise<any> =>
  Promise.resolve(p).then(() => { throw new Error('expected a rejection') }, (e: unknown) => e)

/**
 * A minimal fake of how `@codeinkit/http-trigger` maps a thrown error (its `resultFromError`):
 * an error with a numeric `status` answers that status with `response ?? description`,
 * anything else is a 500.
 */
const resultFromError = (err: any): { status: number; body: unknown } => {
  if (err && typeof err.status === 'number') {
    return { status: err.status, body: err.response ?? err.description ?? 'Internal server error' }
  }
  return { status: 500, body: 'Internal server error' }
}

const cases: Array<{ make: () => IdempotencyError; ctor: Function; name: string; status: number; code: IdempotencyErrorCode; description: string; message: string; key?: string }> = [
  {
    make: () => new IdempotencyKeyRequiredError(SCOPE),
    ctor: IdempotencyKeyRequiredError,
    name: 'IdempotencyKeyRequiredError',
    status: 400,
    code: 'EIDEMPOTENCY_KEY_REQUIRED',
    description: 'An Idempotency-Key is required for this request.',
    message: 'an idempotency key is required for chargeCard',
  },
  {
    make: () => new IdempotencyConflictError(SCOPE, KEY),
    ctor: IdempotencyConflictError,
    name: 'IdempotencyConflictError',
    status: 422,
    code: 'EIDEMPOTENCY_CONFLICT',
    description: 'This Idempotency-Key was already used with a different request.',
    message: `idempotency key "${KEY}" was already used for chargeCard with a different request`,
    key: KEY,
  },
  {
    make: () => new IdempotencyInProgressError(SCOPE, KEY),
    ctor: IdempotencyInProgressError,
    name: 'IdempotencyInProgressError',
    status: 409,
    code: 'EIDEMPOTENCY_IN_PROGRESS',
    description: 'A request with this Idempotency-Key is still in progress. Try again later.',
    message: `a request with idempotency key "${KEY}" is still in progress for chargeCard`,
    key: KEY,
  },
]

describe('idempotency errors', () => {
  describe.each(cases)('$name', (c) => {
    it('has the status, code and description as own fields', () => {
      const error = c.make()
      expect(error.status).toBe(c.status)
      expect(error.code).toBe(c.code)
      expect(error.description).toBe(c.description)
      expect(Object.keys(error)).toEqual(expect.arrayContaining(['status', 'code', 'description', 'scope']))
    })

    it('keeps instanceof, name, message, scope and key as before', () => {
      const error: any = c.make()
      expect(error).toBeInstanceOf(c.ctor)
      expect(error).toBeInstanceOf(IdempotencyError)
      expect(error).toBeInstanceOf(Error)
      expect(error.name).toBe(c.name)
      expect(error.message).toBe(c.message)
      expect(error.scope).toBe(SCOPE)
      expect(error.key).toBe(c.key)
      expect(typeof error.stack).toBe('string')
    })

    it('has a description without the key or the scope', () => {
      const { description } = c.make()
      expect(description).not.toContain(KEY)
      expect(description).not.toContain(SCOPE)
      expect(description.length).toBeGreaterThan(0)
    })

    it('is an idempotency error for the type guard', () => {
      expect(isIdempotencyError(c.make())).toBe(true)
    })

    it('maps to its status with the description as body', () => {
      expect(resultFromError(c.make())).toEqual({ status: c.status, body: c.description })
    })
  })

  it('isIdempotencyError is false for other values', () => {
    expect(isIdempotencyError(new Error('x'))).toBe(false)
    expect(isIdempotencyError(Object.assign(new Error('x'), { status: 409, description: 'd' }))).toBe(false)
    expect(isIdempotencyError(Object.assign(new Error('x'), { code: 'EIDEMPOTENCY_CONFLICT', status: 409, description: 'd' }))).toBe(false)
    expect(isIdempotencyError(Object.assign(new Error('x'), { code: 'EIDEMPOTENCY_CONFLICT', status: 422 }))).toBe(false)
    expect(isIdempotencyError(Object.assign(new Error('x'), { code: 'toString', status: 422, description: 'd' }))).toBe(false)
    expect(isIdempotencyError({ code: 'EIDEMPOTENCY_CONFLICT', status: 422, description: 'd' })).toBe(false)
    expect(isIdempotencyError(null)).toBe(false)
    expect(isIdempotencyError(undefined)).toBe(false)
    expect(isIdempotencyError('EIDEMPOTENCY_CONFLICT')).toBe(false)
  })

  it('isIdempotencyError accepts an error of the same shape from another copy of the package', () => {
    const foreign = Object.assign(new Error('x'), { code: 'EIDEMPOTENCY_IN_PROGRESS', status: 409, description: 'd' })
    expect(foreign).not.toBeInstanceOf(IdempotencyError)
    expect(isIdempotencyError(foreign)).toBe(true)
  })
})

describe('idempotency errors thrown through a flow, mapped like http-trigger', () => {
  const STORED = { chargeId: 'ch_stored_result_55' }

  /** runs the flow like an http trigger would: the result is the body, a thrown error is mapped */
  const handle = async (flows: Flows, input: unknown, unsafe?: any) => {
    try {
      return { status: 200, body: await flows.execute<any>('checkout', input as any, unsafe) }
    } catch (err) {
      return resultFromError(err)
    }
  }

  const setup = () => {
    const chargeCard = jest.fn((d: any) => ({ ...d, ...STORED }))
    Object.defineProperty(chargeCard, 'name', { value: 'chargeCard' })
    const store = createMemoryIdempotencyStore()
    const flows = new Flows({ ports: { idempotency: store } })
    flows.register('checkout', [withIdempotency(chargeCard, { required: true })])
    return { flows, store, chargeCard }
  }

  it('answers 400 with the description when the key is missing', async () => {
    const { flows, chargeCard } = setup()
    expect(await handle(flows, { body: { amount: 5 } })).toEqual({
      status: 400,
      body: 'An Idempotency-Key is required for this request.',
    })
    expect(chargeCard).not.toHaveBeenCalled()
  })

  it('answers 422 with the description when the key is reused with a different request', async () => {
    const { flows } = setup()
    const first = await handle(flows, { headers: { 'Idempotency-Key': KEY }, body: { amount: 5 } })
    expect(first.status).toBe(200)

    const second = await handle(flows, { headers: { 'Idempotency-Key': KEY }, body: { amount: 6 } })
    expect(second).toEqual({ status: 422, body: 'This Idempotency-Key was already used with a different request.' })
    expect(JSON.stringify(second)).not.toContain(KEY)
    expect(JSON.stringify(second)).not.toContain(STORED.chargeId)
  })

  it('answers 409 with the description while the first request is still in progress', async () => {
    const { flows, store } = setup()
    // a first request holds the key: its action waits on the gate
    const input = { headers: { 'Idempotency-Key': KEY }, body: { amount: 5 } }
    let release!: () => void
    const gate = new Promise<void>((res) => { release = res })
    const slow = new Flows({ ports: { idempotency: store } })
    const slowCharge = async (d: any) => { await gate; return { ...d, ...STORED } }
    Object.defineProperty(slowCharge, 'name', { value: 'chargeCard' })
    slow.register('checkout', [withIdempotency(slowCharge, { required: true })])
    const running = slow.execute<any>('checkout', input)
    await new Promise((res) => setTimeout(res, 0))

    const repeat = await handle(flows, input)
    expect(repeat).toEqual({ status: 409, body: 'A request with this Idempotency-Key is still in progress. Try again later.' })
    expect(JSON.stringify(repeat)).not.toContain(KEY)

    release()
    expect(await running).toMatchObject(STORED)
  })

  it('the error that leaves the flow is the idempotency error itself', async () => {
    const { flows } = setup()
    const error = await rejection(flows.execute<any>('checkout', { body: 1 }))
    expect(error).toBeInstanceOf(IdempotencyKeyRequiredError)
    expect(isIdempotencyError(error)).toBe(true)
  })

  it('an error without a status still answers 500', async () => {
    expect(resultFromError(new Error('boom'))).toEqual({ status: 500, body: 'Internal server error' })
  })
})
