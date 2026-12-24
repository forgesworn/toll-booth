// One invoice paid with both Cashu and Lightning: credit two payments, never one payment twice.
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createExpressCashuHandler } from '../adapters/express.js'
import { createHonoTollBooth } from '../adapters/hono.js'
import { createWebStandardCashuHandler } from '../adapters/web-standard.js'
import { Booth } from '../booth.js'
import { mintMacaroon } from '../macaroon.js'
import type { StorageBackend } from '../storage/interface.js'
import { memoryStorage } from '../storage/memory.js'
import { sqliteStorage } from '../storage/sqlite.js'
import type { InvoiceStatus, LightningBackend, PaymentEvent } from '../types.js'
import { handleCashuRedeem } from './cashu-redeem.js'
import type { CashuRedeemDeps } from './cashu-redeem.js'
import { createL402Rail } from './l402-rail.js'
import { createTollBooth } from './toll-booth.js'

const CREDIT = 500
const PRICE = 5
const hex = () => randomBytes(32).toString('hex')
const rootKey = hex()
const config = { rootKey, upstream: 'https://fixture.invalid', strictPricing: true, pricing: { '/api': PRICE } }
const PAID_TWICE = expect.stringContaining('the payer has paid twice')
const BOTH = { both: true }
const settledLog = () => vi.waitFor(() => expect(console.warn).toHaveBeenCalledWith(PAID_TWICE))

