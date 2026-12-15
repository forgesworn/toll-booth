import { describe, it, expect, vi } from 'vitest'
import { createX402Rail } from './x402-rail.js'
import type { X402Facilitator, X402ChallengeWire, X402PaymentWire } from './x402-types.js'
import { X402_VERSION } from './x402-types.js'
import { memoryStorage } from '../storage/memory.js'

const receiverAddress = '0x' + '3'.repeat(40)
const sender = '0x' + '1'.repeat(40)
const nonce = '0x' + '2'.repeat(64)
const signature = '0x' + 'b'.repeat(130)
const txHash = '0x' + 'a'.repeat(64)

function mockFacilitator(overrides?: Partial<{ valid: boolean; txHash: string; amount: number; sender: string }>): X402Facilitator {
  return {
    verify: vi.fn().mockResolvedValue({
      valid: true,
      txHash,
      amount: 500,
      sender,
      ...overrides,
    }),
  }
}

function makeRequest(headers: Record<string, string | undefined> = {}) {
  return { method: 'POST', path: '/api/test', headers, ip: '127.0.0.1' }
}

/** Encode a v2 PAYMENT-SIGNATURE header value. */
function encodeV2Payment(overrides?: Partial<{
  signature: string; from: string; to: string; value: string;
  nonce: string; network: string; version: number
}>): string {
  const wire: X402PaymentWire = {
    x402Version: overrides?.version ?? X402_VERSION,
    accepted: {
      scheme: 'exact',
      network: overrides?.network ?? 'eip155:8453',
      amount: overrides?.value ?? '5000000',
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      payTo: receiverAddress,
      maxTimeoutSeconds: 3600,
      extra: { name: 'USD Coin', version: '2' },
    },
    payload: {
      signature: overrides?.signature ?? signature,
      authorization: {
        from: overrides?.from ?? sender,
        to: overrides?.to ?? receiverAddress,
        value: overrides?.value ?? '5000000',
        validAfter: '0',
        validBefore: String(Math.floor(Date.now() / 1000) + 3600),
        nonce: overrides?.nonce ?? nonce,
      },
    },
  }
  return Buffer.from(JSON.stringify(wire)).toString('base64')
}

