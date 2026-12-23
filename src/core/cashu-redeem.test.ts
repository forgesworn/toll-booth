import { describe, it, expect, vi } from 'vitest'
import { handleCashuRedeem, REDEEM_LEASE_MS } from './cashu-redeem.js'
import { memoryStorage } from '../storage/memory.js'
import { sqliteStorage } from '../storage/sqlite.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CashuRedeemDeps } from './cashu-redeem.js'

function createDeps(overrides?: Partial<CashuRedeemDeps>): CashuRedeemDeps {
  const storage = memoryStorage()
  return {
    redeem: vi.fn().mockResolvedValue(1000),
    storage,
    ...overrides,
  }
}

describe('handleCashuRedeem', () => {
  it('keeps storage error codes and messages out of diagnostics', async () => {
    const deps = createDeps()
    deps.storage.getInvoiceForStatus = () => {
      throw Object.assign(new Error('private storage detail'), { code: 'private error code' })
    }
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const result = await handleCashuRedeem(deps, { token: 'token', paymentHash: 'a'.repeat(64), statusToken: 'status' })
      expect(result).toEqual({ success: false, error: 'Cashu redemption failed', status: 500 })
      expect(error.mock.calls).toEqual([['[toll-booth] Cashu redemption failed']])
    } finally { error.mockRestore() }
  })

  it('returns 400 for missing fields', async () => {
    const deps = createDeps()
    const result = await handleCashuRedeem(deps, { token: '', paymentHash: '', statusToken: '' })
    expect(result.success).toBe(false)
    if (!result.success && 'error' in result) expect(result.status).toBe(400)
  })

  it('rejects oversized cashu token', async () => {
    const deps = createDeps()
    const hash = 'a'.repeat(64)
    const result = await handleCashuRedeem(deps, { token: 'x'.repeat(16_385), paymentHash: hash, statusToken: 'tok' })
    expect(result.success).toBe(false)
    if (!result.success && 'error' in result) expect(result.status).toBe(400)
  })

  it('rejects oversized statusToken', async () => {
    const deps = createDeps()
    const hash = 'a'.repeat(64)
    const result = await handleCashuRedeem(deps, { token: 'cashuA...', paymentHash: hash, statusToken: 'x'.repeat(129) })
    expect(result.success).toBe(false)
    if (!result.success && 'error' in result) expect(result.status).toBe(400)
  })

  it('returns 400 for unknown invoice', async () => {
    const deps = createDeps()
    const hash = 'a'.repeat(64)
    const result = await handleCashuRedeem(deps, { token: 'cashuA...', paymentHash: hash, statusToken: 'tok' })
    expect(result.success).toBe(false)
    if (!result.success && 'error' in result) expect(result.status).toBe(400)
  })

  it('returns settlement secret if already settled', async () => {
    const deps = createDeps()
    const hash = 'a'.repeat(64)
    deps.storage.storeInvoice(hash, '', 1000, 'mac', 'tok')
    deps.storage.settleWithCredit(hash, 1000, 'secret123')
    const result = await handleCashuRedeem(deps, { token: 'cashuA...', paymentHash: hash, statusToken: 'tok' })
    expect(result).toEqual({ success: true, credited: 0, tokenSuffix: 'secret123' })
  })

  it('settles and credits on successful redeem', async () => {
    const deps = createDeps()
    const hash = 'a'.repeat(64)
    deps.storage.storeInvoice(hash, '', 1000, 'mac', 'tok')
    const result = await handleCashuRedeem(deps, { token: 'cashuA...', paymentHash: hash, statusToken: 'tok' })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.credited).toBe(1000)
      expect(result.tokenSuffix).toBeDefined()
    }
    expect(deps.storage.isSettled(hash)).toBe(true)
  })

  it('returns pending when redeem throws', async () => {
    const deps = createDeps({
      redeem: vi.fn().mockRejectedValue(new Error('mint down')),
    })
    const hash = 'a'.repeat(64)
    deps.storage.storeInvoice(hash, '', 1000, 'mac', 'tok')
    const result = await handleCashuRedeem(deps, { token: 'cashuA...', paymentHash: hash, statusToken: 'tok' })
    expect(result.success).toBe(false)
    if (!result.success && 'state' in result) {
      expect(result.state).toBe('pending')
    }
  })

  it('returns 500 when redeem callback returns negative amount', async () => {
    const deps = createDeps({
      redeem: vi.fn().mockResolvedValue(-100),
    })
    const hash = 'a'.repeat(64)
    deps.storage.storeInvoice(hash, '', 1000, 'mac', 'tok')
    const result = await handleCashuRedeem(deps, { token: 'cashuA...', paymentHash: hash, statusToken: 'tok' })
    expect(result.success).toBe(false)
    if (!result.success && 'error' in result) {
      expect(result.status).toBe(500)
      expect(result.error).toContain('negative')
    }
    // Claim should not be stuck pending — it should be clearable
    expect(deps.storage.isSettled(hash)).toBe(false)
  })

  // Otherwise the mint would take the token for an invoice the customer can no longer look up
  it.each([
    ['with an unresolved claim', true],
    ['without a claim', false],
  ])('takes no token when another process removes an old invoice %s just before the claim', async (_what, claimed) => {
    const dir = mkdtempSync(join(tmpdir(), 'toll-booth-race-'))
    const [storage, other] = [0, 1].map(() => sqliteStorage({ path: join(dir, 'booth.db') }))
    try {
      const hash = 'a'.repeat(64)
      storage.storeInvoice(hash, '', 1000, 'mac', 'tok')
      if (claimed) storage.claimForRedeem(hash, 'cashuA...', -1000)
      const deps = createDeps({ storage: { ...storage, getInvoiceForStatus(...args) {
        const invoice = storage.getInvoiceForStatus(...args)
        other.pruneStaleRecords(0)
        other.pruneExpiredInvoices(0)
        return invoice
      } } })
      const result = await handleCashuRedeem(deps, { token: 'cashuA...', paymentHash: hash, statusToken: 'tok' })
      expect(result).toEqual({ success: false, error: 'Unknown payment hash or invalid status token', status: 400 })
      expect(deps.redeem).not.toHaveBeenCalled()
      expect(storage.pendingClaims()).toEqual([])
    } finally {
      storage.close()
      other.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('retries the token it first claimed, not one sent since', async () => {
    vi.useFakeTimers()
    try {
      const redeem = vi.fn().mockRejectedValueOnce(new Error('mint timed out')).mockResolvedValue(1000)
      const deps = createDeps({ redeem })
      const hash = 'a'.repeat(64)
      deps.storage.storeInvoice(hash, '', 1000, 'mac', 'status')
      const send = (token: string) => handleCashuRedeem(deps, { token, paymentHash: hash, statusToken: 'status' })

      expect(await send('first')).toMatchObject({ state: 'pending' })
      vi.advanceTimersByTime(REDEEM_LEASE_MS + 1)
      expect(await send('second')).toMatchObject({ success: true, credited: 1000 })
      expect(redeem.mock.calls.map(([token]) => token)).toEqual(['first', 'first'])
      expect(deps.storage.balance(hash)).toBe(1000)
    } finally { vi.useRealTimers() }
  })

  it('returns pending when claim already held by another process', async () => {
    const deps = createDeps()
    const hash = 'a'.repeat(64)
    deps.storage.storeInvoice(hash, '', 1000, 'mac', 'tok')
    // First claim wins
    deps.storage.claimForRedeem(hash, 'other-token', 60_000)
    const result = await handleCashuRedeem(deps, { token: 'cashuA...', paymentHash: hash, statusToken: 'tok' })
    expect(result.success).toBe(false)
    if (!result.success && 'state' in result) {
      expect(result.state).toBe('pending')
    }
  })
})
