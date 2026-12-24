// src/adapters/web-standard.test.ts
import { describe, it, expect, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { createTollBooth } from '../core/toll-booth.js'
import { memoryStorage } from '../storage/memory.js'
import {
  createWebStandardMiddleware,
  createWebStandardCreateInvoiceHandler,
  createWebStandardInvoiceStatusHandler,
} from './web-standard.js'
import type { LightningBackend } from '../types.js'

const ROOT_KEY = randomBytes(32).toString('hex')

function mockBackend(): LightningBackend {
  return {
    createInvoice: vi.fn().mockResolvedValue({
      bolt11: 'lnbc100n1mock...',
      paymentHash: 'b'.repeat(64),
    }),
    checkInvoice: vi.fn().mockResolvedValue({ paid: false }),
  }
}

describe('Web Standard adapter IP resolution', () => {
  it('uses getClientIp callback when provided', async () => {
    const backend = mockBackend()
    const storage = memoryStorage()
    const engine = createTollBooth({
      backend,
      storage,
      pricing: { '/route': 10 },
      upstream: 'http://localhost:8002',
      rootKey: ROOT_KEY,
      freeTier: { requestsPerDay: 2 },
    })

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('ok', { status: 200 }),
    )

    try {
      const handler = createWebStandardMiddleware({
        engine,
        upstream: 'http://upstream.test',
        getClientIp: () => '1.2.3.4',
      })

      const makeRequest = () => new Request('http://localhost/route', { method: 'POST' })

      const res1 = await handler(makeRequest())
      expect(res1.status).toBe(200)

      const res2 = await handler(makeRequest())
      expect(res2.status).toBe(200)

      const res3 = await handler(makeRequest())
      expect(res3.status).toBe(402)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('throws when freeTier enabled without trustProxy or getClientIp', () => {
    const backend = mockBackend()
    const storage = memoryStorage()
    const engine = createTollBooth({
      backend,
      storage,
      pricing: { '/route': 10 },
      upstream: 'http://localhost:8002',
      rootKey: ROOT_KEY,
      freeTier: { requestsPerDay: 5 },
    })

    expect(() => createWebStandardMiddleware({
      engine,
      upstream: 'http://localhost:8002',
    })).toThrow(/freeTier requires either trustProxy: true or getClientIp/)
  })
})

describe('Web Standard adapter', () => {
  it('returns 429 on second challenge when invoiceRateLimit exceeded', async () => {
    const backend = mockBackend()
    const storage = memoryStorage()
    const engine = createTollBooth({
      backend,
      storage,
      pricing: { '/api/route': 10 },
      upstream: 'http://localhost:8002',
      rootKey: ROOT_KEY,
      invoiceRateLimit: { maxPendingPerIp: 1 },
    })

    const handler = createWebStandardMiddleware(engine, 'http://localhost:8002')
    const res1 = await handler(new Request('http://localhost/api/route', { method: 'POST' }))
    expect(res1.status).toBe(402)

    const res2 = await handler(new Request('http://localhost/api/route', { method: 'POST' }))
    expect(res2.status).toBe(429)
    const body2 = await res2.json() as Record<string, unknown>
    expect(body2).toHaveProperty('error')
  })

  it('returns 402 for priced routes without auth', async () => {
    const backend = mockBackend()
    const storage = memoryStorage()
    const engine = createTollBooth({
      backend,
      storage,
      pricing: { '/api/route': 10 },
      upstream: 'http://localhost:8002',
      rootKey: ROOT_KEY,
    })

    const handler = createWebStandardMiddleware(engine, 'http://localhost:8002')
    const res = await handler(new Request('http://localhost/api/route', { method: 'POST' }))

    expect(res.status).toBe(402)
    expect(res.headers.get('cache-control')).toBe('no-store')

    const body = await res.json()
    const l402 = (body as any).l402
    expect(l402).toHaveProperty('invoice')
    expect(l402).toHaveProperty('macaroon')
    expect(l402).toHaveProperty('payment_hash')
    expect(body).toHaveProperty('message', 'Payment required.')
  })

  it('creates invoice via handler', async () => {
    const backend = mockBackend()
    const storage = memoryStorage()

    const handler = createWebStandardCreateInvoiceHandler({
      backend,
      storage,
      rootKey: ROOT_KEY,
      tiers: [],
      defaultAmount: 1000,
    })

    const res = await handler(
      new Request('http://localhost/create-invoice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')

    const body = await res.json()
    expect(body).toHaveProperty('bolt11')
    expect(body).toHaveProperty('payment_hash')
    expect(body).toHaveProperty('amount_sats', 1000)
  })

  it('requires the invoice status token for JSON status checks', async () => {
    const backend = mockBackend()
    const storage = memoryStorage()
    const paymentHash = 'b'.repeat(64)
    storage.storeInvoice(paymentHash, 'lnbc100n1mock...', 1000, 'mac_token', 'status-token')

    const handler = createWebStandardInvoiceStatusHandler({ backend, storage })

    const missingToken = await handler(
      new Request(`http://localhost/invoice-status/${paymentHash}`, {
        headers: { Accept: 'application/json' },
      }),
    )
    expect(missingToken.status).toBe(404)

    const ok = await handler(
      new Request(`http://localhost/invoice-status/${paymentHash}?token=status-token`, {
        headers: { Accept: 'application/json' },
      }),
    )
    expect(ok.status).toBe(200)
    expect(ok.headers.get('cache-control')).toBe('no-store')
    expect(ok.headers.get('vary')).toBe('Accept')
    expect(await ok.json()).toEqual({ paid: false })

    vi.mocked(backend.checkInvoice).mockRejectedValueOnce(new Error('timeout'))
    const failed = await handler(
      new Request(`http://localhost/invoice-status/${paymentHash}?token=status-token`, {
        headers: { Accept: 'application/json' },
      }),
    )
    expect(failed.status).toBe(200)
    expect(await failed.json()).toEqual({ paid: false, check_failed: true })

    storage.claimForRedeem(paymentHash, 'cashu-token')
    const pending = await handler(
      new Request(`http://localhost/invoice-status/${paymentHash}?token=status-token`, {
        headers: { Accept: 'application/json' },
      }),
    )
    expect(await pending.json()).toEqual({ paid: false, cashu_pending: true })
  })

  it('returns 502 instead of throwing when upstream fetch fails', async () => {
    const backend = mockBackend()
    const storage = memoryStorage()
    const engine = createTollBooth({
      backend,
      storage,
      pricing: {},
      upstream: 'http://localhost:8002',
      rootKey: ROOT_KEY,
    })

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('boom'))

    try {
      const handler = createWebStandardMiddleware(engine, 'http://localhost:8002')
      const res = await handler(new Request('http://localhost/api/route', { method: 'POST' }))
      expect(res.status).toBe(502)
      expect(await res.json()).toEqual({ error: 'Upstream unavailable' })
    } finally {
      fetchSpy.mockRestore()
    }
  })

  describe('X-Toll-Cost reconciliation', () => {
    function makeEngine() {
      const backend = mockBackend()
      const storage = memoryStorage()
      return createTollBooth({
        backend,
        storage,
        pricing: { '/route': 10 },
        upstream: 'http://upstream.test',
        rootKey: ROOT_KEY,
      })
    }

    it('calls engine.reconcile when X-Toll-Cost header is present', async () => {
      const engine = makeEngine()

      const handleSpy = vi.spyOn(engine, 'handle').mockResolvedValue({
        action: 'proxy',
        upstream: 'http://upstream.test',
        headers: { 'X-Credit-Balance': '90' },
        paymentHash: 'a'.repeat(64),
        estimatedCost: 10,
        reconcileId: 'r1',
        creditBalance: 90,
      })
      const reconcileSpy = vi.spyOn(engine, 'reconcile').mockReturnValue({ adjusted: true, newBalance: 93, delta: 3 })
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('ok', { status: 200, headers: { 'X-Toll-Cost': '7' } }),
      )

      try {
        const handler = createWebStandardMiddleware({ engine, upstream: 'http://upstream.test' })
        await handler(new Request('http://localhost/route', { method: 'GET' }))
        expect(reconcileSpy).toHaveBeenCalledWith('a'.repeat(64), 7, 'r1')
      } finally {
        handleSpy.mockRestore()
        reconcileSpy.mockRestore()
        fetchSpy.mockRestore()
      }
    })

    it('does not call reconcile when X-Toll-Cost is absent', async () => {
      const engine = makeEngine()

      const handleSpy = vi.spyOn(engine, 'handle').mockResolvedValue({
        action: 'proxy',
        upstream: 'http://upstream.test',
        headers: { 'X-Credit-Balance': '90' },
        paymentHash: 'a'.repeat(64),
        estimatedCost: 10,
        creditBalance: 90,
      })
      const reconcileSpy = vi.spyOn(engine, 'reconcile')
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('ok', { status: 200 }),
      )

      try {
        const handler = createWebStandardMiddleware({ engine, upstream: 'http://upstream.test' })
        await handler(new Request('http://localhost/route', { method: 'GET' }))
        expect(reconcileSpy).not.toHaveBeenCalled()
      } finally {
        handleSpy.mockRestore()
        reconcileSpy.mockRestore()
        fetchSpy.mockRestore()
      }
    })

    it('updates X-Credit-Balance in response after reconciliation', async () => {
      const engine = makeEngine()

      const handleSpy = vi.spyOn(engine, 'handle').mockResolvedValue({
        action: 'proxy',
        upstream: 'http://upstream.test',
        headers: { 'X-Credit-Balance': '90' },
        paymentHash: 'a'.repeat(64),
        estimatedCost: 10,
        creditBalance: 90,
      })
      const reconcileSpy = vi.spyOn(engine, 'reconcile').mockReturnValue({ adjusted: true, newBalance: 97, delta: 7 })
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('ok', { status: 200, headers: { 'X-Toll-Cost': '3' } }),
      )

      try {
        const handler = createWebStandardMiddleware({ engine, upstream: 'http://upstream.test' })
        const res = await handler(new Request('http://localhost/route', { method: 'GET' }))
        expect(res.headers.get('x-credit-balance')).toBe('97')
      } finally {
        handleSpy.mockRestore()
        reconcileSpy.mockRestore()
        fetchSpy.mockRestore()
      }
    })

    it('ignores non-numeric X-Toll-Cost values', async () => {
      const engine = makeEngine()

      const handleSpy = vi.spyOn(engine, 'handle').mockResolvedValue({
        action: 'proxy',
        upstream: 'http://upstream.test',
        headers: { 'X-Credit-Balance': '90' },
        paymentHash: 'a'.repeat(64),
        estimatedCost: 10,
        creditBalance: 90,
      })
      const reconcileSpy = vi.spyOn(engine, 'reconcile')
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('ok', { status: 200, headers: { 'X-Toll-Cost': 'banana' } }),
      )

      try {
        const handler = createWebStandardMiddleware({ engine, upstream: 'http://upstream.test' })
        const res = await handler(new Request('http://localhost/route', { method: 'GET' }))
        expect(res.status).toBe(200)
        expect(reconcileSpy).not.toHaveBeenCalled()
      } finally {
        handleSpy.mockRestore()
        reconcileSpy.mockRestore()
        fetchSpy.mockRestore()
      }
    })

    it('ignores negative X-Toll-Cost values', async () => {
      const engine = makeEngine()

      const handleSpy = vi.spyOn(engine, 'handle').mockResolvedValue({
        action: 'proxy',
        upstream: 'http://upstream.test',
        headers: { 'X-Credit-Balance': '90' },
        paymentHash: 'a'.repeat(64),
        estimatedCost: 10,
        creditBalance: 90,
      })
      const reconcileSpy = vi.spyOn(engine, 'reconcile')
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('ok', { status: 200, headers: { 'X-Toll-Cost': '-5' } }),
      )

      try {
        const handler = createWebStandardMiddleware({ engine, upstream: 'http://upstream.test' })
        const res = await handler(new Request('http://localhost/route', { method: 'GET' }))
        expect(res.status).toBe(200)
        expect(reconcileSpy).not.toHaveBeenCalled()
      } finally {
        handleSpy.mockRestore()
        reconcileSpy.mockRestore()
        fetchSpy.mockRestore()
      }
    })

    it('handles zero X-Toll-Cost (free request)', async () => {
      const engine = makeEngine()

      const handleSpy = vi.spyOn(engine, 'handle').mockResolvedValue({
        action: 'proxy',
        upstream: 'http://upstream.test',
        headers: { 'X-Credit-Balance': '90' },
        paymentHash: 'a'.repeat(64),
        estimatedCost: 10,
        reconcileId: 'r1',
        creditBalance: 90,
      })
      const reconcileSpy = vi.spyOn(engine, 'reconcile').mockReturnValue({ adjusted: true, newBalance: 100, delta: 10 })
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('ok', { status: 200, headers: { 'X-Toll-Cost': '0' } }),
      )

      try {
        const handler = createWebStandardMiddleware({ engine, upstream: 'http://upstream.test' })
        const res = await handler(new Request('http://localhost/route', { method: 'GET' }))
        expect(res.status).toBe(200)
        expect(reconcileSpy).toHaveBeenCalledWith('a'.repeat(64), 0, 'r1')
        expect(res.headers.get('x-credit-balance')).toBe('100')
      } finally {
        handleSpy.mockRestore()
        reconcileSpy.mockRestore()
        fetchSpy.mockRestore()
      }
    })

    it('truncates fractional X-Toll-Cost values to integer', async () => {
      const engine = makeEngine()

      const handleSpy = vi.spyOn(engine, 'handle').mockResolvedValue({
        action: 'proxy',
        upstream: 'http://upstream.test',
        headers: { 'X-Credit-Balance': '90' },
        paymentHash: 'a'.repeat(64),
        estimatedCost: 10,
        creditBalance: 90,
      })
      const reconcileSpy = vi.spyOn(engine, 'reconcile').mockReturnValue({ adjusted: true, newBalance: 95, delta: 5 })
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('ok', { status: 200, headers: { 'X-Toll-Cost': '5.9' } }),
      )

      try {
        const handler = createWebStandardMiddleware({ engine, upstream: 'http://upstream.test' })
        const res = await handler(new Request('http://localhost/route', { method: 'GET' }))
        expect(res.status).toBe(200)
        // Fractional values like '5.9' are rejected by strict /^\d+$/ validation
        expect(reconcileSpy).not.toHaveBeenCalled()
      } finally {
        handleSpy.mockRestore()
        reconcileSpy.mockRestore()
        fetchSpy.mockRestore()
      }
    })

    it('ignores X-Toll-Cost values exceeding Number.MAX_SAFE_INTEGER', async () => {
      const engine = makeEngine()

      const handleSpy = vi.spyOn(engine, 'handle').mockResolvedValue({
        action: 'proxy',
        upstream: 'http://upstream.test',
        headers: { 'X-Credit-Balance': '90' },
        paymentHash: 'a'.repeat(64),
        estimatedCost: 10,
        creditBalance: 90,
      })
      const reconcileSpy = vi.spyOn(engine, 'reconcile')
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('ok', { status: 200, headers: { 'X-Toll-Cost': '99999999999999999999' } }),
      )

      try {
        const handler = createWebStandardMiddleware({ engine, upstream: 'http://upstream.test' })
        const res = await handler(new Request('http://localhost/route', { method: 'GET' }))
        expect(res.status).toBe(200)
        expect(reconcileSpy).not.toHaveBeenCalled()
      } finally {
        handleSpy.mockRestore()
        reconcileSpy.mockRestore()
        fetchSpy.mockRestore()
      }
    })
  })

  describe('tier extraction', () => {
    it('extracts tier from query param', async () => {
      const backend = mockBackend()
      const storage = memoryStorage()
      const engine = createTollBooth({
        backend,
        storage,
        pricing: { '/route': { default: 10, premium: 25 } },
        upstream: 'http://upstream.test',
        rootKey: ROOT_KEY,
      })

      const handleSpy = vi.spyOn(engine, 'handle')
      handleSpy.mockResolvedValue({
        action: 'proxy',
        upstream: 'http://upstream.test',
        headers: { 'X-Toll-Tier': 'premium' },
        paymentHash: 'a'.repeat(64),
        estimatedCost: 25,
        creditBalance: 975,
        tier: 'premium',
      })
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('ok', { status: 200 }),
      )

      try {
        const handler = createWebStandardMiddleware(engine, 'http://upstream.test')
        const res = await handler(new Request('http://localhost/route?tier=premium', { method: 'GET' }))
        expect(res.status).toBe(200)
        expect(handleSpy).toHaveBeenCalledWith(
          expect.objectContaining({ tier: 'premium' }),
        )
      } finally {
        handleSpy.mockRestore()
        fetchSpy.mockRestore()
      }
    })

    it('falls back to X-Toll-Tier header when no query param', async () => {
      const backend = mockBackend()
      const storage = memoryStorage()
      const engine = createTollBooth({
        backend,
        storage,
        pricing: { '/route': { default: 10, premium: 25 } },
        upstream: 'http://upstream.test',
        rootKey: ROOT_KEY,
      })

      const handleSpy = vi.spyOn(engine, 'handle')
      handleSpy.mockResolvedValue({
        action: 'proxy',
        upstream: 'http://upstream.test',
        headers: { 'X-Toll-Tier': 'premium' },
        paymentHash: 'a'.repeat(64),
        estimatedCost: 25,
        creditBalance: 975,
        tier: 'premium',
      })
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('ok', { status: 200 }),
      )

      try {
        const handler = createWebStandardMiddleware(engine, 'http://upstream.test')
        const res = await handler(new Request('http://localhost/route', {
          method: 'GET',
          headers: { 'X-Toll-Tier': 'premium' },
        }))
        expect(res.status).toBe(200)
        expect(handleSpy).toHaveBeenCalledWith(
          expect.objectContaining({ tier: 'premium' }),
        )
      } finally {
        handleSpy.mockRestore()
        fetchSpy.mockRestore()
      }
    })

    it('forwards X-Toll-Tier header from engine result to the upstream only', async () => {
      const backend = mockBackend()
      const storage = memoryStorage()
      const engine = createTollBooth({
        backend,
        storage,
        pricing: { '/route': { default: 10, premium: 25 } },
        upstream: 'http://upstream.test',
        rootKey: ROOT_KEY,
      })

      const handleSpy = vi.spyOn(engine, 'handle')
      handleSpy.mockResolvedValue({
        action: 'proxy',
        upstream: 'http://upstream.test',
        headers: { 'X-Toll-Tier': 'premium' },
        paymentHash: 'a'.repeat(64),
        estimatedCost: 25,
        creditBalance: 975,
        tier: 'premium',
      })
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('ok', { status: 200 }),
      )

      try {
        const handler = createWebStandardMiddleware(engine, 'http://upstream.test')
        const res = await handler(new Request('http://localhost/route?tier=premium', { method: 'GET' }))
        expect(res.status).toBe(200)
        const sent = new Headers((fetchSpy.mock.calls[0][1] as RequestInit).headers)
        expect(sent.get('x-toll-tier')).toBe('premium')
        expect(res.headers.get('x-toll-tier')).toBeNull()
      } finally {
        handleSpy.mockRestore()
        fetchSpy.mockRestore()
      }
    })
  })

  it('rejects oversized JSON bodies without reading them into memory', async () => {
    const backend = mockBackend()
    const storage = memoryStorage()

    const handler = createWebStandardCreateInvoiceHandler({
      backend,
      storage,
      rootKey: ROOT_KEY,
      tiers: [],
      defaultAmount: 1000,
    })

    const oversizedBody = 'x'.repeat(70_000)
    const res = await handler(
      new Request('http://localhost/create-invoice', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(oversizedBody.length),
        },
        body: oversizedBody,
      }),
    )

    expect(res.status).toBe(400)
  })
})