describe('X402Rail', () => {
  describe('detect', () => {
    it('returns true when payment-signature header present (v2)', () => {
      const rail = createX402Rail({
        receiverAddress, network: 'base', facilitator: mockFacilitator(),
      })
      expect(rail.detect(makeRequest({ 'payment-signature': encodeV2Payment() }))).toBe(true)
    })

    it('returns true when x-payment header present (legacy)', () => {
      const rail = createX402Rail({
        receiverAddress, network: 'base', facilitator: mockFacilitator(),
      })
      expect(rail.detect(makeRequest({ 'x-payment': '{}' }))).toBe(true)
    })

    it('returns false when no payment header', () => {
      const rail = createX402Rail({
        receiverAddress, network: 'base', facilitator: mockFacilitator(),
      })
      expect(rail.detect(makeRequest())).toBe(false)
    })
  })

  describe('canChallenge', () => {
    it('returns true when price has usd', () => {
      const rail = createX402Rail({
        receiverAddress, network: 'base', facilitator: mockFacilitator(),
      })
      expect(rail.canChallenge!({ usd: 5 })).toBe(true)
    })

    it('returns false when price has only sats', () => {
      const rail = createX402Rail({
        receiverAddress, network: 'base', facilitator: mockFacilitator(),
      })
      expect(rail.canChallenge!({ sats: 100 })).toBe(false)
    })

    it('returns false for empty price', () => {
      const rail = createX402Rail({
        receiverAddress, network: 'base', facilitator: mockFacilitator(),
      })
      expect(rail.canChallenge!({})).toBe(false)
    })
  })

  describe('challenge', () => {
    it('emits Payment-Required header with base64-encoded v2 JSON', async () => {
      const rail = createX402Rail({
        receiverAddress,
        network: 'base',
        facilitator: mockFacilitator(),
        facilitatorUrl: 'https://x402.org/facilitator',
      })
      const fragment = await rail.challenge('/api/test', { usd: 5 })

      // Header is base64-encoded JSON
      const encoded = fragment.headers['Payment-Required']
      expect(encoded).toBeDefined()
      const decoded = JSON.parse(Buffer.from(encoded, 'base64').toString()) as X402ChallengeWire
      expect(decoded.x402Version).toBe(X402_VERSION)
      expect(decoded.accepts).toHaveLength(1)
      expect(decoded.accepts[0].scheme).toBe('exact')
      expect(decoded.accepts[0].network).toBe('eip155:8453')
      expect(decoded.accepts[0].amount).toBe('50000')
      expect(decoded.accepts[0].payTo).toBe(receiverAddress)
      expect(decoded.accepts[0].asset).toBe('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')
      expect(decoded.accepts[0].maxTimeoutSeconds).toBe(3600)
      expect(decoded.accepts[0].extra.facilitatorUrl).toBe('https://x402.org/facilitator')
      expect(decoded.resource?.url).toBe('/api/test')
    })

    it('includes human-readable body for backward compat', async () => {
      const rail = createX402Rail({
        receiverAddress,
        network: 'base',
        facilitator: mockFacilitator(),
      })
      const fragment = await rail.challenge('/api/test', { usd: 5 })
      const x402 = fragment.body.x402 as Record<string, unknown>
      expect(x402.receiver).toBe(receiverAddress)
      expect(x402.network).toBe('base')
      expect(x402.amount_usd).toBe(5)
      expect(x402.version).toBe(X402_VERSION)
    })

    it('uses custom maxTimeoutSeconds', async () => {
      const rail = createX402Rail({
        receiverAddress,
        network: 'base',
        facilitator: mockFacilitator(),
        maxTimeoutSeconds: 60,
      })
      const fragment = await rail.challenge('/api/test', { usd: 5 })
      const decoded = JSON.parse(Buffer.from(fragment.headers['Payment-Required'], 'base64').toString()) as X402ChallengeWire
      expect(decoded.accepts[0].maxTimeoutSeconds).toBe(60)
    })
  })

  describe('verify (v2 PAYMENT-SIGNATURE)', () => {
    it('verifies valid v2 payment and normalises to internal format', async () => {
      const storage = memoryStorage()
      const facilitator = mockFacilitator()
      const rail = createX402Rail({
        receiverAddress,
        network: 'base',
        facilitator,
        creditMode: true,
        storage,
      })

      const result = await rail.verify(makeRequest({
        'payment-signature': encodeV2Payment(),
      }), { usd: 500 })

      expect(result.authenticated).toBe(true)
      expect(result.paymentId).toBe(txHash)
      expect(result.mode).toBe('credit')
      expect(result.creditBalance).toBe(500)
      expect(result.currency).toBe('usd')

      // Facilitator received normalised flat payload plus the advertised requirements
      expect(facilitator.verify).toHaveBeenCalledWith(expect.objectContaining({
        signature,
        sender,
        amount: 500,
        network: 'eip155:8453',
        nonce,
      }), expect.objectContaining({
        scheme: 'exact',
        network: 'eip155:8453',
        amount: '5000000',
        payTo: receiverAddress,
      }))
    })

    it('rejects malformed base64 in payment-signature', async () => {
      const rail = createX402Rail({
        receiverAddress,
        network: 'base',
        facilitator: mockFacilitator(),
      })
      const result = await rail.verify(makeRequest({ 'payment-signature': 'not-valid-base64!!!' }), { usd: 500 })
      expect(result.authenticated).toBe(false)
    })

    it('rejects v2 payload missing authorization', async () => {
      const rail = createX402Rail({
        receiverAddress,
        network: 'base',
        facilitator: mockFacilitator(),
      })
      const wire = { x402Version: 2, payload: { signature: 'sig' } }
      const encoded = Buffer.from(JSON.stringify(wire)).toString('base64')
      const result = await rail.verify(makeRequest({ 'payment-signature': encoded }), { usd: 500 })
      expect(result.authenticated).toBe(false)
    })
  })

  describe('verify (legacy X-Payment)', () => {
    it('verifies valid legacy payment (credit mode) and persists credits', async () => {
      const storage = memoryStorage()
      const facilitator = mockFacilitator()
      const rail = createX402Rail({
        receiverAddress,
        network: 'base',
        facilitator,
        creditMode: true,
        storage,
      })

      const payload = JSON.stringify({
        signature: 'sig', sender: '0xs', amount: 500, network: 'base', nonce: 'n1',
      })
      const result = await rail.verify(makeRequest({ 'x-payment': payload }), { usd: 500 })

      expect(result.authenticated).toBe(true)
      expect(result.paymentId).toBe(txHash)
      expect(result.mode).toBe('credit')
      expect(result.creditBalance).toBe(500)
      expect(result.currency).toBe('usd')
      expect(storage.balance(txHash, 'usd')).toBe(500)
      expect(storage.isSettled(txHash)).toBe(true)
    })

    it('keeps the transaction reference in the opt-in callback when crediting fails', async () => {
      const onCreditFailure = vi.fn().mockRejectedValue(new Error('private callback detail'))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const storage = memoryStorage()
      storage.settleWithCredit = () => { throw new Error('disk I/O error') }
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const rail = createX402Rail({
        onCreditFailure,
        receiverAddress,
        network: 'base',
        facilitator: mockFacilitator(),
        creditMode: true,
        storage,
      })

      const payload = JSON.stringify({
        signature: 'sig', sender: '0xs', amount: 500, network: 'base', nonce: 'n1',
      })
      await expect(rail.verify(makeRequest({ 'x-payment': payload }), { usd: 500 })).rejects.toThrow('disk I/O error')

      expect(error).toHaveBeenCalledOnce()
      expect(error.mock.calls).toEqual([['[toll-booth] x402: settlement reported. Reconcile the local credit.']])
      expect(onCreditFailure).toHaveBeenCalledExactlyOnceWith({ txHash })
      await vi.waitFor(() => expect(warn.mock.calls).toEqual([['[toll-booth] Event observer failed']]))
      warn.mockRestore()
      error.mockRestore()
    })

    it('stays quiet when the facilitator itself fails', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const facilitator: X402Facilitator = { verify: vi.fn().mockRejectedValue(new Error('network down')) }
      const onCreditFailure = vi.fn()
      const rail = createX402Rail({ receiverAddress, network: 'base', facilitator, onCreditFailure, creditMode: true, storage: memoryStorage() })

      const payload = JSON.stringify({
        signature: 'sig', sender: '0xs', amount: 500, network: 'base', nonce: 'n1',
      })
      expect((await rail.verify(makeRequest({ 'x-payment': payload }), { usd: 500 })).authenticated).toBe(false)
      expect(error).not.toHaveBeenCalled()
      expect(onCreditFailure).not.toHaveBeenCalled()
      error.mockRestore()
    })

    it('credit mode without storage still returns creditBalance from facilitator', async () => {
      const rail = createX402Rail({
        receiverAddress,
        network: 'base',
        facilitator: mockFacilitator(),
        creditMode: true,
      })

      const payload = JSON.stringify({
        signature: 'sig', sender: '0xs', amount: 500, network: 'base', nonce: 'n1',
      })
      const result = await rail.verify(makeRequest({ 'x-payment': payload }), { usd: 500 })

      expect(result.authenticated).toBe(true)
      expect(result.creditBalance).toBe(500)
    })

    it('verifies valid payment (per-request mode)', async () => {
      const rail = createX402Rail({
        receiverAddress,
        network: 'base',
        facilitator: mockFacilitator(),
        creditMode: false,
      })

      const payload = JSON.stringify({
        signature: 'sig', sender: '0xs', amount: 500, network: 'base', nonce: 'n1',
      })
      const result = await rail.verify(makeRequest({ 'x-payment': payload }), { usd: 500 })
      expect(result.mode).toBe('per-request')
      expect(result.creditBalance).toBeUndefined()
    })

    it('rejects invalid payment', async () => {
      const facilitator: X402Facilitator = {
        verify: vi.fn().mockResolvedValue({ valid: false, txHash: '', amount: 0, sender: '' }),
      }
      const rail = createX402Rail({
        receiverAddress, network: 'base', facilitator,
      })

      const payload = JSON.stringify({
        signature: 'bad', sender: '0xs', amount: 500, network: 'base', nonce: 'n1',
      })
      const result = await rail.verify(makeRequest({ 'x-payment': payload }), { usd: 500 })
      expect(result.authenticated).toBe(false)
    })

    it('rejects when facilitator throws', async () => {
      const facilitator: X402Facilitator = {
        verify: vi.fn().mockRejectedValue(new Error('network timeout')),
      }
      const rail = createX402Rail({
        receiverAddress, network: 'base', facilitator,
      })

      const payload = JSON.stringify({
        signature: 'sig', sender: '0xs', amount: 500, network: 'base', nonce: 'n1',
      })
      const result = await rail.verify(makeRequest({ 'x-payment': payload }), { usd: 500 })
      expect(result.authenticated).toBe(false)
    })

    it('rejects malformed x-payment header', async () => {
      const rail = createX402Rail({
        receiverAddress, network: 'base', facilitator: mockFacilitator(),
      })
      const result = await rail.verify(makeRequest({ 'x-payment': 'not-json' }), { usd: 500 })
      expect(result.authenticated).toBe(false)
    })

    it('rejects x-payment missing required fields without calling facilitator', async () => {
      const facilitator = mockFacilitator()
      const rail = createX402Rail({
        receiverAddress, network: 'base', facilitator,
      })

      const incomplete = JSON.stringify({ sender: '0xs', amount: 500, network: 'base', nonce: 'n1' })
      const result = await rail.verify(makeRequest({ 'x-payment': incomplete }), { usd: 500 })
      expect(result.authenticated).toBe(false)
      expect(facilitator.verify).not.toHaveBeenCalled()
    })

    it('rejects x-payment with non-positive amount without calling facilitator', async () => {
      const facilitator = mockFacilitator()
      const rail = createX402Rail({
        receiverAddress, network: 'base', facilitator,
      })

      const negativeAmount = JSON.stringify({
        signature: 'sig', sender: '0xs', amount: -100, network: 'base', nonce: 'n1',
      })
      const result = await rail.verify(makeRequest({ 'x-payment': negativeAmount }), { usd: 500 })
      expect(result.authenticated).toBe(false)
      expect(facilitator.verify).not.toHaveBeenCalled()
    })

    it('rejects x-payment with non-finite amount', async () => {
      const facilitator = mockFacilitator()
      const rail = createX402Rail({
        receiverAddress, network: 'base', facilitator,
      })

      const result = await rail.verify(makeRequest({
        'x-payment': '{"signature":"sig","sender":"0xs","amount":"NaN","network":"base","nonce":"n1"}',
      }), { usd: 500 })
      expect(result.authenticated).toBe(false)
      expect(facilitator.verify).not.toHaveBeenCalled()
    })
  })

  describe('v2 takes precedence over legacy', () => {
    it('prefers payment-signature over x-payment when both present', async () => {
      const facilitator = mockFacilitator()
      const rail = createX402Rail({
        receiverAddress,
        network: 'base',
        facilitator,
        creditMode: false,
      })

      const v2Header = encodeV2Payment({ from: sender, value: '5000000' })
      const legacyHeader = JSON.stringify({
        signature: 'legacy', sender: '0xlegacy', amount: 100, network: 'base', nonce: 'n',
      })

      await rail.verify(makeRequest({
        'payment-signature': v2Header,
        'x-payment': legacyHeader,
      }), { usd: 500 })

      // Should have used the v2 sender, not the legacy one
      expect(facilitator.verify).toHaveBeenCalledWith(expect.objectContaining({
        sender,
      }), expect.anything())
    })
  })

  describe('payment requirements enforcement', () => {
    const makeRail = (facilitator: X402Facilitator) => createX402Rail({
      receiverAddress, network: 'base', facilitator,
    })

    it('rejects a validly signed underpayment (1-cent transfer on a $10 route)', async () => {
      const facilitator = mockFacilitator({ amount: 1 })
      const rail = makeRail(facilitator)

      const payload = JSON.stringify({
        signature: 'sig', sender: '0xs', amount: 1, network: 'base', nonce: 'n1',
      })
      const result = await rail.verify(makeRequest({ 'x-payment': payload }), { usd: 1000 })
      expect(result.authenticated).toBe(false)
      // Underpayment must never reach the facilitator
      expect(facilitator.verify).not.toHaveBeenCalled()
    })

    it('rejects an attacker-controlled network that does not match requirements', async () => {
      const facilitator = mockFacilitator()
      const rail = makeRail(facilitator)

      const result = await rail.verify(makeRequest({
        'payment-signature': encodeV2Payment({ network: 'base-sepolia' }),
      }), { usd: 500 })
      expect(result.authenticated).toBe(false)
      expect(facilitator.verify).not.toHaveBeenCalled()
    })

    it('rejects when the facilitator reports a settled amount below the price', async () => {
      const facilitator = mockFacilitator({ amount: 1 })
      const rail = makeRail(facilitator)

      // Payload claims the full price, but the facilitator settled less
      const result = await rail.verify(makeRequest({
        'payment-signature': encodeV2Payment(),
      }), { usd: 1000 })
      // Payload amount (500) is also below price — rejected before facilitator
      expect(result.authenticated).toBe(false)
    })

    it('rejects when the facilitator verifies but settles less than the price', async () => {
      const facilitator = mockFacilitator({ amount: 400 })
      const rail = makeRail(facilitator)

      const result = await rail.verify(makeRequest({
        'payment-signature': encodeV2Payment(),
      }), { usd: 500 })
      expect(result.authenticated).toBe(false)
      expect(facilitator.verify).toHaveBeenCalled()
    })

    it('rejects a payTo that does not match the receiver', async () => {
      const facilitator = mockFacilitator()
      const rail = makeRail(facilitator)

      const wire: X402PaymentWire = {
        x402Version: X402_VERSION,
        accepted: {
          scheme: 'exact',
          network: 'base',
          amount: '500',
          asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          payTo: '0xattacker',
          maxTimeoutSeconds: 3600,
          extra: { name: 'USD Coin', version: '2' },
        },
        payload: {
          signature,
          authorization: {
            from: sender, to: '0xattacker', value: '500',
            validAfter: '0', validBefore: '9999999999', nonce: nonce,
          },
        },
      }
      const header = Buffer.from(JSON.stringify(wire)).toString('base64')
      const result = await rail.verify(makeRequest({ 'payment-signature': header }), { usd: 500 })
      expect(result.authenticated).toBe(false)
      expect(facilitator.verify).not.toHaveBeenCalled()
    })

    it('fails closed when no price is provided', async () => {
      const facilitator = mockFacilitator()
      const rail = makeRail(facilitator)

      const result = await rail.verify(makeRequest({
        'payment-signature': encodeV2Payment(),
      }))
      expect(result.authenticated).toBe(false)
      expect(facilitator.verify).not.toHaveBeenCalled()
    })
  })

  describe('properties', () => {
    it('type is x402', () => {
      const rail = createX402Rail({
        receiverAddress, network: 'base', facilitator: mockFacilitator(),
      })
      expect(rail.type).toBe('x402')
    })

    it('creditSupported is true', () => {
      const rail = createX402Rail({
        receiverAddress, network: 'base', facilitator: mockFacilitator(),
      })
      expect(rail.creditSupported).toBe(true)
    })
  })
})

