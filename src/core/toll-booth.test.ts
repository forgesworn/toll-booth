import { simulatedInvoice } from '../backends/simulator.js'
// src/core/toll-booth.test.ts
import { describe, it, expect, vi } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import { createTollBooth } from './toll-booth.js'
import { mintMacaroon } from '../macaroon.js'
import { memoryStorage } from '../storage/memory.js'
import type { LightningBackend } from '../types.js'
import type { TollBoothRequest, TollBoothCoreConfig } from './types.js'

const ROOT_KEY = 'a'.repeat(64)

function mockBackend(): LightningBackend {
  return {
    createInvoice: vi.fn().mockResolvedValue({
      bolt11: 'lnbc100n1mock...',
      paymentHash: 'b'.repeat(64),
    }),
    checkInvoice: vi.fn().mockResolvedValue({ paid: true, preimage: 'c'.repeat(64) }),
  }
}

function uniqueHashBackend(): LightningBackend {
  let counter = 0
  return {
    createInvoice: vi.fn().mockImplementation(async () => {
      counter += 1
      return {
        bolt11: `lnbc100n1mock_${counter}`,
        paymentHash: counter.toString(16).padStart(64, '0'),
      }
    }),
    checkInvoice: vi.fn().mockResolvedValue({ paid: false }),
  }
}

function makePreimageAndHash(): { preimage: string; paymentHash: string } {
  const preimage = randomBytes(32).toString('hex')
  const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex')
  return { preimage, paymentHash }
}

function makeRequest(overrides: Partial<TollBoothRequest> = {}): TollBoothRequest {
  return {
    method: 'POST',
    path: '/route',
    headers: {},
    ip: '127.0.0.1',
    ...overrides,
  }
}

function makeConfig(overrides: Partial<TollBoothCoreConfig> = {}): TollBoothCoreConfig {
  return {
    backend: mockBackend(),
    storage: memoryStorage(),
    pricing: { '/route': 10, '/isochrone': 5 },
    upstream: 'http://localhost:8002',
    rootKey: ROOT_KEY,
    ...overrides,
  }
}

describe('TollBoothEngine (core)', () => {
  it('passes unpriced routes through', async () => {
    const engine = createTollBooth(makeConfig())
    const result = await engine.handle(makeRequest({ path: '/health' }))
    expect(result.action).toBe('pass')
    expect(result).toHaveProperty('upstream', 'http://localhost:8002')
  })

  it('issues 402 challenge for priced route without auth', async () => {
    const engine = createTollBooth(makeConfig())
    const result = await engine.handle(makeRequest())
    expect(result.action).toBe('challenge')
    if (result.action === 'challenge') {
      expect(result.status).toBe(402)
      expect(result.headers['WWW-Authenticate']).toMatch(/^L402 /)
      const l402 = result.body.l402 as Record<string, unknown>
      expect(l402).toHaveProperty('invoice')
      expect(l402).toHaveProperty('macaroon')
      expect(l402).toHaveProperty('payment_hash')
    }
  })

  it('allows free tier requests', async () => {
    const engine = createTollBooth(makeConfig({ freeTier: { requestsPerDay: 5 } }))
    const result = await engine.handle(makeRequest())
    expect(result.action).toBe('proxy')
    if (result.action === 'proxy') {
      expect(result.freeRemaining).toBe(4)
    }
  })

  it('challenges after free tier exhausted', async () => {
    const config = makeConfig({ freeTier: { requestsPerDay: 2 } })
    const engine = createTollBooth(config)

    // Exhaust free tier
    await engine.handle(makeRequest({ ip: '1.2.3.4' }))
    await engine.handle(makeRequest({ ip: '1.2.3.4' }))

    const result = await engine.handle(makeRequest({ ip: '1.2.3.4' }))
    expect(result.action).toBe('challenge')
  })

  it('authorises valid L402 token and debits credit', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const config = makeConfig({ storage })
    const engine = createTollBooth(config)

    // Mint macaroon with 1000 sats credit
    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)
    const req = makeRequest({
      headers: { authorization: `L402 ${macaroon}:${preimage}` },
    })

    const result = await engine.handle(req)
    expect(result.action).toBe('proxy')
    if (result.action === 'proxy') {
      expect(result.creditBalance).toBe(990) // 1000 - 10 cost
    }
  })

  it('rejects invalid preimage (falls through to challenge)', async () => {
    const { paymentHash } = makePreimageAndHash()
    const wrongPreimage = 'ff'.repeat(32)

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)
    const engine = createTollBooth(makeConfig())

    const result = await engine.handle(makeRequest({
      headers: { authorization: `L402 ${macaroon}:${wrongPreimage}` },
    }))
    expect(result.action).toBe('challenge')
  })

  it('credits on first valid preimage presentation (onPayment fired once)', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const onPayment = vi.fn()
    const config = makeConfig({ storage, onPayment })
    const engine = createTollBooth(config)

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)
    const req = makeRequest({
      headers: { authorization: `L402 ${macaroon}:${preimage}` },
    })

    // First request — credits and fires onPayment
    await engine.handle(req)
    expect(onPayment).toHaveBeenCalledTimes(1)
    expect(onPayment).toHaveBeenCalledWith(
      expect.objectContaining({ paymentHash, amountSats: 1000 }),
    )

    // Second request — no new credit, no second onPayment
    await engine.handle(req)
    expect(onPayment).toHaveBeenCalledTimes(1)
  })

  it('fires onRequest callback (authenticated: false for free tier)', async () => {
    const onRequest = vi.fn()
    const engine = createTollBooth(makeConfig({
      freeTier: { requestsPerDay: 5 },
      onRequest,
    }))

    await engine.handle(makeRequest())
    expect(onRequest).toHaveBeenCalledTimes(1)
    expect(onRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: '/route',
        authenticated: false,
        satsDeducted: 0,
      }),
    )
  })

  it('fires onChallenge callback', async () => {
    const onChallenge = vi.fn()
    const engine = createTollBooth(makeConfig({ onChallenge }))

    await engine.handle(makeRequest())
    expect(onChallenge).toHaveBeenCalledTimes(1)
    expect(onChallenge).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: '/route',
        amountSats: 1000,
      }),
    )
  })

  it('does not re-credit after balance is drained to zero (replay protection)', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const onPayment = vi.fn()
    const config = makeConfig({
      storage,
      onPayment,
      pricing: { '/route': 1000 }, // cost equals full credit
    })
    const engine = createTollBooth(config)

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)
    const req = makeRequest({
      headers: { authorization: `L402 ${macaroon}:${preimage}` },
    })

    // First request: settles, credits 1000, debits 1000 → balance 0
    const r1 = await engine.handle(req)
    expect(r1.action).toBe('proxy')
    if (r1.action === 'proxy') expect(r1.creditBalance).toBe(0)
    expect(onPayment).toHaveBeenCalledTimes(1)

    // Replay after drain: should NOT re-credit — must reject (insufficient balance)
    const r2 = await engine.handle(req)
    expect(r2.action).toBe('challenge') // falls through: 0 balance, no re-credit
    expect(onPayment).toHaveBeenCalledTimes(1) // still only once
  })

  it('accepts settled macaroon only with settlement secret (Cashu path)', async () => {
    const { paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const config = makeConfig({ storage })
    const engine = createTollBooth(config)

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)
    const settlementSecret = 'cashu-settlement-secret'

    // Simulate Cashu settlement: settle + credit with settlement secret.
    storage.settleWithCredit(paymentHash, 1000, settlementSecret)

    // Placeholder suffix should be rejected.
    const req = makeRequest({
      headers: { authorization: `L402 ${macaroon}:settled` },
    })
    const rejected = await engine.handle(req)
    expect(rejected.action).toBe('challenge')

    // Settlement secret suffix should authorise.
    const okReq = makeRequest({
      headers: { authorization: `L402 ${macaroon}:${settlementSecret}` },
    })

    const result = await engine.handle(okReq)
    expect(result.action).toBe('proxy')
    if (result.action === 'proxy') expect(result.creditBalance).toBe(990)
  })

  it('rejects attacker who records macaroon from 402 and waits for settlement', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({ storage }))

    // Attacker observes the macaroon from the 402 challenge
    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)

    // Legitimate user settles via Lightning (stores preimage as secret)
    storage.settleWithCredit(paymentHash, 1000, preimage)

    // Attacker tries various guesses — all should fail
    for (const fakeProof of ['settled', 'x'.repeat(64), '', 'garbage']) {
      const req = makeRequest({
        headers: { authorization: `L402 ${macaroon}:${fakeProof}` },
      })
      const result = await engine.handle(req)
      expect(result.action).toBe('challenge')
    }

    // Only the real preimage works
    const req = makeRequest({
      headers: { authorization: `L402 ${macaroon}:${preimage}` },
    })
    const result = await engine.handle(req)
    expect(result.action).toBe('proxy')
  })

  it('proxy result includes paymentHash and estimatedCost', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({ storage }))

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)
    const result = await engine.handle(makeRequest({
      headers: { authorization: `L402 ${macaroon}:${preimage}` },
    }))

    expect(result.action).toBe('proxy')
    if (result.action === 'proxy') {
      expect(result.paymentHash).toBe(paymentHash)
      expect(result.estimatedCost).toBe(10)
    }
  })
})