describe.each(['memory', 'sqlite'] as const)('an invoice paid with Cashu and Lightning (%s)', kind => {
  let dir: string
  let storage: StorageBackend
  let warn: ReturnType<typeof vi.spyOn>
  let error: ReturnType<typeof vi.spyOn>

  const open = () => kind === 'memory' ? memoryStorage() : sqliteStorage({ path: join(dir, 'ledger.db') })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'booth-late-'))
    storage = open()
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    error = vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    warn.mockRestore()
    error.mockRestore()
    storage.close()
    rmSync(dir, { recursive: true })
  })

  /** `both` is the option as the engine and the redemption see it, unless a test overrides one of them. */
  function issue({ both = false, bolt11 = 'lnfixture' } = {}) {
    const preimage = hex()
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex')
    const statusToken = hex()
    const macaroon = mintMacaroon(rootKey, paymentHash, CREDIT)
    storage.storeInvoice(paymentHash, bolt11, CREDIT, macaroon, statusToken)

    const node = { paid: false }
    const backend = {
      createInvoice: vi.fn<LightningBackend['createInvoice']>(),
      checkInvoice: vi.fn(async (): Promise<InvoiceStatus> => node.paid ? { paid: true, preimage } : { paid: false }),
    }
    const redeem = vi.fn<CashuRedeemDeps['redeem']>(async () => CREDIT)
    const onPayment = vi.fn<(event: PaymentEvent) => void>()
    const engine = createTollBooth({ ...config, storage, onPayment, creditBothPayments: both })
    const use = (secret: string, by = engine) => by.handle({
      path: '/api', method: 'GET', ip: '127.0.0.1', headers: { authorization: `L402 ${macaroon}:${secret}` },
    })
    const request = { token: 'cashuA', paymentHash, statusToken }
    const send = (deps: Partial<CashuRedeemDeps> = {}) => handleCashuRedeem(
      { backend, redeem, storage, creditBothPayments: both, ...deps }, request,
    )
    return { preimage, paymentHash, statusToken, macaroon, node, backend, redeem, onPayment, engine, use, request, send }
  }

  /** The hourly cleanup, for records of any age. SQLite counts whole seconds and ignores a negative age. */
  function cleanUp() {
    const maxAge = kind === 'memory' ? -5000 : 0
    return { records: storage.pruneStaleRecords(maxAge), invoices: storage.pruneExpiredInvoices(maxAge) }
  }

  /** Everything ever credited: what is left plus what the given number of requests cost. */
  const credited = (paymentHash: string, requests: number) => storage.balance(paymentHash) + requests * PRICE

  it('credits once when redeemCashu pays the invoice itself', async () => {
    const t = issue()
    t.redeem.mockImplementation(async () => { t.node.paid = true; return CREDIT })
    expect(await t.send()).toMatchObject({ success: true, credited: CREDIT })
    expect(await t.use(t.preimage)).toMatchObject({ action: 'proxy' })
    expect(await t.use(t.preimage)).toMatchObject({ action: 'proxy' })
    expect(credited(t.paymentHash, 2)).toBe(CREDIT)
    await settledLog()
  })

  it('credits once when that preimage is used before redeemCashu returns', async () => {
    const t = issue()
    t.redeem.mockImplementation(async () => {
      t.node.paid = true
      expect(await t.use(t.preimage)).toMatchObject({ action: 'proxy' })
      return CREDIT
    })
    expect(await t.send()).toMatchObject({ success: true, credited: 0 })
    expect(await t.use(t.preimage)).toMatchObject({ action: 'proxy' })
    expect(credited(t.paymentHash, 2)).toBe(CREDIT)
    await settledLog()
  })

  it('finishes a redemption that had started before the Lightning payment', async () => {
    const t = issue()
    storage.claimForRedeem(t.paymentHash, 'claimed earlier', -5000)
    t.node.paid = true
    expect(await t.send()).toMatchObject({ success: true, credited: CREDIT })
    expect(t.redeem).toHaveBeenCalledWith('claimed earlier', t.paymentHash)
    await t.use(t.preimage)
    expect(credited(t.paymentHash, 1)).toBe(CREDIT)
    await settledLog()
  })

  it('claims the token before anything slow, so that other pages stop asking for payment', async () => {
    const t = issue(BOTH)
    t.redeem.mockImplementation(async () => {
      expect(storage.hasPendingClaim!(t.paymentHash)).toBe(true)
      expect(t.backend.checkInvoice).not.toHaveBeenCalled()
      return CREDIT
    })
    expect(await t.send()).toMatchObject({ success: true, credited: CREDIT })
    expect(t.backend.checkInvoice).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('credits as configured when Lightning was paid first but its preimage not used (both: %s)', async both => {
    const t = issue({ both })
    t.node.paid = true
    expect(await t.send()).toMatchObject({ success: true, credited: CREDIT })
    await settledLog()
    await t.use(t.preimage)
    await t.use(t.preimage)
    expect(credited(t.paymentHash, 2)).toBe(both ? 2 * CREDIT : CREDIT)
  })

  it('credits one payment unless told that redeemCashu never pays the invoice', async () => {
    // A callback that pays the invoice but returns before the backend reports it looks the same as
    // a payer who pays again, so by default the preimage adds nothing. The engine and the
    // redemption may be configured apart, so both must agree.
    for (const engine of [undefined, false, 'true' as unknown as boolean, true]) {
      for (const redemption of [undefined, false, 'true' as unknown as boolean, true]) {
        const total = engine === true && redemption === true ? 2 * CREDIT : CREDIT
        const after = issue({ both: engine })
        expect(await after.send({ creditBothPayments: redemption })).toMatchObject({ success: true, credited: CREDIT })
        await after.use(after.preimage)
        await after.use(after.preimage)
        expect(credited(after.paymentHash, 2)).toBe(total)

        const during = issue({ both: engine })
        during.redeem.mockImplementation(async () => { await during.use(during.preimage); return CREDIT })
        expect(await during.send({ creditBothPayments: redemption })).toMatchObject({ success: true, credited: total - CREDIT })
        expect(credited(during.paymentHash, 1)).toBe(total)
      }
    }
  })

  describe('a claim made without the option', () => {
    // redeemCashu may have paid the invoice for it, so turning the option on must not credit both
    it.each(['redeemed first', 'preimage first'])('is credited once when the option is on for the retry, %s', async order => {
      const t = issue(BOTH)
      t.redeem.mockRejectedValueOnce(new Error('mint down'))
      expect(await t.send({ creditBothPayments: false })).toMatchObject({ success: false, state: 'pending' })
      storage.extendRecoveryLease(t.paymentHash, -5000)
      if (order === 'preimage first') t.redeem.mockImplementation(async () => { await t.use(t.preimage); return CREDIT })
      const settle = vi.spyOn(storage, 'settleWithCredit'), second = vi.spyOn(storage, 'settleSecondCredit')
      expect(await t.send()).toMatchObject({ success: true, credited: order === 'preimage first' ? 0 : CREDIT })
      // Not left to the storage alone, which may be custom
      expect(settle.mock.lastCall).toEqual([t.paymentHash, CREDIT, expect.any(String)])
      expect(second).not.toHaveBeenCalled()
      await t.use(t.preimage)
      expect(t.redeem).toHaveBeenCalledTimes(2)
      expect(credited(t.paymentHash, order === 'preimage first' ? 2 : 1)).toBe(CREDIT)
    })

    it('stays that way when one retry ran without it', async () => {
      const t = issue(BOTH)
      for (const creditBothPayments of [true, false, true]) {
        t.redeem.mockRejectedValueOnce(new Error('mint down'))
        expect(await t.send({ creditBothPayments })).toMatchObject({ success: false, state: 'pending' })
        storage.extendRecoveryLease(t.paymentHash, -5000)
      }
      expect(await t.send()).toMatchObject({ success: true, credited: CREDIT })
      await t.use(t.preimage)
      expect(credited(t.paymentHash, 1)).toBe(CREDIT)
    })

    it.each(['redeemed first', 'preimage first'])('is credited once when such an attempt overtook one with the option, %s', async order => {
      const t = issue(BOTH)
      t.redeem.mockImplementationOnce(async () => {
        // This attempt outlives its lease, and another without the option takes over
        storage.extendRecoveryLease(t.paymentHash, -5000)
        const redeem = vi.fn(async () => { throw new Error('mint down') })
        expect(await t.send({ creditBothPayments: false, redeem })).toMatchObject({ success: false, state: 'pending' })
        expect(redeem).toHaveBeenCalledTimes(1)
        if (order === 'preimage first') await t.use(t.preimage)
        return CREDIT
      })
      expect(await t.send()).toMatchObject({ success: true, credited: order === 'preimage first' ? 0 : CREDIT })
      await t.use(t.preimage)
      expect(credited(t.paymentHash, order === 'preimage first' ? 2 : 1)).toBe(CREDIT)
    })

    it('is credited once when the cleanup has deleted it but not its invoice', async () => {
      const t = issue(BOTH)
      t.redeem.mockRejectedValueOnce(new Error('mint down'))
      expect(await t.send({ creditBothPayments: false })).toMatchObject({ success: false, state: 'pending' })
      storage.extendRecoveryLease(t.paymentHash, -5000)
      expect(storage.pruneStaleRecords(0)).toBe(1)
      expect(storage.pendingClaims()).toEqual([])
      expect(await t.send()).toMatchObject({ success: true, credited: CREDIT })
      await t.use(t.preimage)
      expect(credited(t.paymentHash, 1)).toBe(CREDIT)
    })
  })

  it('credits a claim once while the option is off, even if storage returns it with the option', async () => {
    const t = issue()
    storage.claimForRedeem(t.paymentHash, 'cashuA', -5000, true)
    const acquire = storage.tryAcquireRecoveryLease.bind(storage)
    storage.tryAcquireRecoveryLease = (hash, leaseMs) => acquire(hash, leaseMs, true)
    const other = createTollBooth({ ...config, storage, creditBothPayments: true })
    t.redeem.mockImplementation(async () => { await t.use(t.preimage, other); return CREDIT })
    expect(await t.send()).toMatchObject({ success: true, credited: 0 })
    expect(credited(t.paymentHash, 1)).toBe(CREDIT)
  })

  it('credits both when the redemption had to be retried', async () => {
    for (const during of [false, true]) {
      const t = issue(BOTH)
      t.redeem.mockRejectedValueOnce(new Error('mint down'))
      expect(await t.send()).toMatchObject({ success: false, state: 'pending' })
      storage.extendRecoveryLease(t.paymentHash, -5000)
      if (during) t.redeem.mockImplementation(async () => { await t.use(t.preimage); return CREDIT })
      expect(await t.send()).toMatchObject({ success: true, credited: CREDIT })
      await t.use(t.preimage)
      expect(credited(t.paymentHash, during ? 2 : 1)).toBe(2 * CREDIT)
    }
  })

  it('credits no second payment while the option is off, whatever was recorded', async () => {
    const t = issue(BOTH)
    expect(await t.send()).toMatchObject({ success: true, credited: CREDIT })
    const engine = (creditBothPayments: boolean) => createTollBooth({ ...config, storage, creditBothPayments })
    await t.use(t.preimage, engine(false))
    expect(credited(t.paymentHash, 1)).toBe(CREDIT)
    await t.use(t.preimage, engine(true))
    await t.use(t.preimage, engine(true))
    expect(credited(t.paymentHash, 3)).toBe(2 * CREDIT)
  })

  it('credits the preimage when the token settles the invoice at the same moment', async () => {
    const t = issue(BOTH)
    const isSettled = storage.isSettled.bind(storage)
    storage.isSettled = hash => {
      const before = isSettled(hash)
      // As the redemption in another process does it, between the look and the write
      if (!before) {
        storage.claimForRedeem(hash, 'cashuA', -5000, true)
        storage.settleWithCredit(hash, CREDIT, hex(), 'sat', 'lightning')
      }
      return before
    }
    for (const requests of [1, 2]) {
      await t.use(t.preimage)
      expect(credited(t.paymentHash, requests)).toBe(2 * CREDIT)
    }
  })

  it('calls storage exactly as before unless the option is on', async () => {
    for (const both of [false, 'true' as unknown as boolean, true]) {
      const names = ['settleWithCredit', 'claimForRedeem', 'tryAcquireRecoveryLease', 'settleSecondCredit'] as const
      const spies = names.map(name => vi.spyOn(storage, name))
      const counts = () => spies.map(spy => spy.mock.calls.map(args => args.length))

      const token = issue({ both })
      token.redeem.mockRejectedValueOnce(new Error('mint down'))
      await token.send()
      storage.extendRecoveryLease(token.paymentHash, -5000)
      await token.send()
      await token.use(token.preimage)
      const preimage = issue({ both })
      await preimage.use(preimage.preimage)
      const fresh = issue({ both })
      await fresh.send()

      expect(counts()).toEqual(both === true ? [[5, 5, 5], [4, 4, 4], [3], [3]] : [[3, 3, 3], [3, 3, 3], [2], []])
      spies.forEach(spy => spy.mockRestore())
    }
  })

  it('credits a Lightning payment that arrives after the Cashu one, once', async () => {
    const t = issue(BOTH)
    const result = await t.send()
    if (!result.success) throw new Error('not settled')
    t.node.paid = true
    const other = createTollBooth({ ...config, storage, onPayment: t.onPayment, creditBothPayments: true })
    await Promise.all([t.use(t.preimage), t.use(t.preimage, other), t.use(t.preimage), t.use(t.preimage, other)])
    expect(credited(t.paymentHash, 4)).toBe(2 * CREDIT)
    expect(t.onPayment.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ paymentHash: t.paymentHash, rail: 'l402', amount: CREDIT, amountSats: CREDIT, currency: 'sat' }),
    ])

    // The Cashu credential still opens the same balance, and sending the token again adds nothing
    expect(await t.use(result.tokenSuffix)).toMatchObject({ action: 'proxy' })
    expect(await t.send()).toMatchObject({ success: true, credited: 0 })
    expect(t.redeem).toHaveBeenCalledTimes(1)
    expect(credited(t.paymentHash, 5)).toBe(2 * CREDIT)
    expect(warn).not.toHaveBeenCalledWith(PAID_TWICE)

    // Nor does the preimage once everything is spent, the empty balance pruned and the booth restarted
    expect(storage.debit(t.paymentHash, storage.balance(t.paymentHash)).success).toBe(true)
    expect(cleanUp()).toEqual({ records: kind === 'memory' ? 0 : 1, invoices: 1 })
    if (kind === 'sqlite') { storage.close(); storage = open() }
    expect(await t.use(t.preimage, createTollBooth({ ...config, storage, creditBothPayments: true }))).toMatchObject({ action: 'challenge' })
    expect(storage.balance(t.paymentHash)).toBe(0)
  })

  it('keeps the second credit available across a restart', async () => {
    if (kind === 'memory') return
    const t = issue(BOTH)
    await t.send()
    storage.close()
    storage = open()
    const second = open()
    try {
      const engines = [storage, second].map(each => createTollBooth({ ...config, storage: each, creditBothPayments: true }))
      await Promise.all(engines.map(each => t.use(t.preimage, each)))
      expect(credited(t.paymentHash, 2)).toBe(2 * CREDIT)
    } finally { second.close() }
  })

  it('does not credit a second payment for the settlement secret', async () => {
    const t = issue(BOTH)
    const result = await t.send()
    if (!result.success) throw new Error('not settled')
    await t.use(result.tokenSuffix)
    await t.use(result.tokenSuffix)
    expect(credited(t.paymentHash, 2)).toBe(CREDIT)
  })

  it('credits a Lightning payment that arrives during the redemption', async () => {
    const t = issue(BOTH)
    t.redeem.mockImplementation(async () => { t.node.paid = true; return CREDIT })
    expect(await t.send()).toMatchObject({ success: true, credited: CREDIT })
    await t.use(t.preimage)
    await t.use(t.preimage)
    expect(credited(t.paymentHash, 2)).toBe(2 * CREDIT)
    await settledLog()
  })

  it('credits the Cashu token when the preimage is used during its redemption', async () => {
    const t = issue(BOTH)
    const onSettled = vi.fn()
    t.redeem.mockImplementation(async () => { await t.use(t.preimage); return CREDIT - 100 })
    const result = await t.send({ onSettled })
    expect(result).toMatchObject({ success: true, credited: CREDIT - 100, tokenSuffix: storage.getSettlementSecret(t.paymentHash) })
    expect(onSettled.mock.calls).toEqual([[{ paymentHash: t.paymentHash, credited: CREDIT - 100 }]])
    expect(t.onPayment).toHaveBeenCalledTimes(1)
    await t.use(t.preimage)
    await t.use((result as { tokenSuffix: string }).tokenSuffix)
    expect(await t.send()).toMatchObject({ success: true, credited: 0 })
    expect(credited(t.paymentHash, 3)).toBe(2 * CREDIT - 100)
  })

  it('reports no second payment if the token turns out to be worth nothing', async () => {
    const t = issue(BOTH)
    const onSettled = vi.fn()
    t.redeem.mockImplementation(async () => { await t.use(t.preimage); return 0 })
    expect(await t.send({ onSettled })).toMatchObject({ success: true, credited: 0, tokenSuffix: storage.getSettlementSecret(t.paymentHash) })
    expect(onSettled).not.toHaveBeenCalled()
    expect(credited(t.paymentHash, 1)).toBe(CREDIT)
  })

  it.each([
    ['without a Lightning payment', [], CREDIT],
    ['with one before either finishes', ['pay', 'first', 'second'], 2 * CREDIT],
    ['with one between them', ['first', 'pay', 'second'], 2 * CREDIT],
    ['with one after both', ['first', 'second', 'pay'], 2 * CREDIT],
  ])('credits a token once when two workers finish the same claim, %s', async (_, order, total) => {
    const t = issue(BOTH)
    const finish: ((amount: number) => void)[] = []
    t.redeem.mockImplementation(() => new Promise(resolve => { finish.push(resolve) }))
    const first = t.send()
    await vi.waitFor(() => expect(finish).toHaveLength(1))
    // The first worker stalls past its lease, so the second takes the claim over
    storage.extendRecoveryLease(t.paymentHash, -5000)
    const second = t.send()
    await vi.waitFor(() => expect(finish).toHaveLength(2))
    let requests = 0, added = 0
    for (const step of order.length ? order : ['first', 'second']) {
      if (step === 'pay') { await t.use(t.preimage); requests++; continue }
      finish[step === 'first' ? 0 : 1](CREDIT)
      const result = await (step === 'first' ? first : second)
      if (!result.success) throw new Error('not settled')
      added += result.credited
    }
    expect(added).toBe(CREDIT)
    await t.use(t.preimage)
    expect(credited(t.paymentHash, requests + 1)).toBe(order.length ? total : 2 * CREDIT)
  })

  it.each<[string, () => Promise<InvoiceStatus>]>([
    ['fails', async () => { throw new Error('node down') }],
    ['does not know the invoice', async () => ({ paid: false, notFound: true })],
    ['gives no clear answer', async () => ({}) as InvoiceStatus],
    ['answers with nothing', async () => undefined as unknown as InvoiceStatus],
  ])('takes the token and credits as configured when the backend %s', async (_, answer) => {
    for (const both of [false, true]) {
      const t = issue({ both })
      t.backend.checkInvoice.mockImplementation(answer)
      error.mockClear()
      expect(await t.send()).toMatchObject({ success: true, credited: CREDIT })
      expect(t.backend.checkInvoice).toHaveBeenCalledTimes(1)
      await t.use(t.preimage)
      expect(credited(t.paymentHash, 1)).toBe(both ? 2 * CREDIT : CREDIT)
      expect(error).toHaveBeenCalledTimes(1)
      expect(warn).not.toHaveBeenCalled()
    }
  })

  it('does not wait for a silent backend', async () => {
    const t = issue()
    t.backend.checkInvoice.mockImplementation(() => new Promise(() => {}))
    expect(await t.send()).toMatchObject({ success: true, credited: CREDIT })
  })

  it('returns the credential, and tells the operator, when the token cannot be credited', async () => {
    const t = issue(BOTH)
    t.redeem.mockImplementation(async () => { await t.use(t.preimage); return CREDIT })
    storage.settleSecondCredit = () => { throw new Error('private storage detail') }
    expect(await t.send()).toMatchObject({ success: true, credited: 0, tokenSuffix: storage.getSettlementSecret(t.paymentHash) })
    expect(error.mock.calls).toEqual([[expect.stringContaining('The token is spent, so reconcile the payment')]])
  })

  it('works with storage that has no second credit, but refuses the setting', async () => {
    const after = issue(), during = issue()
    storage.settleSecondCredit = undefined
    during.redeem.mockImplementation(async () => { await during.use(during.preimage); return CREDIT })
    expect(await after.send()).toMatchObject({ success: true, credited: CREDIT })
    expect(await during.send()).toMatchObject({ success: true, credited: 0 })
    for (const t of [after, during]) expect(await t.use(t.preimage)).toMatchObject({ action: 'proxy' })
    expect(credited(after.paymentHash, 1)).toBe(CREDIT)
    expect(credited(during.paymentHash, 2)).toBe(CREDIT)

    const options = { storage, backend: after.backend }
    const starts: ((creditBothPayments: boolean) => unknown)[] = [
      creditBothPayments => new Booth({ ...config, ...options, creditBothPayments, adapter: 'web-standard', redeemCashu: after.redeem }).close(),
      creditBothPayments => createTollBooth({ ...config, storage, creditBothPayments }),
      creditBothPayments => createTollBooth({ ...config, storage, creditBothPayments, rails: [] }),
      creditBothPayments => createL402Rail({ rootKey, storage, defaultAmount: CREDIT, creditBothPayments }),
      creditBothPayments => createExpressCashuHandler({ storage, redeem: after.redeem, creditBothPayments }),
      creditBothPayments => createWebStandardCashuHandler({ storage, redeem: after.redeem, creditBothPayments }),
      creditBothPayments => createHonoTollBooth({ engine: after.engine }).createPaymentApp({
        ...options, creditBothPayments, rootKey, tiers: [], defaultAmount: CREDIT, cashuRedeem: after.redeem,
      }),
    ]
    storage.close = () => {}
    for (const start of starts) {
      expect(() => start(true)).toThrow('creditBothPayments requires storage with settleSecondCredit()')
      expect(() => start(false)).not.toThrow()
    }
  })

  it('does not ask about an invoice that has no Lightning payment request', async () => {
    const t = issue({ both: true, bolt11: '' })
    expect(await t.send()).toMatchObject({ success: true, credited: CREDIT })
    expect(t.backend.checkInvoice).not.toHaveBeenCalled()
    await t.use(t.preimage)
    expect(credited(t.paymentHash, 1)).toBe(CREDIT)
  })

  it('credits nothing more for an invoice settled before the request or in another way', async () => {
    const byLightning = issue(BOTH)
    await byLightning.use(byLightning.preimage)
    expect(await byLightning.send()).toMatchObject({ success: true, credited: 0 })
    expect(byLightning.redeem).not.toHaveBeenCalled()
    await byLightning.use(byLightning.preimage)
    expect(credited(byLightning.paymentHash, 2)).toBe(CREDIT)

    // As an earlier version, or another payment method, leaves it
    const earlier = issue(BOTH)
    storage.settleWithCredit(earlier.paymentHash, CREDIT, hex())
    await earlier.use(earlier.preimage)
    expect(credited(earlier.paymentHash, 1)).toBe(CREDIT)

    const bare = issue(BOTH)
    storage.settle(bare.paymentHash)
    expect(await bare.use(bare.preimage)).toMatchObject({ action: 'challenge' })
    expect(storage.balance(bare.paymentHash)).toBe(0)
  })

  describe('storage', () => {
    it.each([['lightning', 'cashu'], ['cashu', 'lightning']] as const)('allows a second credit for %s only, and only once', (allowed, other) => {
      const hash = hex()
      storage.storeInvoice(hash, 'lnfixture', CREDIT, 'macaroon', hex())
      storage.claimForRedeem(hash, 'cashuA', 30_000, true)
      expect(storage.settleSecondCredit!(hash, allowed, 7)).toBe(false)
      expect(storage.isSettled(hash)).toBe(false)
      expect(storage.settleWithCredit(hash, 10, 'secret', 'sat', allowed)).toBe(true)
      expect(storage.settleWithCredit(hash, 10, 'another', 'sat', other)).toBe(false)
      expect(storage.settleSecondCredit!(hash, other, 7)).toBe(false)
      expect(() => storage.settleSecondCredit!(hash, allowed, -1)).toThrow(RangeError)
      expect(storage.balance(hash)).toBe(10)
      expect(storage.settleSecondCredit!(hash, allowed, 7)).toBe(true)
      expect(storage.settleWithCredit(hash, 10, 'another', 'sat', allowed)).toBe(false)
      for (const payment of [allowed, other]) expect(storage.settleSecondCredit!(hash, payment, 7)).toBe(false)
      expect(storage.balance(hash)).toBe(17)
      expect(storage.getSettlementSecret(hash)).toBe('secret')
    })

    it('remembers with a claim whether both payments may be credited', () => {
      const [on, off, omitted] = [hex(), hex(), hex()]
      for (const hash of [on, off, omitted]) storage.storeInvoice(hash, 'lnfixture', CREDIT, 'macaroon', hex())
      storage.claimForRedeem(on, 'cashuA', -5000, true)
      storage.claimForRedeem(off, 'cashuA', -5000, false)
      storage.claimForRedeem(omitted, 'cashuA', -5000)
      const pending = () => Object.fromEntries(storage.pendingClaims().map(claim => [claim.paymentHash, claim.creditBothPayments]))
      expect(pending()).toEqual({ [on]: true, [off]: undefined, [omitted]: undefined })

      const claim = (paymentHash: string) => ({ paymentHash, token: 'cashuA', claimedAt: expect.any(String) })
      expect(storage.tryAcquireRecoveryLease(on, -5000, true)).toEqual({ ...claim(on), creditBothPayments: true })
      for (const hash of [off, omitted]) expect(storage.tryAcquireRecoveryLease(hash, -5000, true)).toEqual(claim(hash))
      // Once taken over without the option, never again
      expect(storage.tryAcquireRecoveryLease(on, -5000)).toEqual(claim(on))
      expect(storage.tryAcquireRecoveryLease(on, 30_000, true)).toEqual(claim(on))
      expect(storage.tryAcquireRecoveryLease(on, 30_000, true)).toBeUndefined()
      expect(pending()).toEqual({ [on]: undefined, [off]: undefined, [omitted]: undefined })
      // Nothing is known about the claims of an invoice that is not there
      storage.claimForRedeem(hex(), 'cashuA', -5000, true)
      expect(storage.pendingClaims().filter(claim => claim.creditBothPayments)).toEqual([])
    })

    it('keeps the second credit when the lease of a long redemption is renewed', () => {
      for (const recovered of [false, true]) {
        const hash = hex()
        storage.storeInvoice(hash, 'lnfixture', CREDIT, 'macaroon', hex())
        storage.claimForRedeem(hash, 'cashuA', recovered ? -5000 : 30_000, true)
        if (recovered) expect(storage.tryAcquireRecoveryLease(hash, 30_000, true)).toMatchObject({ creditBothPayments: true })
        for (const ms of [45_000, 60_000]) expect(storage.extendRecoveryLease(hash, ms)).toBe(true)
        expect(storage.pendingClaims()).toEqual([expect.objectContaining({ paymentHash: hash, creditBothPayments: true })])
        expect(storage.settleWithCredit(hash, 10, 'secret', 'sat', 'lightning')).toBe(true)
        expect(storage.settleSecondCredit!(hash, 'lightning', 7)).toBe(true)
        expect(storage.balance(hash)).toBe(17)
      }
    })

    it('allows no second credit unless the stored claim does', () => {
      const claims: [string, () => void][] = [
        ['no claim', () => {}],
        ['a claim without the option', () => { storage.claimForRedeem(hash, 'cashuA', -5000) }],
        ['a claim taken over without the option', () => {
          storage.claimForRedeem(hash, 'cashuA', -5000, true)
          storage.tryAcquireRecoveryLease(hash, 30_000)
        }],
        ['a claim that follows a deleted one', () => {
          storage.claimForRedeem(hash, 'cashuA', -5000, true)
          expect(storage.pruneStaleRecords(0)).toBe(1)
          expect(storage.claimForRedeem(hash, 'cashuA', 30_000, true)).toBe(true)
          expect(storage.pendingClaims().filter(claim => claim.creditBothPayments)).toEqual([])
        }],
      ]
      let hash = ''
      for (const [name, prepare] of claims) {
        for (const payment of ['cashu', 'lightning'] as const) {
          hash = hex()
          storage.storeInvoice(hash, 'lnfixture', CREDIT, 'macaroon', hex())
          prepare()
          expect(storage.settleWithCredit(hash, 10, 'secret', 'sat', payment), name).toBe(true)
          expect(storage.settleSecondCredit!(hash, payment, 7), name).toBe(false)
          expect(storage.balance(hash), name).toBe(10)
        }
      }
    })

    it('allows no second credit unless asked to', () => {
      const credit = hex(), bare = hex()
      storage.settleWithCredit(credit, 10, 'secret')
      storage.settle(bare)
      // A payment that is already settled cannot be opened for a second credit later
      expect(storage.settleWithCredit(bare, 10, 'secret', 'sat', 'lightning')).toBe(false)
      for (const hash of [credit, bare]) {
        for (const payment of ['cashu', 'lightning'] as const) expect(storage.settleSecondCredit!(hash, payment, 7)).toBe(false)
      }
      expect(storage.balance(credit)).toBe(10)
      expect(storage.balance(bare)).toBe(0)
    })
  })

  describe('Booth', () => {
    const booths: Booth[] = []
    afterEach(() => { booths.splice(0).forEach(booth => booth.close()) })

    it.each([
      [true, true], [true, false], [false, true], [false, false],
    ])('recovers a claim after a crash (option on before: %s, now: %s)', async (before, creditBothPayments) => {
      const both = before && creditBothPayments
      const after = issue({ both: creditBothPayments }), during = issue({ both: creditBothPayments })
      for (const { paymentHash } of [after, during]) storage.claimForRedeem(paymentHash, 'cashuA', -5000, before)
      const onPayment = vi.fn<(event: PaymentEvent) => void>()
      const settle = vi.spyOn(storage, 'settleWithCredit')
      const redeemCashu = vi.fn(async (_: string, hash: string) => {
        if (hash === during.paymentHash) { during.node.paid = true; await during.use(during.preimage) }
        return CREDIT
      })
      const booth = new Booth({
        ...config, adapter: 'web-standard', storage, onPayment, redeemCashu, creditBothPayments,
        backend: { ...after.backend, checkInvoice: hash => (hash === after.paymentHash ? after : during).backend.checkInvoice() },
      })
      booths.push(booth)
      await settledLog()
      await vi.waitFor(() => expect(storage.isSettled(after.paymentHash) && storage.isSettled(during.paymentHash)).toBe(true))
      await vi.waitFor(() => expect(onPayment).toHaveBeenCalledTimes(both ? 2 : 1))
      expect(settle.mock.calls.find(([hash]) => hash === after.paymentHash)).toHaveLength(both ? 5 : 3)
      after.node.paid = true
      await after.use(after.preimage)
      const total = both ? 2 * CREDIT : CREDIT
      expect(credited(after.paymentHash, 1)).toBe(total)
      expect(credited(during.paymentHash, 1)).toBe(total)
      expect(await booth.recoverPendingClaims(redeemCashu)).toBe(0)
    })

    it('leaves a missing secret to the payer who asks for it', async () => {
      const t = issue()
      storage.claimForRedeem(t.paymentHash, 'cashuA', -5000)
      // Settled during the recovery by an older version, which stored no secret
      const redeemCashu = vi.fn(async () => { storage.settleWithCredit(t.paymentHash, CREDIT); return CREDIT })
      const booth = new Booth({ ...config, adapter: 'web-standard', storage, redeemCashu, backend: t.backend })
      booths.push(booth)
      await vi.waitFor(() => expect(t.backend.checkInvoice).toHaveBeenCalledTimes(1))
      expect(storage.getSettlementSecret(t.paymentHash)).toBeUndefined()

      const result = await t.send()
      expect(result).toMatchObject({ success: true, credited: 0, tokenSuffix: expect.stringMatching(/^[0-9a-f]{64}$/) })
      for (const retry of [false, true]) {
        const other = issue()
        if (retry) storage.claimForRedeem(other.paymentHash, 'cashuA', -5000)
        other.redeem.mockImplementation(async () => { storage.settleWithCredit(other.paymentHash, CREDIT); return CREDIT })
        expect(await other.send()).toMatchObject({ success: true, credited: 0, tokenSuffix: expect.stringMatching(/^[0-9a-f]{64}$/) })
      }
    })

    it('reports each payment once', async () => {
      const t = issue()
      const onPayment = vi.fn<(event: PaymentEvent) => void>()
      const booth = new Booth({ ...config, adapter: 'web-standard', storage, onPayment, redeemCashu: t.redeem, backend: t.backend, creditBothPayments: true })
      booths.push(booth)
      const response = await (booth.cashuRedeemHandler as (req: Request) => Promise<Response>)(
        new Request('http://booth.test/cashu-redeem', { method: 'POST', body: JSON.stringify(t.request) }))
      expect(await response.json()).toMatchObject({ credited: CREDIT })
      t.node.paid = true
      const engine = (booth as unknown as { engine: typeof t.engine }).engine
      await t.use(t.preimage, engine)
      await t.use(t.preimage, engine)
      expect(onPayment.mock.calls.map(([event]) => [event.rail, event.amountSats])).toEqual([['cashu', CREDIT], ['l402', CREDIT]])
      expect(credited(t.paymentHash, 2)).toBe(2 * CREDIT)
    })
  })

  it('credits both in the Hono payment app too', async () => {
    const t = issue(BOTH)
    const app = createHonoTollBooth({ engine: t.engine }).createPaymentApp({
      storage, rootKey, tiers: [], defaultAmount: CREDIT, backend: t.backend, cashuRedeem: t.redeem, creditBothPayments: true,
    })
    t.node.paid = true
    const response = await app.request('/cashu-redeem', { method: 'POST', body: JSON.stringify(t.request) })
    expect(response.status).toBe(200)
    await settledLog()
    await t.use(t.preimage)
    expect(credited(t.paymentHash, 1)).toBe(2 * CREDIT)
  })
})
