// src/core/invoice-status.test.ts
import { createHash } from 'node:crypto'
import { describe, it, expect, vi } from 'vitest'
import { handleInvoiceStatus, renderInvoiceStatusHtml, type InvoiceStatusDeps } from './invoice-status.js'
import { memoryStorage } from '../storage/memory.js'
import { sqliteStorage } from '../storage/sqlite.js'
import { failoverBackend } from '../backends/failover.js'
import type { LightningBackend } from '../types.js'

const PREIMAGE = 'e'.repeat(64)
const PAYMENT_HASH = createHash('sha256').update(Buffer.from(PREIMAGE, 'hex')).digest('hex')
const STATUS_TOKEN = 'c'.repeat(64)

function mockBackend(overrides: Partial<LightningBackend> = {}): LightningBackend {
  return {
    createInvoice: vi.fn().mockResolvedValue({ bolt11: 'lnbc...', paymentHash: PAYMENT_HASH }),
    checkInvoice: vi.fn().mockResolvedValue({ paid: false }),
    ...overrides,
  }
}

function makeDeps(overrides: Partial<InvoiceStatusDeps> = {}): InvoiceStatusDeps {
  const storage = memoryStorage()
  storage.storeInvoice(PAYMENT_HASH, 'lnbc100n1mock...', 1000, 'macaroon123', STATUS_TOKEN)
  return { backend: mockBackend(), storage, ...overrides }
}