describe('reconcile', () => {
  it('refunds when actual cost is less than estimated', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({ storage, pricing: { '/route': 100 } }))

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)
    const req = makeRequest({ headers: { authorization: `L402 ${macaroon}:${preimage}` } })

    await engine.handle(req)

    const result = engine.reconcile(paymentHash, 30)
    expect(result.adjusted).toBe(true)
    expect(result.delta).toBe(70)
    expect(result.newBalance).toBe(970)
  })

  it('charges more when actual cost exceeds estimate', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({ storage, pricing: { '/route': 10 } }))

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)
    const req = makeRequest({ headers: { authorization: `L402 ${macaroon}:${preimage}` } })

    await engine.handle(req)

    const result = engine.reconcile(paymentHash, 50)
    expect(result.adjusted).toBe(true)
    expect(result.delta).toBe(-40)
    expect(result.newBalance).toBe(950)
  })

  it('clamps to zero on over-charge', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({ storage, pricing: { '/route': 10 } }))

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 50)
    const req = makeRequest({ headers: { authorization: `L402 ${macaroon}:${preimage}` } })

    await engine.handle(req)

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = engine.reconcile(paymentHash, 100)
      expect(result.adjusted).toBe(true)
      expect(result.newBalance).toBe(0)
      expect(warn).not.toHaveBeenCalled()
    } finally { warn.mockRestore() }
  })

  it('no-ops when actual equals estimated', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({ storage, pricing: { '/route': 10 } }))

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)
    const req = makeRequest({ headers: { authorization: `L402 ${macaroon}:${preimage}` } })

    await engine.handle(req)

    const result = engine.reconcile(paymentHash, 10)
    expect(result.adjusted).toBe(false)
    expect(result.delta).toBe(0)
    expect(result.newBalance).toBe(990)
  })
})