describe('Web Standard adapter canonical path (paywall bypass)', () => {
  const exploitPaths = [
    '/x/../api/paid',
    '/x/%2e%2e/api/paid',
    '//evil.example/api/paid',
    '/API/paid',
    '/api/%70aid',
    '/api%2Fpaid',
    '/api/%5Cpaid',
    '/api/paid;x=1',
    '/api/free/..;/paid',
    '/api/paid%3Bx=1',
  ]

  for (const path of exploitPaths) {
    it(`never forwards ${path} to the paid upstream route unpaid`, async () => {
      const engine = createTollBooth({
        backend: mockBackend(),
        storage: memoryStorage(),
        pricing: { '/api/paid': 100 },
        upstream: 'http://upstream.test',
        rootKey: ROOT_KEY,
      })
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }))
      try {
        const handler = createWebStandardMiddleware({ engine, upstream: 'http://upstream.test' })
        const res = await handler(new Request(`http://localhost${path}`))
        if (res.status === 200) {
          const target = new URL(fetchSpy.mock.calls[0][0] as string)
          expect(target.pathname.toLowerCase()).not.toBe('/api/paid')
        } else {
          expect([400, 402]).toContain(res.status)
          expect(fetchSpy).not.toHaveBeenCalled()
        }
      } finally {
        fetchSpy.mockRestore()
      }
    })
  }

  it('rejects semicolon path parameters without contacting the upstream', async () => {
    const engine = createTollBooth({
      backend: mockBackend(),
      storage: memoryStorage(),
      pricing: { '/api/paid': 100 },
      upstream: 'http://upstream.test',
      rootKey: ROOT_KEY,
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }))
    try {
      const handler = createWebStandardMiddleware({ engine, upstream: 'http://upstream.test' })
      for (const path of ['/api/paid;x=1', '/api/free/..;/paid', '/api/paid%3Bx=1']) {
        const res = await handler(new Request(`http://localhost${path}`))
        expect(res.status, path).toBe(400)
      }
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('forwards exactly the canonical path that was priced', async () => {
    const engine = createTollBooth({
      backend: mockBackend(),
      storage: memoryStorage(),
      pricing: {},
      upstream: 'http://upstream.test',
      rootKey: ROOT_KEY,
    })
    const handle = vi.spyOn(engine, 'handle')
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }))
    try {
      const handler = createWebStandardMiddleware({ engine, upstream: 'http://upstream.test' })
      await handler(new Request('http://localhost//evil.example/%7Euser?q=1'))
      expect(handle.mock.calls[0][0].path).toBe('/evil.example/~user')
      expect(fetchSpy.mock.calls[0][0]).toBe('http://upstream.test/evil.example/~user?q=1')
    } finally {
      fetchSpy.mockRestore()
    }
  })
})