describe('handleInvoiceStatus', () => {
  // --- Not found ---

  it('returns not found when statusToken is missing', async () => {
    const deps = makeDeps()
    const result = await handleInvoiceStatus(deps, PAYMENT_HASH, undefined)
    expect(result.found).toBe(false)
    expect(result.paid).toBe(false)
  })

  it('returns not found when statusToken is wrong', async () => {
    const deps = makeDeps()
    const result = await handleInvoiceStatus(deps, PAYMENT_HASH, 'wrong_token')
    expect(result.found).toBe(false)
  })

  it('returns not found for unknown paymentHash', async () => {
    const deps = makeDeps()
    const result = await handleInvoiceStatus(deps, 'd'.repeat(64), STATUS_TOKEN)
    expect(result.found).toBe(false)
  })

  // --- Lightning backend: unpaid ---

  it('returns found + unpaid when backend says not paid', async () => {
    const deps = makeDeps()
    const result = await handleInvoiceStatus(deps, PAYMENT_HASH, STATUS_TOKEN)
    expect(result.found).toBe(true)
    expect(result.paid).toBe(false)
    expect(result.preimage).toBeUndefined()
    expect(result.invoice).toBeDefined()
  })

  // --- Lightning backend: paid ---

  it('returns paid with preimage when backend confirms payment', async () => {
    const preimage = PREIMAGE
    const backend = mockBackend({
      checkInvoice: vi.fn().mockResolvedValue({ paid: true, preimage }),
    })
    const deps = makeDeps({ backend })
    const result = await handleInvoiceStatus(deps, PAYMENT_HASH, STATUS_TOKEN)
    expect(result.found).toBe(true)
    expect(result.paid).toBe(true)
    expect(result.preimage).toBe(preimage)
    expect(result.tokenSuffix).toBe(preimage)
  })

  // --- Lightning backend: paid but preimage missing (fallback to settlement secret) ---

  it.each([undefined, '', '0'.repeat(64), 'not hex'])('falls back to settlement secret when paid with preimage %j', async (preimage) => {
    const backend = mockBackend({
      checkInvoice: vi.fn().mockResolvedValue({ paid: true, preimage }),
    })
    const storage = memoryStorage()
    storage.storeInvoice(PAYMENT_HASH, 'lnbc...', 1000, 'mac', STATUS_TOKEN)
    storage.settleWithCredit(PAYMENT_HASH, 1000, 'secret123')
    const deps = makeDeps({ backend, storage })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = await handleInvoiceStatus(deps, PAYMENT_HASH, STATUS_TOKEN)
    expect(log).not.toHaveBeenCalled()
    log.mockRestore()
    expect(result.paid).toBe(true)
    expect(result.tokenSuffix).toBe('secret123')
    expect(result.preimage).toBeUndefined()
  })

  // --- Cashu-only mode (no backend) ---

  it('returns unsettled in Cashu-only mode when not settled', async () => {
    const storage = memoryStorage()
    storage.storeInvoice(PAYMENT_HASH, '', 1000, 'mac', STATUS_TOKEN)
    const deps: InvoiceStatusDeps = { storage }
    const result = await handleInvoiceStatus(deps, PAYMENT_HASH, STATUS_TOKEN)
    expect(result.found).toBe(true)
    expect(result.paid).toBe(false)
    expect(result.tokenSuffix).toBeUndefined()
  })

  it('returns settled in Cashu-only mode with settlement secret', async () => {
    const storage = memoryStorage()
    storage.storeInvoice(PAYMENT_HASH, '', 1000, 'mac', STATUS_TOKEN)
    storage.settleWithCredit(PAYMENT_HASH, 1000, 'cashu-secret')
    const deps: InvoiceStatusDeps = { storage }
    const result = await handleInvoiceStatus(deps, PAYMENT_HASH, STATUS_TOKEN)
    expect(result.found).toBe(true)
    expect(result.paid).toBe(true)
    expect(result.tokenSuffix).toBe('cashu-secret')
  })

  // --- Backend temporarily unreachable ---

  it('flags a failed lookup and logs it once a minute without the error', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.useFakeTimers()
    try {
      const checkInvoice = vi.fn().mockRejectedValue(new Error('private response body'))
      const deps = makeDeps({ backend: mockBackend({ checkInvoice }) })
      const check = () => handleInvoiceStatus(deps, PAYMENT_HASH, STATUS_TOKEN)

      expect(await check()).toMatchObject({ paid: false, checkFailed: true })
      await check()
      expect(log).toHaveBeenCalledTimes(1)
      expect(log.mock.calls[0]).toEqual([expect.stringMatching(/^\[toll-booth\] Lightning invoice lookup failed/)])
      vi.advanceTimersByTime(60_000)
      await check()
      expect(log).toHaveBeenCalledTimes(2)
      expect(JSON.stringify(log.mock.calls)).not.toContain('private')

      checkInvoice.mockResolvedValue({ paid: false })
      expect(await check()).not.toHaveProperty('checkFailed')
    } finally {
      vi.useRealTimers()
      log.mockRestore()
    }
  })

  it.each([
    ['does not know the invoice', { paid: false, notFound: true }],
    ['gives no payment state', {}],
    ['gives a payment state of the wrong type', { paid: 'false' }],
  ])('flags a failed lookup when the backend %s', async (_what, status) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const deps = makeDeps({ backend: mockBackend({ checkInvoice: vi.fn().mockResolvedValue(status) }) })
    expect(await handleInvoiceStatus(deps, PAYMENT_HASH, STATUS_TOKEN)).toMatchObject({ paid: false, checkFailed: true })
    log.mockRestore()
  })

  it.each([true, 'false', 1])('takes a payment as paid whatever the backend puts in notFound: %j', async (notFound) => {
    const checkInvoice = vi.fn().mockResolvedValue({ paid: true, preimage: PREIMAGE, notFound })
    const result = await handleInvoiceStatus(makeDeps({ backend: mockBackend({ checkInvoice }) }), PAYMENT_HASH, STATUS_TOKEN)
    expect(result).toMatchObject({ paid: true, tokenSuffix: PREIMAGE })
  })

  it.each([false, null, 'false', 1])('takes an unpaid invoice as unpaid unless notFound is true, given %j', async (notFound) => {
    const checkInvoice = vi.fn().mockResolvedValue({ paid: false, notFound })
    const result = await handleInvoiceStatus(makeDeps({ backend: mockBackend({ checkInvoice }) }), PAYMENT_HASH, STATUS_TOKEN)
    expect(result.paid).toBe(false)
    expect(result).not.toHaveProperty('checkFailed')
  })

  it.each([
    ['does not know it', mockBackend({ checkInvoice: async () => ({ paid: false, notFound: true }) })],
    ['is down', mockBackend({ checkInvoice: async () => { throw new Error('offline') } })],
    ['is a failover that did not issue it', failoverBackend({ main: mockBackend() }, new Map())],
  ])('takes a Cashu-only invoice as unpaid when a Lightning backend added later %s', async (_what, backend) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const storage = memoryStorage()
    storage.storeInvoice(PAYMENT_HASH, '', 1000, 'mac', STATUS_TOKEN)
    const result = await handleInvoiceStatus({ storage, backend }, PAYMENT_HASH, STATUS_TOKEN)
    expect(result).toMatchObject({ found: true, paid: false })
    expect(result).not.toHaveProperty('checkFailed')
    expect(log).not.toHaveBeenCalled()
    log.mockRestore()
  })

  it('takes the word of a backend that reports a Cashu-only invoice as paid', async () => {
    const storage = memoryStorage()
    storage.storeInvoice(PAYMENT_HASH, '', 1000, 'mac', STATUS_TOKEN)
    const backend = mockBackend({ checkInvoice: async () => ({ paid: true, preimage: PREIMAGE }) })
    expect(await handleInvoiceStatus({ storage, backend }, PAYMENT_HASH, STATUS_TOKEN)).toMatchObject({ paid: true, tokenSuffix: PREIMAGE })
  })

  it.each([undefined, '0'.repeat(64)])('reports a payment whose token is not ready, and logs why, given preimage %j', async (preimage) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const checkInvoice = vi.fn().mockResolvedValue({ paid: true, preimage })
    const deps = makeDeps({ backend: mockBackend({ checkInvoice }) })
    const result = await handleInvoiceStatus(deps, PAYMENT_HASH, STATUS_TOKEN)
    expect(result).toMatchObject({ found: true, paid: true })
    expect(result.preimage).toBeUndefined()
    expect(result.tokenSuffix).toBeUndefined()
    expect(result).not.toHaveProperty('checkFailed')
    await handleInvoiceStatus(deps, PAYMENT_HASH, STATUS_TOKEN)
    expect(log.mock.calls).toEqual([[expect.stringContaining('without a valid preimage')]])

    // A different problem is logged even within the same minute
    checkInvoice.mockRejectedValue(new Error('timeout'))
    await handleInvoiceStatus(deps, PAYMENT_HASH, STATUS_TOKEN)
    expect(log).toHaveBeenCalledTimes(2)
    log.mockRestore()
  })

  it.each([
    ['its own lookup', memoryStorage],
    ['a storage backend without one', () => ({ ...memoryStorage(), hasPendingClaim: undefined })],
  ])('reports an unsettled Cashu claim for this invoice only, using %s', async (_what, create) => {
    const storage = create()
    storage.storeInvoice(PAYMENT_HASH, 'lnbc...', 1000, 'mac', STATUS_TOKEN)
    const checkInvoice = vi.fn().mockResolvedValue({ paid: false })
    const deps = makeDeps({ storage, backend: mockBackend({ checkInvoice }) })
    const check = () => handleInvoiceStatus(deps, PAYMENT_HASH, STATUS_TOKEN)
    storage.claimForRedeem('f'.repeat(64), 'another token')
    expect(await check()).not.toHaveProperty('cashuPending')

    storage.claimForRedeem(PAYMENT_HASH, 'token')
    expect(await check()).toMatchObject({ paid: false, cashuPending: true })
    const { html } = await renderInvoiceStatusHtml(deps, PAYMENT_HASH, STATUS_TOKEN)
    expect(html).toContain('data-cashu-pending="true"')

    checkInvoice.mockResolvedValue({ paid: true, preimage: PREIMAGE })
    expect(await check()).not.toHaveProperty('cashuPending')
    checkInvoice.mockResolvedValue({ paid: false })
    storage.settleWithCredit(PAYMENT_HASH, 1000, 'secret')
    expect(await check()).not.toHaveProperty('cashuPending')
  })

  it.each(['hasPendingClaim', 'pendingClaims'] as const)('needs a storage backend whose %s works only while an unpaid invoice can take Cashu', async (lookup) => {
    const storage = { ...memoryStorage(), hasPendingClaim: undefined, [lookup]: () => { throw new Error('not supported') } }
    storage.storeInvoice(PAYMENT_HASH, 'lnbc...', 1000, 'mac', STATUS_TOKEN)
    const checkInvoice = vi.fn().mockResolvedValue({ paid: false })
    const check = (cashuEnabled?: boolean) =>
      handleInvoiceStatus(makeDeps({ storage, cashuEnabled, backend: mockBackend({ checkInvoice }) }), PAYMENT_HASH, STATUS_TOKEN)
    expect(await check(false)).toMatchObject({ found: true, paid: false })
    expect(await check()).toMatchObject({ found: true, paid: false })
    // The payer must not be told to go ahead when a Cashu token might be waiting
    await expect(check(true)).rejects.toThrow('not supported')

    checkInvoice.mockResolvedValue({ paid: true, preimage: PREIMAGE })
    for (const cashuEnabled of [true, false]) expect(await check(cashuEnabled)).toMatchObject({ paid: true, tokenSuffix: PREIMAGE })

    // A Cashu payment that has settled needs no claim to be found
    checkInvoice.mockResolvedValue({ paid: false })
    storage.settleWithCredit(PAYMENT_HASH, 1000, 'cashu-secret')
    for (const cashuEnabled of [true, false]) expect(await check(cashuEnabled)).toMatchObject({ paid: true, tokenSuffix: 'cashu-secret' })
  })

  it('does not flag a failed lookup once the invoice is settled locally', async () => {
    const deps = makeDeps({ backend: mockBackend({ checkInvoice: vi.fn().mockRejectedValue(new Error('timeout')) }) })
    deps.storage.settleWithCredit(PAYMENT_HASH, 1000, 'cashu-secret')
    const result = await handleInvoiceStatus(deps, PAYMENT_HASH, STATUS_TOKEN)
    expect(result).toMatchObject({ paid: true, tokenSuffix: 'cashu-secret' })
    expect(result).not.toHaveProperty('checkFailed')
  })

  it('returns found + unpaid when backend throws', async () => {
    const backend = mockBackend({
      checkInvoice: vi.fn().mockRejectedValue(new Error('timeout')),
    })
    const deps = makeDeps({ backend })
    const result = await handleInvoiceStatus(deps, PAYMENT_HASH, STATUS_TOKEN)
    expect(result.found).toBe(true)
    expect(result.paid).toBe(false)
    expect(result.preimage).toBeUndefined()
    expect(result.invoice).toBeDefined()
  })

  // --- Invoice data ---

  describe.each([
    ['memory', () => memoryStorage()],
    ['SQLite', () => sqliteStorage({ path: ':memory:' })],
  ])('while the backend is answering, with %s storage', (_name, open) => {
    /** Asks for the status of an old invoice, which the hourly cleanup removes before the backend answers. */
    async function cleanedUp(answer: { paid: boolean, preimage?: string }, secret?: string) {
      const storage = open()
      storage.storeInvoice(PAYMENT_HASH, 'lnbc100n1mock...', 1000, 'macaroon123', STATUS_TOKEN)
      storage.claimForRedeem(PAYMENT_HASH, 'cashuA...', -1000)
      let removed = 0
      const checkInvoice = async () => {
        await new Promise(resolve => setTimeout(resolve, 5))
        if (secret) storage.settleWithCredit(PAYMENT_HASH, 1000, secret)
        storage.pruneStaleRecords(0)
        removed = storage.pruneExpiredInvoices(0)
        return answer
      }
      const result = await handleInvoiceStatus({ storage, backend: mockBackend({ checkInvoice }) }, PAYMENT_HASH, STATUS_TOKEN)
      storage.close()
      expect(removed).toBe(1)
      return result
    }

    it('does not offer an invoice that the cleanup has removed', async () => {
      expect(await cleanedUp({ paid: false })).toEqual({ found: false, paid: false })
    })

    it('still returns the token of a payment that the cleanup overtook', async () => {
      expect(await cleanedUp({ paid: true, preimage: PREIMAGE })).toMatchObject({ found: true, paid: true, tokenSuffix: PREIMAGE })
      expect(await cleanedUp({ paid: false }, 'cashu-secret')).toMatchObject({ found: true, paid: true, tokenSuffix: 'cashu-secret' })
    })
  })

  it.each(['hasPendingClaim', 'isSettled'] as const)('sees a Cashu payment that another process settles right after %s', async (read) => {
    const deps = makeDeps()
    const { storage } = deps
    storage.claimForRedeem(PAYMENT_HASH, 'cashuA...')
    const ask = storage[read]!.bind(storage)
    storage[read] = hash => {
      const answer = ask(hash)
      storage.settleWithCredit(PAYMENT_HASH, 1000, 'cashu-secret')
      return answer
    }
    const { paid, cashuPending } = await handleInvoiceStatus(deps, PAYMENT_HASH, STATUS_TOKEN)
    // Never plain unpaid, and never both
    expect([paid, !!cashuPending].filter(Boolean)).toHaveLength(1)
  })

  it('includes invoice data in the result', async () => {
    const deps = makeDeps()
    const result = await handleInvoiceStatus(deps, PAYMENT_HASH, STATUS_TOKEN)
    expect(result.invoice).toBeDefined()
    expect(result.invoice!.paymentHash).toBe(PAYMENT_HASH)
    expect(result.invoice!.bolt11).toBe('lnbc100n1mock...')
    expect(result.invoice!.amountSats).toBe(1000)
  })
})