describe('reconcile: one estimate per request', () => {
  function credit(storage = memoryStorage(), balance = 1000) {
    const { preimage, paymentHash } = makePreimageAndHash()
    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, balance)
    return { storage, paymentHash, authorization: `L402 ${macaroon}:${preimage}` }
  }

  it('settles concurrent requests on one credential against their own price', async () => {
    const { storage, paymentHash, authorization } = credit()
    const engine = createTollBooth(makeConfig({ storage, pricing: { '/dear': 500, '/cheap': 1 } }))

    const dear = await engine.handle(makeRequest({ path: '/dear', headers: { authorization } }))
    const cheap = await engine.handle(makeRequest({ path: '/cheap', headers: { authorization } }))
    if (dear.action !== 'proxy' || cheap.action !== 'proxy') throw new Error('expected proxy')
    expect(storage.balance(paymentHash)).toBe(499)
    expect(dear.reconcileId).toBeDefined()
    expect(cheap.reconcileId).not.toBe(dear.reconcileId)

    // The cheap request reports 10: it owes 9 more, not a 490 refund
    // computed from the dear request's estimate.
    const r1 = engine.reconcile(paymentHash, 10, cheap.reconcileId)
    expect(r1.delta).toBe(-9)
    expect(r1.newBalance).toBe(490)

    const r2 = engine.reconcile(paymentHash, 500, dear.reconcileId)
    expect(r2.adjusted).toBe(false)
    expect(r2.newBalance).toBe(490)
  })

  it('refuses an ambiguous reconcile without a reconcile id', async () => {
    const { storage, paymentHash, authorization } = credit()
    const engine = createTollBooth(makeConfig({ storage, pricing: { '/dear': 500, '/cheap': 1 } }))
    await engine.handle(makeRequest({ path: '/dear', headers: { authorization } }))
    await engine.handle(makeRequest({ path: '/cheap', headers: { authorization } }))

    const result = engine.reconcile(paymentHash, 0)
    expect(result.adjusted).toBe(false)
    expect(storage.balance(paymentHash)).toBe(499)
  })

  it('reconciles each request at most once', async () => {
    const { storage, paymentHash, authorization } = credit()
    const engine = createTollBooth(makeConfig({ storage, pricing: { '/route': 100 } }))
    const res = await engine.handle(makeRequest({ headers: { authorization } }))
    if (res.action !== 'proxy') throw new Error('expected proxy')

    expect(engine.reconcile(paymentHash, 0, res.reconcileId).newBalance).toBe(1000)
    const again = engine.reconcile(paymentHash, 0, res.reconcileId)
    expect(again.adjusted).toBe(false)
    expect(storage.balance(paymentHash)).toBe(1000)
  })

  it('ignores a reconcile id issued for another payment hash', async () => {
    const a = credit()
    const b = credit(a.storage)
    const engine = createTollBooth(makeConfig({ storage: a.storage, pricing: { '/route': 100 } }))
    const resA = await engine.handle(makeRequest({ headers: { authorization: a.authorization } }))
    await engine.handle(makeRequest({ headers: { authorization: b.authorization } }))
    if (resA.action !== 'proxy') throw new Error('expected proxy')

    expect(engine.reconcile(b.paymentHash, 0, resA.reconcileId).adjusted).toBe(false)
    expect(a.storage.balance(b.paymentHash)).toBe(900)
  })

  it('does not mint credits for a per-request payment', async () => {
    const storage = memoryStorage()
    const paymentId = randomBytes(32).toString('hex')
    const engine = createTollBooth(makeConfig({
      storage,
      pricing: { '/route': 100 },
      rails: [{
        type: 'test',
        creditSupported: false,
        async challenge() { return { headers: {}, body: {} } },
        detect: () => true,
        verify: () => ({ authenticated: true, paymentId, mode: 'per-request', currency: 'sat' }),
      }],
    }))
    const res = await engine.handle(makeRequest())
    if (res.action !== 'proxy') throw new Error('expected proxy')
    expect(res.reconcileId).toBeUndefined()

    expect(engine.reconcile(paymentId, 0).adjusted).toBe(false)
    expect(storage.balance(paymentId)).toBe(0)
  })

  it('fires onPayment once per credential, even after reconciling', async () => {
    const onPayment = vi.fn()
    const { storage, paymentHash, authorization } = credit()
    const engine = createTollBooth(makeConfig({ storage, onPayment, pricing: { '/route': 10 } }))
    for (let i = 0; i < 3; i++) {
      const res = await engine.handle(makeRequest({ headers: { authorization } }))
      if (res.action !== 'proxy') throw new Error('expected proxy')
      engine.reconcile(paymentHash, 5, res.reconcileId)
    }
    expect(onPayment).toHaveBeenCalledTimes(1)
  })
})

describe('onPayment for a payment whose first request is refused', () => {
  const lightning = (creditSats: number) => {
    const { preimage, paymentHash } = makePreimageAndHash()
    return { paymentHash, authorization: `L402 ${mintMacaroon(ROOT_KEY, paymentHash, creditSats)}:${preimage}` }
  }

  it('reports it once, with the credited amount, however often the credential is used', async () => {
    const onPayment = vi.fn()
    const { paymentHash, authorization } = lightning(5)
    const engine = createTollBooth(makeConfig({ onPayment, pricing: { '/route': 10, '/cheap': 2 } }))
    for (const path of ['/route', '/route', '/cheap', '/cheap', '/route']) {
      const result = await engine.handle(makeRequest({ path, headers: { authorization } }))
      expect(result.action).toBe(path === '/cheap' ? 'proxy' : 'challenge')
    }
    expect(onPayment).toHaveBeenCalledTimes(1)
    expect(onPayment).toHaveBeenCalledWith(expect.objectContaining({
      paymentHash, amount: 5, amountSats: 5, currency: 'sat', rail: 'l402',
    }))
  })

  it('reports it when the route has no price in sats', async () => {
    const onPayment = vi.fn()
    const { paymentHash, authorization } = lightning(5)
    const engine = createTollBooth(makeConfig({ onPayment, pricing: { '/route': { usd: 3 } } }))
    expect((await engine.handle(makeRequest({ headers: { authorization } }))).action).toBe('challenge')
    expect(onPayment.mock.calls).toEqual([[expect.objectContaining({ paymentHash, amount: 5 })]])
  })

  it('reports it when the debit throws', async () => {
    const onPayment = vi.fn()
    const storage = memoryStorage()
    storage.debit = () => { throw new Error('disk full') }
    const engine = createTollBooth(makeConfig({ storage, onPayment }))
    await expect(engine.handle(makeRequest({ headers: { authorization: lightning(1000).authorization } }))).rejects.toThrow('disk full')
    expect(onPayment).toHaveBeenCalledTimes(1)
  })

  it('reports nothing for credit that an earlier process granted', async () => {
    const onPayment = vi.fn()
    const storage = memoryStorage()
    const { authorization } = lightning(5)
    await createTollBooth(makeConfig({ storage })).handle(makeRequest({ headers: { authorization } }))
    await createTollBooth(makeConfig({ storage, onPayment })).handle(makeRequest({ headers: { authorization } }))
    expect(onPayment).not.toHaveBeenCalled()
  })

  // Only the engine marks a per-request payment as used, so a refused one can still be spent
  it.each([
    ['is too small', { amountPaid: 5 }, false, 'challenge', []],
    ['was used before', { amountPaid: 10 }, true, 'challenge', []],
    ['is accepted', { amountPaid: 10 }, false, 'proxy', [5]],
  ])('reports a per-request payment only when it is accepted: %s', async (_name, paid, used, action, amounts) => {
    const onPayment = vi.fn()
    const storage = memoryStorage()
    if (used) storage.settle('tx')
    const engine = createTollBooth(makeConfig({ storage, onPayment, rails: [{
      type: 'test', creditSupported: false, canChallenge: () => true, detect: () => true,
      challenge: async () => ({ headers: {}, body: {} }),
      verify: () => ({ authenticated: true, paymentId: 'tx', mode: 'per-request', currency: 'sat', settlement: { id: 'tx', amount: 5 }, ...paid }),
    }] }))
    expect((await engine.handle(makeRequest())).action).toBe(action)
    expect(onPayment.mock.calls.map(([event]) => event.amount)).toEqual(amounts)
  })

  // The IETF Payment charge rail, and custom rails from before `settlement` was added
  it.each([
    ['credit', {}, 5],
    ['credit, with the amount', { amountPaid: 4 }, 4],
    ['per-request', { mode: 'per-request', amountPaid: 4 }, 4],
  ] as const)('reports a payment once if its rail does not say what it settled: %s', async (_name, extra, amount) => {
    const onPayment = vi.fn()
    const storage = memoryStorage()
    storage.credit('note', 5)
    const engine = createTollBooth(makeConfig({ storage, onPayment, pricing: { '/route': 2 }, rails: [{
      type: 'test', creditSupported: true, canChallenge: () => true, detect: () => true,
      challenge: async () => ({ headers: {}, body: {} }),
      verify: () => ({ authenticated: true, paymentId: 'note', mode: 'credit', currency: 'sat', ...extra }),
    }] }))
    expect((await engine.handle(makeRequest())).action).toBe('proxy')
    await engine.handle(makeRequest())
    expect(onPayment.mock.calls).toEqual([[expect.objectContaining({ paymentHash: 'note', amount, rail: 'test' })]])
  })
})