describe('Web Standard adapter toll headers (caveat forgery)', () => {
  it('sends verified caveats to the upstream and strips client-forged toll headers', async () => {
    const { createHash } = await import('node:crypto')
    const { mintMacaroon } = await import('../macaroon.js')
    const storage = memoryStorage()
    const engine = createTollBooth({
      backend: mockBackend(),
      storage,
      pricing: { '/api/paid': 10 },
      upstream: 'http://upstream.test',
      rootKey: ROOT_KEY,
    })
    const preimage = randomBytes(32).toString('hex')
    const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex')
    const macaroon = mintMacaroon(ROOT_KEY, paymentHash, 1000, ['model = llama3'])
    storage.settleWithCredit(paymentHash, 1000, randomBytes(32).toString('hex'))
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('ok', { status: 200 }))
    try {
      const handler = createWebStandardMiddleware({ engine, upstream: 'http://upstream.test' })
      const res = await handler(new Request('http://localhost/api/paid', {
        headers: {
          Authorization: `L402 ${macaroon}:${preimage}`,
          'X-Toll-Caveat-Model': 'gpt-5',
          'X-Toll-Caveat-Admin': 'true',
          'X-Credit-Balance': '999999',
        },
      }))
      expect(res.status).toBe(200)
      const sent = new Headers((fetchSpy.mock.calls[0][1] as RequestInit).headers)
      expect(sent.get('x-toll-caveat-model')).toBe('llama3')
      expect(sent.get('x-toll-caveat-admin')).toBeNull()
      expect(sent.get('x-credit-balance')).toBe('990')
      expect(res.headers.get('x-credit-balance')).toBe('990')
      expect(res.headers.get('x-toll-caveat-model')).toBeNull()

      const unpaid = await handler(new Request('http://localhost/api/unpriced', {
        headers: { 'X-Toll-Caveat-Role': 'admin', 'X-Credit-Balance': '5', 'X-Toll-Tier': 'premium' },
      }))
      expect(unpaid.status).toBe(200)
      const sent2 = new Headers((fetchSpy.mock.calls[1][1] as RequestInit).headers)
      expect(sent2.get('x-toll-caveat-role')).toBeNull()
      expect(sent2.get('x-credit-balance')).toBeNull()
      expect(sent2.get('x-toll-tier')).toBeNull()
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