describe('X402Rail empty txHash (reusable payment)', () => {
  for (const txHash of ['', '   ', 'a\r\nb', undefined as unknown as string]) {
    it(`rejects a valid facilitator result with txHash ${JSON.stringify(txHash)}`, async () => {
      const storage = memoryStorage()
      const rail = createX402Rail({
        receiverAddress, network: 'base', facilitator: mockFacilitator({ txHash }), storage,
      })
      const result = await rail.verify(makeRequest({ 'payment-signature': encodeV2Payment() }), { usd: 500 })
      expect(result.authenticated).toBe(false)
    })
  }

  it('ends the request in an error, not a new offer, when crediting fails after settlement', async () => {
    const { createTollBooth } = await import('./toll-booth.js')
    const storage = memoryStorage()
    storage.settle = () => { throw new Error('disk I/O error') }
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const rail = createX402Rail({ receiverAddress, network: 'base', facilitator: mockFacilitator(), storage })
    const engine = createTollBooth({
      storage, pricing: { '/api/test': { usd: 500 } }, upstream: 'http://u.test', rootKey: 'a'.repeat(64), rails: [rail],
    })

    await expect(engine.handle(makeRequest({ 'payment-signature': encodeV2Payment() }))).rejects.toThrow('disk I/O error')
    expect(error.mock.calls).toEqual([['[toll-booth] x402: settlement reported. Reconcile the local credit.']])
    error.mockRestore()
  })

  it('cannot be replayed through the engine when the facilitator omits the txHash', async () => {
    const { createTollBooth } = await import('./toll-booth.js')
    const storage = memoryStorage()
    const rail = createX402Rail({
      receiverAddress, network: 'base', facilitator: mockFacilitator({ txHash: '' }), storage,
    })
    const engine = createTollBooth({
      storage, pricing: { '/api/test': { usd: 100 } }, upstream: 'http://u.test', rootKey: 'a'.repeat(64), rails: [rail],
    })
    for (let i = 0; i < 3; i++) {
      const res = await engine.handle(makeRequest({ 'payment-signature': encodeV2Payment() }))
      expect(res.action).not.toBe('proxy')
    }
  })
})