describe('strictPricing', () => {
  it('challenges unpriced routes when strictPricing is true', async () => {
    const engine = createTollBooth(makeConfig({ strictPricing: true }))
    const result = await engine.handle(makeRequest({ path: '/unpriced-route' }))
    expect(result.action).toBe('challenge')
  })

  it('passes unpriced routes when strictPricing is false (default)', async () => {
    const engine = createTollBooth(makeConfig())
    const result = await engine.handle(makeRequest({ path: '/unpriced-route' }))
    expect(result.action).toBe('pass')
  })

  it('uses defaultInvoiceAmount as cost for unpriced routes under strictPricing', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({
      storage,
      strictPricing: true,
      defaultInvoiceAmount: 50,
    }))

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)
    const req = makeRequest({
      path: '/unpriced-route',
      headers: { authorization: `L402 ${macaroon}:${preimage}` },
    })

    const result = await engine.handle(req)
    expect(result.action).toBe('proxy')
    if (result.action === 'proxy') {
      // 1000 credit - 50 cost (defaultInvoiceAmount) = 950
      expect(result.creditBalance).toBe(950)
    }
  })
})

describe('caveat verification and forwarding', () => {
  it('rejects expired macaroon', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({ storage }))

    const past = new Date(Date.now() - 1000).toISOString()
    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000, [`expires = ${past}`])
    const result = await engine.handle(makeRequest({
      headers: { authorization: `L402 ${macaroon}:${preimage}` },
    }))
    expect(result.action).toBe('challenge')
  })

  it('rejects route-restricted macaroon on wrong path', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({ storage }))

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000, ['route = /other'])
    const result = await engine.handle(makeRequest({
      path: '/route',
      headers: { authorization: `L402 ${macaroon}:${preimage}` },
    }))
    expect(result.action).toBe('challenge')
  })

  it('forwards custom caveats as X-Toll-Caveat-* headers', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({ storage }))

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000, ['model = llama3', 'plan = premium'])
    const result = await engine.handle(makeRequest({
      headers: { authorization: `L402 ${macaroon}:${preimage}` },
    }))

    expect(result.action).toBe('proxy')
    if (result.action === 'proxy') {
      expect(result.headers['X-Toll-Caveat-Model']).toBe('llama3')
      expect(result.headers['X-Toll-Caveat-Plan']).toBe('premium')
    }
  })
})

