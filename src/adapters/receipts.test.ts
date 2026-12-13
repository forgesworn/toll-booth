import { expect, it, vi } from 'vitest'
import { once } from 'node:events'
import { randomBytes, createHash } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { Hono } from 'hono'
import { Booth } from '../booth.js'
import { memoryStorage } from '../storage/memory.js'
import { createTollBooth } from '../core/toll-booth.js'
import { receiptPath, cataloguePath } from '../core/discovery.js'
import { paymentSimulator } from '../backends/simulator.js'
import { mintMacaroon } from '../macaroon.js'
import { createHonoTollBooth } from './hono.js'

function fixture() {
  const rootKey = randomBytes(32).toString('hex')
  const preimage = randomBytes(32)
  const hash = createHash('sha256').update(preimage).digest('hex')
  const authorization = 'L402 ' + mintMacaroon(rootKey, hash, 100) + ':' + preimage.toString('hex')
  const config = {
    rootKey, pricing: { '/api': 12 }, strictPricing: true, upstream: 'http://localhost',
    backend: paymentSimulator(), receipts: true, discovery: true, storage: memoryStorage(),
  }
  return { authorization, config }
}

it.each(['express', 'web-standard', 'hono'] as const)('meters and returns a private receipt through %s', async adapter => {
  const { config, authorization } = fixture()
  let forwarded: Headers | undefined
  const upstream = express()
  const headers = { 'x-usage': '2', 'x-toll-cost': '33', 'x-receipt-token': 'spoof', 'content-length': '4' }
  upstream.get('/api', (req, res) => {
    forwarded = new Headers(req.headers as Record<string, string>)
    res.set(headers).send('done')
  })
  const server = upstream.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const options = {
    ...config, responseHeaders: { 'Cache-Control': 'public' }, upstream: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    measureCost: vi.fn(({ headers, bytes }) => Number(headers.get('x-usage')) + bytes),
  }
  const booth = adapter === 'hono' ? undefined : new Booth({ ...options, adapter })
  const proxy = adapter === 'express' && booth
    ? express().use(booth.middleware as express.RequestHandler).listen(0, '127.0.0.1') : undefined
  if (proxy) await once(proxy, 'listening')
  const app = new Hono()
  if (!booth) {
    app.use(createHonoTollBooth({ engine: createTollBooth(options) }).authMiddleware)
    app.get('/api', c => {
      forwarded = c.req.raw.headers
      return new Response('done', { headers })
    })
  }
  async function call(path: string, fields: Record<string, string> = {}) {
    if (proxy) return fetch('http://127.0.0.1:' + (proxy.address() as AddressInfo).port + path, { headers: fields })
    const req = new Request('https://test.invalid' + path, { headers: fields })
    if (!booth) return app.request(req)
    return (booth.middleware as (req: Request) => Promise<Response>)(req)
  }
  try {
    expect((await call(cataloguePath)).status).toBe(200)
    const response = await call('/api', { authorization, 'x-receipt-token': 'bad', 'x-toll-request-id': 'bad' })
    expect(await response.text()).toBe('done')
    expect(options.measureCost).toHaveBeenCalledWith(expect.objectContaining({
      bytes: 4, estimate: 12, path: '/api', currency: 'sat', elapsedMs: expect.any(Number),
    }))
    const token = response.headers.get('x-receipt-token')
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(response.headers.get('cache-control')).toContain('no-store')
    expect(response.headers.get('x-toll-cost')).toBeNull()
    expect(response.headers.get('x-credit-balance')).toBe('94')
    const receipt = JSON.parse(Buffer.from(response.headers.get('x-payment-receipt')!, 'base64url').toString())
    expect(receipt).toMatchObject({ charged: 6, balance: 94, status: 'final' })
    expect(forwarded!.get('authorization')).toBeNull()
    expect(forwarded!.get('x-receipt-token')).toBeNull()
    expect(forwarded!.get('x-toll-request-id')).toBe(receipt.id)
    expect((await call(receiptPath)).status).toBe(401)
    expect(await (await call(receiptPath, { authorization: 'Receipt ' + token })).json()).toEqual(receipt)
    expect(options.measureCost).toHaveBeenCalledTimes(1)
  } finally {
    proxy?.close()
    server.close()
    if (booth) booth.close()
    else options.storage.close()
  }
})

it('returns a pending receipt on a gateway failure and lets an operator confirm a zero cost once', async () => {
  const { config, authorization } = fixture()
  const booth = new Booth({ ...config, adapter: 'web-standard' })
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'))
  try {
    const response = await booth.middleware(new Request('https://test.invalid/api', { headers: { authorization } }))
    expect(response.status).toBe(502)
    const token = response.headers.get('x-receipt-token')
    const [record] = booth.pendingPayments()
    expect(record.estimate).toBe(12)
    expect(booth.resolvePayment(record.id, 0)).toMatchObject({ charged: 0, balance: 100 })
    expect(booth.resolvePayment(record.id, 0)).toBeUndefined()
    const read = await booth.middleware(new Request('https://test.invalid' + receiptPath, { headers: { authorization: 'Receipt ' + token } }))
    expect(await read.json()).toMatchObject({ charged: 0, balance: 100 })
    expect(network).toHaveBeenCalledTimes(1)
    expect(booth.stats.snapshot().usage[0].consumed).toBe(0)
  } finally {
    network.mockRestore()
    booth.close()
  }
})
