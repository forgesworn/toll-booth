import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createXCashuRail } from './xcashu-rail.js'
import { createTollBooth } from './toll-booth.js'
import { memoryStorage } from '../storage/memory.js'
import type { TollBoothRequest } from './types.js'

function makeReq(headers: Record<string, string | undefined> = {}, path = '/api'): TollBoothRequest {
  return {
    method: 'GET',
    path,
    headers,
    ip: '127.0.0.1',
  }
}

describe('xcashu-rail', () => {
  const config = {
    mints: ['https://mint.example.com'],
    unit: 'sat' as const,
    onProofsReceived: () => {},
  }

  describe('type and flags', () => {
    it('requires onProofsReceived, which receives the only copy of the swapped proofs', () => {
      expect(() => createXCashuRail({ mints: config.mints } as Parameters<typeof createXCashuRail>[0]))
        .toThrow(/onProofsReceived/)
    })

    it('has type xcashu', () => {
      const rail = createXCashuRail(config)
      expect(rail.type).toBe('xcashu')
    })

    it('supports credit mode', () => {
      const rail = createXCashuRail(config)
      expect(rail.creditSupported).toBe(true)
    })
  })

  describe('canChallenge', () => {
    it('advertises only the configured unit and quotes its amount', async () => {
      const rail = createXCashuRail({ ...config, unit: 'usd' })
      expect(rail.canChallenge!({ sats: 10 })).toBe(false)
      expect(rail.canChallenge!({ usd: 100 })).toBe(true)
      expect(await rail.challenge('/api', { sats: 2, usd: 100 })).toMatchObject({
        body: { xcashu: { amount: 100, unit: 'usd' } },
      })
    })

    it('returns true when price has sats', () => {
      const rail = createXCashuRail(config)
      expect(rail.canChallenge!({ sats: 10 })).toBe(true)
    })

    it('returns false when price has only usd', () => {
      const rail = createXCashuRail(config)
      expect(rail.canChallenge!({ usd: 100 })).toBe(false)
    })

    it('returns true when price has both sats and usd', () => {
      const rail = createXCashuRail(config)
      expect(rail.canChallenge!({ sats: 10, usd: 1 })).toBe(true)
    })
  })

  describe('detect', () => {
    it('detects X-Cashu header with cashuB prefix', () => {
      const rail = createXCashuRail(config)
      expect(rail.detect(makeReq({ 'x-cashu': 'cashuBsometoken' }))).toBe(true)
    })

    it('does not detect X-Cashu header with creqA prefix (payment request)', () => {
      const rail = createXCashuRail(config)
      expect(rail.detect(makeReq({ 'x-cashu': 'creqAsomerequest' }))).toBe(false)
    })

    it('does not detect missing header', () => {
      const rail = createXCashuRail(config)
      expect(rail.detect(makeReq())).toBe(false)
    })

    it('does not detect empty header', () => {
      const rail = createXCashuRail(config)
      expect(rail.detect(makeReq({ 'x-cashu': '' }))).toBe(false)
    })
  })

  describe('challenge', () => {
    it('returns X-Cashu header with encoded payment request', async () => {
      const rail = createXCashuRail(config)
      const fragment = await rail.challenge('/api', { sats: 10 })
      expect(fragment.headers).toHaveProperty('X-Cashu')
      const header = fragment.headers['X-Cashu']
      expect(typeof header).toBe('string')
      expect(header.length).toBeGreaterThan(0)
    })

    it('includes amount and mints in challenge body', async () => {
      const rail = createXCashuRail(config)
      const fragment = await rail.challenge('/api', { sats: 10 })
      expect(fragment.body).toMatchObject({
        xcashu: {
          amount: 10,
          unit: 'sat',
          mints: ['https://mint.example.com'],
        },
      })
    })
  })

  describe('verify', () => {
    it('rejects malformed token', async () => {
      const rail = createXCashuRail(config)
      const result = await rail.verify(makeReq({ 'x-cashu': 'cashuBnotavalidtoken' }))
      expect(result.authenticated).toBe(false)
    })

    it('rejects missing header', async () => {
      const rail = createXCashuRail(config)
      const result = await rail.verify(makeReq())
      expect(result.authenticated).toBe(false)
    })
  })
})