describe('Cashu-only mode (no Lightning backend)', () => {
  function makeCashuConfig(overrides: Partial<TollBoothCoreConfig> = {}): TollBoothCoreConfig {
    return {
      backend: undefined,
      storage: memoryStorage(),
      pricing: { '/route': 10 },
      upstream: 'http://localhost:8002',
      rootKey: ROOT_KEY,
      ...overrides,
    }
  }

  it('issues 402 challenge with synthetic payment hash and no bolt11', async () => {
    const engine = createTollBooth(makeCashuConfig())
    const result = await engine.handle(makeRequest())

    expect(result.action).toBe('challenge')
    if (result.action === 'challenge') {
      expect(result.status).toBe(402)
      expect(result.headers['WWW-Authenticate']).toMatch(/^L402 macaroon="/)
      // Body has l402.payment_hash but empty invoice
      const l402 = result.body.l402 as Record<string, unknown>
      expect(l402.payment_hash).toMatch(/^[0-9a-f]{64}$/)
      expect(l402.invoice).toBe('')
      expect(l402).toHaveProperty('macaroon')
    }
  })

  it('authorises access after Cashu settlement', async () => {
    const storage = memoryStorage()
    const engine = createTollBooth(makeCashuConfig({ storage }))

    // Get a challenge to obtain a payment hash and macaroon
    const challenge = await engine.handle(makeRequest())
    expect(challenge.action).toBe('challenge')
    if (challenge.action !== 'challenge') return

    const l402 = challenge.body.l402 as Record<string, unknown>
    const paymentHash = l402.payment_hash as string
    const macaroon = l402.macaroon as string

    // Simulate Cashu redemption: settle + credit with a secret suffix.
    const settlementSecret = 'cashu-settlement-secret'
    storage.settleWithCredit(paymentHash, 1000, settlementSecret)

    // Use macaroon with settlement secret suffix.
    const req = makeRequest({
      headers: { authorization: `L402 ${macaroon}:${settlementSecret}` },
    })

    const result = await engine.handle(req)
    expect(result.action).toBe('proxy')
    if (result.action === 'proxy') expect(result.creditBalance).toBe(990)
  })

  it('generates unique payment hashes per challenge', async () => {
    const engine = createTollBooth(makeCashuConfig())

    const r1 = await engine.handle(makeRequest())
    const r2 = await engine.handle(makeRequest())

    if (r1.action === 'challenge' && r2.action === 'challenge') {
      const l402_1 = r1.body.l402 as Record<string, unknown>
      const l402_2 = r2.body.l402 as Record<string, unknown>
      expect(l402_1.payment_hash).not.toBe(l402_2.payment_hash)
    }
  })
})

describe('tiered pricing', () => {
  const tieredPricing = {
    '/route': {
      default: 5,
      standard: 21,
      premium: 42,
    },
  }

  it('resolves default tier when no tier specified', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({ storage, pricing: tieredPricing }))

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)
    const result = await engine.handle(makeRequest({
      headers: { authorization: `L402 ${macaroon}:${preimage}` },
    }))

    expect(result.action).toBe('proxy')
    if (result.action === 'proxy') {
      // default tier = 5 sats, not 42 (premium)
      expect(result.creditBalance).toBe(995)
    }
  })

  it('resolves tier from req.tier field', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({ storage, pricing: tieredPricing }))

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)
    const result = await engine.handle(makeRequest({
      headers: { authorization: `L402 ${macaroon}:${preimage}` },
      tier: 'premium',
    }))

    expect(result.action).toBe('proxy')
    if (result.action === 'proxy') {
      // premium tier = 42 sats
      expect(result.creditBalance).toBe(958)
    }
  })

  it('returns challenge for unknown tier', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({ storage, pricing: tieredPricing }))

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)
    const result = await engine.handle(makeRequest({
      headers: { authorization: `L402 ${macaroon}:${preimage}` },
      tier: 'nonexistent',
    }))

    expect(result.action).toBe('challenge')
  })

  it('rejects tier names with invalid characters', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({ storage, pricing: tieredPricing }))

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)

    for (const badTier of ['UPPERCASE', 'has spaces', 'special!chars', '../traversal', 'a'.repeat(33)]) {
      const result = await engine.handle(makeRequest({
        headers: { authorization: `L402 ${macaroon}:${preimage}` },
        tier: badTier,
      }))
      expect(result.action).toBe('challenge')
    }
  })

  it('flat pricing still works unchanged (tier is undefined)', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({
      storage,
      pricing: { '/route': 10 },
    }))

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)
    const result = await engine.handle(makeRequest({
      headers: { authorization: `L402 ${macaroon}:${preimage}` },
    }))

    expect(result.action).toBe('proxy')
    if (result.action === 'proxy') {
      expect(result.creditBalance).toBe(990)
      expect(result.tier).toBeUndefined()
    }
  })

  it('dual-currency tiered pricing resolves correctly', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({
      storage,
      pricing: {
        '/route': {
          default: { sats: 5, usd: 1 },
          premium: { sats: 42, usd: 8 },
        },
      },
    }))

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)
    const result = await engine.handle(makeRequest({
      headers: { authorization: `L402 ${macaroon}:${preimage}` },
      tier: 'premium',
    }))

    expect(result.action).toBe('proxy')
    if (result.action === 'proxy') {
      // premium sats cost = 42
      expect(result.creditBalance).toBe(958)
      expect(result.tier).toBe('premium')
    }
  })

  it('tier included in RequestEvent callback', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const onRequest = vi.fn()
    const engine = createTollBooth(makeConfig({
      storage,
      pricing: tieredPricing,
      onRequest,
    }))

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)
    await engine.handle(makeRequest({
      headers: { authorization: `L402 ${macaroon}:${preimage}` },
      tier: 'standard',
    }))

    expect(onRequest).toHaveBeenCalledTimes(1)
    expect(onRequest).toHaveBeenCalledWith(
      expect.objectContaining({ tier: 'standard' }),
    )
  })

  it('X-Toll-Tier header in proxy result headers', async () => {
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({ storage, pricing: tieredPricing }))

    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000)
    const result = await engine.handle(makeRequest({
      headers: { authorization: `L402 ${macaroon}:${preimage}` },
      tier: 'premium',
    }))

    expect(result.action).toBe('proxy')
    if (result.action === 'proxy') {
      expect(result.headers['X-Toll-Tier']).toBe('premium')
    }
  })
})

describe('credit-based free tier', () => {
  it('allows credit-based free tier requests (deducts route cost)', async () => {
    const engine = createTollBooth(makeConfig({
      freeTier: { creditsPerDay: 100 },
      pricing: { '/route': 10 },
    }))
    const result = await engine.handle(makeRequest())
    expect(result.action).toBe('proxy')
    if (result.action === 'proxy') {
      expect(result.freeRemaining).toBe(90)
    }
  })

  it('challenges after credit-based free tier exhausted', async () => {
    const engine = createTollBooth(makeConfig({
      freeTier: { creditsPerDay: 5 },
      pricing: { '/route': 10 },
    }))
    const result = await engine.handle(makeRequest())
    expect(result.action).toBe('challenge')
  })

  it('credit-based free tier tracks cumulative usage across requests', async () => {
    const engine = createTollBooth(makeConfig({
      freeTier: { creditsPerDay: 25 },
      pricing: { '/route': 10 },
    }))
    const r1 = await engine.handle(makeRequest({ ip: '1.2.3.4' }))
    expect(r1.action).toBe('proxy')
    const r2 = await engine.handle(makeRequest({ ip: '1.2.3.4' }))
    expect(r2.action).toBe('proxy')
    const r3 = await engine.handle(makeRequest({ ip: '1.2.3.4' }))
    expect(r3.action).toBe('challenge')
  })

  it('credit-based free tier uses sats cost for dual-currency routes', async () => {
    const engine = createTollBooth(makeConfig({
      freeTier: { creditsPerDay: 50 },
      pricing: { '/route': { sats: 15, usd: 1 } },
    }))
    const result = await engine.handle(makeRequest())
    expect(result.action).toBe('proxy')
    if (result.action === 'proxy') {
      expect(result.freeRemaining).toBe(35)
    }
  })

  it('fires onRequest with satsDeducted for credit-based free tier', async () => {
    const onRequest = vi.fn()
    const engine = createTollBooth(makeConfig({
      freeTier: { creditsPerDay: 100 },
      pricing: { '/route': 10 },
      onRequest,
    }))
    await engine.handle(makeRequest())
    expect(onRequest).toHaveBeenCalledTimes(1)
    expect(onRequest).toHaveBeenCalledWith(expect.objectContaining({
      authenticated: false,
      satsDeducted: 10,
    }))
  })
})