describe('renderInvoiceStatusHtml', () => {
  it('returns 404 HTML for unknown invoice', async () => {
    const deps = makeDeps()
    const { html, status } = await renderInvoiceStatusHtml(deps, 'd'.repeat(64), STATUS_TOKEN)
    expect(status).toBe(404)
    expect(html).toContain('not found')
  })

  it('returns 404 HTML when statusToken is missing', async () => {
    const deps = makeDeps()
    const { html, status } = await renderInvoiceStatusHtml(deps, PAYMENT_HASH, undefined)
    expect(status).toBe(404)
    expect(html).toContain('not found')
  })

  it('returns 200 HTML for valid invoice', async () => {
    const deps = makeDeps()
    const { html, status } = await renderInvoiceStatusHtml(deps, PAYMENT_HASH, STATUS_TOKEN)
    expect(status).toBe(200)
    expect(html).toContain('<html')
  })

  it('returns 200 HTML with unpaid state when backend throws', async () => {
    const backend = mockBackend({
      checkInvoice: vi.fn().mockRejectedValue(new Error('timeout')),
    })
    const deps = makeDeps({ backend })
    const { html, status } = await renderInvoiceStatusHtml(deps, PAYMENT_HASH, STATUS_TOKEN)
    expect(status).toBe(200)
    expect(html).toContain('<html')
    expect(html).toContain('<div class="status status-notice unpaid" id="check-notice"')
  })

  it('renders paid state with preimage', async () => {
    const preimage = PREIMAGE
    const backend = mockBackend({
      checkInvoice: vi.fn().mockResolvedValue({ paid: true, preimage }),
    })
    const deps = makeDeps({ backend })
    const { html, status } = await renderInvoiceStatusHtml(deps, PAYMENT_HASH, STATUS_TOKEN)
    expect(status).toBe(200)
    expect(html).toContain(preimage)
  })

  it('renders Cashu-only mode (unsettled)', async () => {
    const storage = memoryStorage()
    storage.storeInvoice(PAYMENT_HASH, '', 1000, 'mac', STATUS_TOKEN)
    const deps: InvoiceStatusDeps = { storage }
    const { html, status } = await renderInvoiceStatusHtml(deps, PAYMENT_HASH, STATUS_TOKEN)
    expect(status).toBe(200)
    expect(html).toContain('<html')
  })
})