// ── Mocked verify tests ────────────────────────────────────────────────

vi.mock('@cashu/cashu-ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cashu/cashu-ts')>()
  const getTokenMetadata = vi.fn().mockImplementation(() => {
    throw new Error('Invalid token')
  })
  const Wallet = vi.fn(function () {})
  const Mint = vi.fn(function () {})
  return { ...actual, getTokenMetadata, Wallet, Mint }
})

describe('xcashu-rail verify (mocked)', () => {
  const config = {
    mints: ['https://mint.example.com'],
    unit: 'sat' as const,
    onProofsReceived: () => {},
  }

  let mockGetTokenMetadata: ReturnType<typeof vi.fn>
  let MockWallet: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    vi.clearAllMocks()

    const cashuTs = await import('@cashu/cashu-ts')
    mockGetTokenMetadata = vi.mocked(cashuTs.getTokenMetadata)
    MockWallet = vi.mocked(cashuTs.Wallet)

    // Default: valid decoded token from accepted mint
    mockGetTokenMetadata.mockReturnValue({
      amount: { toNumber: () => 10 },
      mint: 'https://mint.example.com',
      unit: 'sat',
      proofs: [{ amount: 10, id: 'key1', C: 'sig1', secret: 's1' }],
    })

    // Default: wallet that successfully receives proofs
    const mockWalletInstance = {
      loadMint: vi.fn().mockResolvedValue(undefined),
      receive: vi.fn().mockResolvedValue([{ amount: 10 }]),
    }
    MockWallet.mockImplementation(function (this: any) {
      Object.assign(this, mockWalletInstance)
    })
  })

  it('rejects a short payment before contacting the mint or swapping proofs', async () => {
    const rail = createXCashuRail(config)
    expect((await rail.verify(makeReq({ 'x-cashu': 'cashuBvalidtoken' }), { sats: 11 })).authenticated).toBe(false)
    expect(MockWallet).not.toHaveBeenCalled()
  })

  it('verify success path returns authenticated with credit', async () => {
    const { createXCashuRail } = await import('./xcashu-rail.js')
    const rail = createXCashuRail(config)
    const result = await rail.verify(makeReq({ 'x-cashu': 'cashuBvalidtoken' }))

    expect(result.authenticated).toBe(true)
    expect(result.paymentId).toMatch(/^[0-9a-f]{64}$/)
    expect(result.mode).toBe('credit')
    expect(result.currency).toBe('sat')
    expect(result.creditBalance).toBe(10)
  })

  it('reports a token to onPayment even if mint fees leave less than the price', async () => {
    const wallet = { loadMint: vi.fn().mockResolvedValue(undefined), receive: vi.fn().mockResolvedValue([{ amount: 9 }]) }
    MockWallet.mockImplementation(function (this: any) { Object.assign(this, wallet) })
    const storage = memoryStorage()
    const onPayment = vi.fn()
    const engine = createTollBooth({
      storage, onPayment, pricing: { '/api': 10 }, upstream: 'http://localhost', rootKey: 'a'.repeat(64),
      rails: [createXCashuRail(config, storage)],
    })
    expect((await engine.handle(makeReq({ 'x-cashu': 'cashuBvalidtoken' }))).action).toBe('challenge')
    expect(onPayment.mock.calls).toEqual([[expect.objectContaining({ amount: 9, currency: 'sat', rail: 'xcashu' })]])
  })

  it.each([['/api', 'challenge'], ['/free', 'proxy']])('reports no payment for a token that is not credited because the rail has no storage: %s', async (path, action) => {
    const wallet = { loadMint: vi.fn().mockResolvedValue(undefined), receive: vi.fn().mockResolvedValue([{ amount: 10 }]) }
    MockWallet.mockImplementation(function (this: any) { Object.assign(this, wallet) })
    const onPayment = vi.fn()
    const engine = createTollBooth({
      storage: memoryStorage(), onPayment, pricing: { '/api': 10, '/free': 0 }, upstream: 'http://localhost', rootKey: 'a'.repeat(64),
      rails: [createXCashuRail(config)],
    })
    expect((await engine.handle({ ...makeReq({ 'x-cashu': 'cashuBvalidtoken' }), path })).action).toBe(action)
    expect(wallet.receive).toHaveBeenCalledTimes(1)
    expect(onPayment).not.toHaveBeenCalled()
  })

  it('reports no settlement if storage says that the credit exists already', async () => {
    const wallet = { loadMint: vi.fn().mockResolvedValue(undefined), receive: vi.fn().mockResolvedValue([{ amount: 9 }]) }
    MockWallet.mockImplementation(function (this: any) { Object.assign(this, wallet) })
    const storage = memoryStorage()
    const pay = () => createXCashuRail(config, storage).verify(makeReq({ 'x-cashu': 'cashuBvalidtoken' }), { sats: 5 })
    const paid = await pay()
    expect(paid.settlement).toEqual({ id: paid.paymentId, amount: 9 })
    storage.settleWithCredit = () => false
    expect(await pay()).toMatchObject({ authenticated: true, settlement: null })
  })

  it('verify settles to storage', async () => {
    const mockStorage = {
      settleWithCredit: vi.fn().mockReturnValue(true),
      isSettled: vi.fn().mockReturnValue(false),
    } as any

    const { createXCashuRail } = await import('./xcashu-rail.js')
    const rail = createXCashuRail(config, mockStorage)
    const result = await rail.verify(makeReq({ 'x-cashu': 'cashuBvalidtoken' }))

    expect(result.authenticated).toBe(true)
    expect(mockStorage.settleWithCredit).toHaveBeenCalledOnce()

    const args = mockStorage.settleWithCredit.mock.calls[0]
    expect(args[0]).toMatch(/^[0-9a-f]{64}$/) // paymentId
    expect(args[1]).toBe(10) // amount
    expect(args[2]).toMatch(/^[0-9a-f]{64}$/) // settlementSecret
    expect(args[3]).toBe('sat') // currency
  })

  it('leaves proofs untouched for a route priced in another unit', async () => {
    const { createXCashuRail } = await import('./xcashu-rail.js')
    const rail = createXCashuRail(config)
    const result = await rail.verify(makeReq({ 'x-cashu': 'cashuBvalidtoken' }), { usd: 10 })
    expect(result.authenticated).toBe(false)
    expect(mockGetTokenMetadata).not.toHaveBeenCalled()
  })

  it('rejects wrong mint in decoded token', async () => {
    mockGetTokenMetadata.mockReturnValue({
      mint: 'https://wrong.mint',
      unit: 'sat',
      proofs: [{ amount: 10, id: 'key1', C: 'sig1', secret: 's1' }],
    })

    const { createXCashuRail } = await import('./xcashu-rail.js')
    const rail = createXCashuRail(config)
    const result = await rail.verify(makeReq({ 'x-cashu': 'cashuBvalidtoken' }))

    expect(result.authenticated).toBe(false)
  })

  it('rejects unit mismatch in decoded token', async () => {
    mockGetTokenMetadata.mockReturnValue({
      mint: 'https://mint.example.com',
      unit: 'usd',
      proofs: [{ amount: 100, id: 'key1', C: 'sig1', secret: 's1' }],
    })

    const { createXCashuRail } = await import('./xcashu-rail.js')
    const rail = createXCashuRail(config)
    const result = await rail.verify(makeReq({ 'x-cashu': 'cashuBvalidtoken' }))

    expect(result.authenticated).toBe(false)
  })

  it('fires onProofsReceived callback after successful verify', async () => {
    const onProofsReceived = vi.fn()

    const { createXCashuRail } = await import('./xcashu-rail.js')
    const rail = createXCashuRail({ ...config, onProofsReceived })
    const result = await rail.verify(makeReq({ 'x-cashu': 'cashuBvalidtoken' }))

    expect(result.authenticated).toBe(true)
    expect(onProofsReceived).toHaveBeenCalledOnce()
    expect(onProofsReceived).toHaveBeenCalledWith(
      [{ amount: 10 }],             // proofs from wallet.receive()
      'https://mint.example.com',    // mint URL
      10,                            // credited amount
    )
  })

  it('does not fire onProofsReceived on verify failure', async () => {
    mockGetTokenMetadata.mockReturnValue({
      mint: 'https://wrong.mint',
      unit: 'sat',
      proofs: [{ amount: 10, id: 'key1', C: 'sig1', secret: 's1' }],
    })

    const onProofsReceived = vi.fn()

    const { createXCashuRail } = await import('./xcashu-rail.js')
    const rail = createXCashuRail({ ...config, onProofsReceived })
    const result = await rail.verify(makeReq({ 'x-cashu': 'cashuBvalidtoken' }))

    expect(result.authenticated).toBe(false)
    expect(onProofsReceived).not.toHaveBeenCalled()
  })

  it('does not block verify if onProofsReceived throws, but logs it', async () => {
    const onProofsReceived = vi.fn().mockImplementation(() => { throw new Error('callback exploded: secret-in-message') })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    const { createXCashuRail } = await import('./xcashu-rail.js')
    const rail = createXCashuRail({ ...config, onProofsReceived })
    const result = await rail.verify(makeReq({ 'x-cashu': 'cashuBvalidtoken' }))

    expect(result.authenticated).toBe(true)
    expect(onProofsReceived).toHaveBeenCalled()
    expect(error).toHaveBeenCalledOnce()
    expect(error.mock.calls).toEqual([['[toll-booth] xcashu: onProofsReceived failed. The received proofs may be lost.']])
    expect(error.mock.calls.flat().map(String).join(' ')).not.toContain('secret-in-message')
    error.mockRestore()
  })

  it('does not block verify if onProofsReceived returns rejected promise, but logs it', async () => {
    const onProofsReceived = vi.fn().mockRejectedValue(new Error('async callback exploded: secret-in-message'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    const { createXCashuRail } = await import('./xcashu-rail.js')
    const rail = createXCashuRail({ ...config, onProofsReceived })
    const result = await rail.verify(makeReq({ 'x-cashu': 'cashuBvalidtoken' }))

    expect(result.authenticated).toBe(true)
    expect(onProofsReceived).toHaveBeenCalled()
    await vi.waitFor(() => expect(error).toHaveBeenCalledOnce())
    expect(error.mock.calls).toEqual([['[toll-booth] xcashu: onProofsReceived failed. The received proofs may be lost.']])
    expect(error.mock.calls.flat().map(String).join(' ')).not.toContain('secret-in-message')
    error.mockRestore()
  })

  it('logs, without proof material, and rethrows when crediting fails after the swap', async () => {
    const secret = 'proof-secret-must-not-be-logged'
    const proofs = [{ amount: 10, id: 'key1', C: 'sig1', secret }]
    MockWallet.mockImplementation(function (this: any) {
      Object.assign(this, { loadMint: vi.fn().mockResolvedValue(undefined), receive: vi.fn().mockResolvedValue(proofs) })
    })
    const storage = {
      isSettled: vi.fn().mockReturnValue(false),
      settleWithCredit: vi.fn().mockImplementation(() => { throw new Error(`disk I/O error near ${secret}`) }),
    } as any
    const onProofsReceived = vi.fn()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    const { createXCashuRail } = await import('./xcashu-rail.js')
    const rail = createXCashuRail({ ...config, onProofsReceived }, storage)
    await expect(rail.verify(makeReq({ 'x-cashu': 'cashuBvalidtoken' }))).rejects.toThrow(/disk I\/O error/)

    expect(onProofsReceived).toHaveBeenCalledWith(proofs, 'https://mint.example.com', 10)
    expect(error).toHaveBeenCalledOnce()
    const logged = error.mock.calls.flat().map(String).join(' ')
    expect(logged).toBe('[toll-booth] xcashu: credit failed after swap. Check onProofsReceived and the ledger.')
    expect(logged).not.toContain(secret)
    expect(logged).not.toContain('sig1')
    error.mockRestore()
  })
})