describe('config validation and challenge tiers map', () => {
  it('throws if tiered route has no default key', () => {
    expect(() => createTollBooth(makeConfig({
      pricing: { '/route': { standard: 21, premium: 42 } as any },
    }))).toThrow(/default/)
  })

  it('challenge includes tiers map for tiered routes', async () => {
    const engine = createTollBooth(makeConfig({
      pricing: {
        '/route': { default: 5, standard: 21, premium: 42 },
      },
    }))

    const result = await engine.handle(makeRequest())
    expect(result.action).toBe('challenge')
    if (result.action === 'challenge') {
      expect(result.body.tiers).toEqual({
        default: { sats: 5 },
        standard: { sats: 21 },
        premium: { sats: 42 },
      })
    }
  })

  it('challenge omits tiers map for flat-priced routes', async () => {
    const engine = createTollBooth(makeConfig({
      pricing: { '/route': 10 },
    }))

    const result = await engine.handle(makeRequest())
    expect(result.action).toBe('challenge')
    if (result.action === 'challenge') {
      expect(result.body.tiers).toBeUndefined()
    }
  })
})

describe('geo-fence', () => {
  it('blocks requests from a blocked country', async () => {
    const engine = createTollBooth(makeConfig({
      blockedCountries: ['KP', 'IR'],
      countryHeader: 'CF-IPCountry',
    }))
    const result = await engine.handle(makeRequest({
      headers: { 'cf-ipcountry': 'KP' },
    }))
    expect(result.action).toBe('blocked')
    expect(result).toHaveProperty('status', 403)
    expect(result).toHaveProperty('body', { error: 'Forbidden' })
  })

  it('passes requests from an unblocked country', async () => {
    const engine = createTollBooth(makeConfig({
      blockedCountries: ['KP', 'IR'],
      countryHeader: 'CF-IPCountry',
    }))
    const result = await engine.handle(makeRequest({
      path: '/health',
      headers: { 'cf-ipcountry': 'GB' },
    }))
    expect(result.action).toBe('pass')
  })

  it('passes when country header is absent (fail-open)', async () => {
    const engine = createTollBooth(makeConfig({
      blockedCountries: ['KP', 'IR'],
      countryHeader: 'CF-IPCountry',
    }))
    const result = await engine.handle(makeRequest({ path: '/health' }))
    expect(result.action).toBe('pass')
  })

  it('skips check when blockedCountries is not configured', async () => {
    const engine = createTollBooth(makeConfig())
    const result = await engine.handle(makeRequest({
      path: '/health',
      headers: { 'cf-ipcountry': 'KP' },
    }))
    expect(result.action).toBe('pass')
  })

  it('defaults countryHeader to CF-IPCountry', async () => {
    const engine = createTollBooth(makeConfig({
      blockedCountries: ['KP'],
    }))
    const result = await engine.handle(makeRequest({
      headers: { 'cf-ipcountry': 'KP' },
    }))
    expect(result.action).toBe('blocked')
  })
})

describe('TollBoothEngine — invoiceRateLimit on 402 path', () => {
  it('returns 429 after maxPendingPerIp unpaid invoices from same IP', async () => {
    const engine = createTollBooth(makeConfig({
      backend: uniqueHashBackend(),
      freeTier: undefined,
      invoiceRateLimit: { maxPendingPerIp: 3 },
    }))

    const ip = '203.0.113.7'

    for (let i = 0; i < 3; i++) {
      const result = await engine.handle(makeRequest({ ip }))
      expect(result.action).toBe('challenge')
      expect(result.status).toBe(402)
    }

    const blocked = await engine.handle(makeRequest({ ip }))
    expect(blocked.action).toBe('challenge')
    expect(blocked.status).toBe(429)
    expect(blocked.headers?.['Retry-After']).toBe('3600')
  })

  it('does not rate-limit across distinct IPs', async () => {
    const engine = createTollBooth(makeConfig({
      backend: uniqueHashBackend(),
      freeTier: undefined,
      invoiceRateLimit: { maxPendingPerIp: 2 },
    }))

    for (let i = 0; i < 5; i++) {
      const result = await engine.handle(makeRequest({ ip: `198.51.100.${i}` }))
      expect(result.status).toBe(402)
    }
  })

  it('is disabled when invoiceRateLimit is not configured', async () => {
    const engine = createTollBooth(makeConfig({
      backend: uniqueHashBackend(),
      freeTier: undefined,
    }))

    for (let i = 0; i < 20; i++) {
      const result = await engine.handle(makeRequest({ ip: '203.0.113.99' }))
      expect(result.status).toBe(402)
    }
  })

  it('settling a pending invoice frees a slot for the same IP', async () => {
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({
      storage,
      backend: uniqueHashBackend(),
      freeTier: undefined,
      invoiceRateLimit: { maxPendingPerIp: 2 },
    }))

    const ip = '203.0.113.42'

    const first = await engine.handle(makeRequest({ ip }))
    const firstHash = (first.body as { l402: { payment_hash: string } }).l402.payment_hash
    expect(first.status).toBe(402)

    const second = await engine.handle(makeRequest({ ip }))
    expect(second.status).toBe(402)

    const blocked = await engine.handle(makeRequest({ ip }))
    expect(blocked.status).toBe(429)

    // Settle the first invoice — pending count for this IP drops to 1.
    expect(storage.settle(firstHash)).toBe(true)

    const allowedAgain = await engine.handle(makeRequest({ ip }))
    expect(allowedAgain.status).toBe(402)
  })

  it('does not call backend.createInvoice for a rate-limited request', async () => {
    const backend = uniqueHashBackend()
    const engine = createTollBooth(makeConfig({
      backend,
      freeTier: undefined,
      invoiceRateLimit: { maxPendingPerIp: 2 },
    }))

    const ip = '203.0.113.55'

    // Send exactly maxPendingPerIp requests — each should mint an invoice.
    for (let i = 0; i < 2; i++) {
      const result = await engine.handle(makeRequest({ ip }))
      expect(result.status).toBe(402)
    }
    expect((backend.createInvoice as ReturnType<typeof vi.fn>).mock.calls.length).toBe(2)

    // The next request must be rate-limited — createInvoice must NOT be called again.
    const blocked = await engine.handle(makeRequest({ ip }))
    expect(blocked.status).toBe(429)
    expect((backend.createInvoice as ReturnType<typeof vi.fn>).mock.calls.length).toBe(2)
  })
})

describe('agent-friendly 402 body', () => {
  it('includes booth and auth_hint when serviceName is configured', async () => {
    const engine = createTollBooth(makeConfig({
      serviceName: 'Lightning Graph API',
      description: 'Network intelligence and channel suggestions',
    }))
    const result = await engine.handle(makeRequest())
    expect(result.action).toBe('challenge')
    if (result.action !== 'challenge') return

    const body = result.body as Record<string, unknown>
    expect(body.booth).toEqual({
      name: 'Lightning Graph API',
      description: 'Network intelligence and channel suggestions',
    })
    expect(body.auth_hint).toBe(
      'L402: Pay the invoice, then send \u2014 Authorization: L402 <macaroon>:<preimage>',
    )
  })

  it('includes booth without description when only serviceName is set', async () => {
    const engine = createTollBooth(makeConfig({
      serviceName: 'Simple API',
    }))
    const result = await engine.handle(makeRequest())
    expect(result.action).toBe('challenge')
    if (result.action !== 'challenge') return

    const body = result.body as Record<string, unknown>
    expect(body.booth).toEqual({ name: 'Simple API' })
    expect(body.auth_hint).toBe(
      'L402: Pay the invoice, then send \u2014 Authorization: L402 <macaroon>:<preimage>',
    )
  })

  it('omits booth and auth_hint when serviceName is not configured', async () => {
    const engine = createTollBooth(makeConfig())
    const result = await engine.handle(makeRequest())
    expect(result.action).toBe('challenge')
    if (result.action !== 'challenge') return

    const body = result.body as Record<string, unknown>
    expect(body.booth).toBeUndefined()
    expect(body.auth_hint).toBeUndefined()
  })

  it('includes yields in credit_tiers when set', async () => {
    const engine = createTollBooth(makeConfig({
      creditTiers: [
        { amountSats: 10, creditSats: 10, label: 'Basic', yields: '1 request' },
        { amountSats: 100, creditSats: 110, label: 'Bulk' },
      ],
    }))
    const result = await engine.handle(makeRequest())
    expect(result.action).toBe('challenge')
    if (result.action !== 'challenge') return

    const tiers = result.body.credit_tiers as Array<Record<string, unknown>>
    expect(tiers[0].yields).toBe('1 request')
    expect(tiers[1].yields).toBeUndefined()
  })
})

// --- Security regression tests: path normalisation, currency mismatch, route binding ---

describe('path normalisation (paywall bypass)', () => {
  it('challenges trailing-slash variants of priced routes', async () => {
    const engine = createTollBooth(makeConfig())
    const result = await engine.handle(makeRequest({ path: '/route/' }))
    expect(result.action).toBe('challenge')
  })

  it('challenges duplicate-slash variants of priced routes', async () => {
    const engine = createTollBooth(makeConfig())
    const result = await engine.handle(makeRequest({ path: '//route' }))
    expect(result.action).toBe('challenge')
    const result2 = await engine.handle(makeRequest({ path: '/route//' }))
    expect(result2.action).toBe('challenge')
  })

  it('matches pricing case-insensitively so case-insensitive upstreams are not reachable for free', async () => {
    const engine = createTollBooth(makeConfig())
    for (const path of ['/ROUTE', '/Route', '/rOuTe/']) {
      const result = await engine.handle(makeRequest({ path }))
      expect(result.action, path).toBe('challenge')
    }
  })

  it('throws when pricing keys differ only by case', () => {
    expect(() => createTollBooth(makeConfig({ pricing: { '/a': 1, '/A': 2 } })))
      .toThrow(/collide/)
  })

  it('challenges dot-segment and percent-encoded variants of priced routes', async () => {
    const engine = createTollBooth(makeConfig({ pricing: { '/api/paid': 10 } }))
    for (const path of ['/x/../api/paid', '/api/./paid', '/api/%70aid', '/%61pi/paid', '/api/free/../paid']) {
      const result = await engine.handle(makeRequest({ path }))
      expect(result.action, path).toBe('challenge')
    }
  })

  it('rejects encoded dot segments, encoded slashes and backslashes with 400', async () => {
    const engine = createTollBooth(makeConfig({ pricing: { '/api/paid': 10 } }))
    for (const path of ['/x/%2e%2e/api/paid', '/x/.%2E/api/paid', '/api%2Fpaid', '/api%5cpaid', '/x\\..\\api/paid', '/api/%zz']) {
      const result = await engine.handle(makeRequest({ path }))
      expect(result.action, path).toBe('challenge')
      expect((result as { status: number }).status, path).toBe(400)
    }
  })

  it('rejects semicolon path parameters, literal or encoded, with 400', async () => {
    // Upstreams such as Tomcat strip `;params` before routing, so these would
    // otherwise be priced as unknown routes here and served as /api/paid there.
    const engine = createTollBooth(makeConfig({ pricing: { '/api/paid': 10, '/api/free': 0 } }))
    for (const path of ['/api/paid;x=1', '/api/paid;', '/api/free;/../paid', '/api/free/..;/paid', '/api;/paid', '/api/paid%3Bx=1', '/api/free/..%3b/paid']) {
      const result = await engine.handle(makeRequest({ path }))
      expect(result.action, path).toBe('challenge')
      expect((result as { status: number }).status, path).toBe(400)
    }
  })

  it('checks macaroon route caveats against the canonical path', async () => {
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({ storage, pricing: { '/api/free/x': 1, '/api/paid': 10 } }))
    const { preimage, paymentHash } = makePreimageAndHash()
    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 100, ['route = /api/free/*'])
    storage.settleWithCredit(paymentHash, 100, randomBytes(32).toString('hex'))
    const auth = { authorization: `L402 ${macaroon}:${preimage}` }

    const allowed = await engine.handle(makeRequest({ path: '/api/free/x', headers: auth }))
    expect(allowed.action).toBe('proxy')

    const escaped = await engine.handle(makeRequest({ path: '/api/free/../paid', headers: auth }))
    expect(escaped.action).toBe('challenge')
  })

  it('normalises pricing table keys so configured trailing slashes still match', async () => {
    const engine = createTollBooth(makeConfig({ pricing: { '/route/': 10 } }))
    const result = await engine.handle(makeRequest({ path: '/route' }))
    expect(result.action).toBe('challenge')
  })

  it('throws when pricing keys collide after normalisation', () => {
    expect(() => createTollBooth(makeConfig({ pricing: { '/a': 1, '/a/': 2 } })))
      .toThrow(/collide/)
  })

  it('warns once at startup when pricing is configured and strictPricing is off', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      createTollBooth(makeConfig())
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('strictPricing'))
      warn.mockClear()
      createTollBooth(makeConfig({ strictPricing: true }))
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('authenticates paid credentials on normalised path variants', async () => {
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({ storage }))
    const { preimage, paymentHash } = makePreimageAndHash()
    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 100)
    storage.settleWithCredit(paymentHash, 100, randomBytes(32).toString('hex'))

    const result = await engine.handle(makeRequest({
      path: '/route/',
      headers: { authorization: `L402 ${macaroon}:${preimage}` },
    }))
    expect(result.action).toBe('proxy')
  })
})

describe('x402 credential on sats-only route', () => {
  async function makeX402Engine() {
    const { createX402Rail } = await import('./x402-rail.js')
    const facilitator = {
      verify: vi.fn().mockResolvedValue({ valid: true, txHash: '0xabc', amount: 100, sender: '0xs' }),
    }
    const storage = memoryStorage()
    const engine = createTollBooth(makeConfig({
      pricing: { '/route': 21 },  // sats only
      rails: [createX402Rail({ receiverAddress: '0x' + '3'.repeat(40), network: 'base', facilitator, storage })],
      storage,
    }))
    return { engine, facilitator, storage }
  }

  it('rejects with a fresh challenge instead of proxying for free', async () => {
    const { engine, facilitator } = await makeX402Engine()
    const payment = JSON.stringify({ signature: 'sig', sender: '0xs', amount: 100, network: 'base', nonce: 'n1' })
    const result = await engine.handle(makeRequest({ headers: { 'x-payment': payment } }))
    expect(result.action).toBe('challenge')
    expect(facilitator.verify).not.toHaveBeenCalled()
  })

  it('does not settle the credential, so replay also gets a challenge', async () => {
    const { engine, storage } = await makeX402Engine()
    const payment = JSON.stringify({ signature: 'sig', sender: '0xs', amount: 100, network: 'base', nonce: 'n1' })
    await engine.handle(makeRequest({ headers: { 'x-payment': payment } }))
    const replay = await engine.handle(makeRequest({ headers: { 'x-payment': payment } }))
    expect(replay.action).toBe('challenge')
    expect(storage.isSettled('0xabc')).toBe(false)
  })
})

describe('IETF charge credential route binding', () => {
  async function makeIETFEngine() {
    const { createIETFPaymentRail } = await import('./ietf-payment.js')
    const { preimage, paymentHash } = makePreimageAndHash()
    const storage = memoryStorage()
    const backend: LightningBackend = {
      createInvoice: vi.fn().mockImplementation(async (amountSats: number) => ({
        bolt11: simulatedInvoice(amountSats, paymentHash, 'bc'),
        paymentHash,
      })),
      checkInvoice: vi.fn().mockResolvedValue({ paid: true, preimage }),
    }
    const rail = createIETFPaymentRail({
      hmacSecret: ROOT_KEY,
      realm: 'api.example.com',
      backend,
      storage,
    })
    const engine = createTollBooth(makeConfig({
      pricing: { '/cheap': 10, '/expensive': 1000 },
      rails: [rail],
      storage,
    }))
    return { engine, rail, storage, preimage, paymentHash }
  }

  function credentialFromChallenge(wwwAuth: string, preimage: string): string {
    const params: Record<string, string> = {}
    for (const match of wwwAuth.matchAll(/(\w+)="([^"]+)"/g)) {
      params[match[1]] = match[2]
    }
    return Buffer.from(JSON.stringify({
      challenge: {
        id: params.id, realm: params.realm, method: params.method,
        intent: params.intent, request: params.request, expires: params.expires,
      },
      payload: { preimage },
    })).toString('base64url')
  }

  it('rejects a cheap-route credential presented at an expensive route', async () => {
    const { engine, storage, preimage, paymentHash } = await makeIETFEngine()

    // Pay a 10-sat invoice for /cheap
    const challenge = await engine.handle(makeRequest({ path: '/cheap' }))
    expect(challenge.action).toBe('challenge')
    if (challenge.action !== 'challenge') return
    const credential = credentialFromChallenge(challenge.headers['WWW-Authenticate'], preimage)

    // Present it at /expensive — must be rejected and NOT settled
    const result = await engine.handle(makeRequest({
      path: '/expensive',
      headers: { authorization: `Payment ${credential}` },
    }))
    expect(result.action).toBe('challenge')
    expect(storage.isSettled(paymentHash)).toBe(false)
  })

  it('accepts the credential at its own route, then rejects replay', async () => {
    const { engine, preimage } = await makeIETFEngine()

    const challenge = await engine.handle(makeRequest({ path: '/cheap' }))
    if (challenge.action !== 'challenge') throw new Error('expected challenge')
    const credential = credentialFromChallenge(challenge.headers['WWW-Authenticate'], preimage)

    const first = await engine.handle(makeRequest({
      path: '/cheap',
      headers: { authorization: `Payment ${credential}` },
    }))
    expect(first.action).toBe('proxy')

    const replay = await engine.handle(makeRequest({
      path: '/cheap',
      headers: { authorization: `Payment ${credential}` },
    }))
    expect(replay.action).toBe('challenge')
  })
})

describe('authenticated result without a paymentId', () => {
  for (const mode of ['credit', 'per-request', 'session'] as const) {
    it(`refuses a ${mode} credential with an empty paymentId instead of skipping the debit`, async () => {
      const rail = {
        type: 'custom',
        creditSupported: true,
        detect: () => true,
        challenge: async () => ({ headers: {}, body: {} }),
        verify: () => ({ authenticated: true, paymentId: '', mode, creditBalance: 100, currency: 'sat' as const }),
      }
      const engine = createTollBooth(makeConfig({ rails: [rail] }))
      for (let i = 0; i < 3; i++) {
        const result = await engine.handle(makeRequest())
        expect(result.action).toBe('challenge')
      }
    })
  }
})
