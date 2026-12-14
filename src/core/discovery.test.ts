import { expect, it, vi } from 'vitest'
import { pricingFromOpenApi, withPaymentMetadata, cataloguePath, receiptPath } from './discovery.js'
import { createTollBooth } from './toll-booth.js'
import { memoryStorage } from '../storage/memory.js'
import { createLnurlcashRail } from './lnurlcash-rail.js'

const config = {
  pricing: { '/infer': { default: { sats: 5, usd: 2 }, large: 25 } },
  strictPricing: true, upstream: 'https://private.invalid', rootKey: 'ab'.repeat(32),
  storage: memoryStorage(),
}
const req = { method: 'GET', headers: {}, ip: '127.0.0.1', path: '/infer' }

it('lists eligible rails per tier and accepted mint hosts without issuing a challenge', async () => {
  const rail = createLnurlcashRail({ mints: ['https://mint.example.org/private?token=secret'], onNoteReceived: () => {} }, config.storage)
  const challenge = vi.spyOn(rail, 'challenge')
  const creditTiers = [{ amountSats: 100, creditSats: 110, label: 'bulk' }]
  const engine = createTollBooth({ ...config, creditTiers, rails: [rail], discovery: true, receipts: true,
    freeTier: { requestsPerDay: 1 }, resolvePrice: ({ price }) => price })
  const result = await engine.handle({ ...req, path: cataloguePath })
  expect(result).toMatchObject({ action: 'respond', status: 200, body: {
    version: 1, creditTiers, dynamic: true, receiptPath,
    routes: { '/infer': { default: { price: { sats: 5, usd: 2 }, methods: ['lnurlcash'] }, large: { price: { sats: 25 } } } },
    methods: [{ type: 'lnurlcash', mints: ['mint.example.org'] }],
  } })
  expect(JSON.stringify(result)).not.toMatch(/secret|private|abababab/)
  expect(await engine.handle({ ...req, method: 'HEAD' })).toMatchObject({ status: 402 })
  expect(await engine.handle({ ...req, method: 'POST', path: receiptPath })).toMatchObject({ status: 400 })
  expect(challenge).not.toHaveBeenCalled()
  expect(await engine.handle(req)).toMatchObject({ freeRemaining: 0 })
})

it('leaves routes alone by default and refuses accidental collisions', async () => {
  const engine = createTollBooth({ ...config, pricing: {}, strictPricing: false })
  for (const path of [cataloguePath, receiptPath]) {
    expect((await engine.handle({ ...req, path })).action).toBe('pass')
    expect(() => createTollBooth({ ...config, pricing: { [path.toUpperCase()]: 2 }, discovery: true, receipts: true })).toThrow(/reserved/)
  }
})

it('quotes the same dynamic price to HEAD and the mint and rejects invalid prices before verification', async () => {
  const rail = createLnurlcashRail({ mints: ['mint.example.org'], onNoteReceived: () => {} }, config.storage)
  const verify = vi.spyOn(rail, 'verify')
  const engine = createTollBooth({ ...config, rails: [rail],
    resolvePrice: ({ price, tier, headers }) => tier === 'large' ? price.sats! * Number(headers.get('x-units')) : price })
  const paid = { ...req, tier: 'large', headers: { 'x-units': '2' } }
  expect(await engine.handle({ ...paid, method: 'HEAD' })).toMatchObject({ headers: { 'X-L402-Price-Sats': '50' } })
  expect(await engine.handle(paid)).toMatchObject({ body: { lnurlcash: { amount: '50' }, tiers: { large: { sats: 50 } } } })
  expect(await engine.handle({ ...paid, tier: 'unknown' })).toMatchObject({ status: 400 })
  for (const value of ['0', '-1', '1.1', 'Infinity', 'NaN']) {
    expect(await engine.handle({ ...paid, headers: { 'x-units': value, 'x-lnurlcash': 'test' } })).toMatchObject({ status: 400 })
  }
  expect(verify).not.toHaveBeenCalled()
})

it('round trips route and operation metadata without overwriting existing response documentation', () => {
  const spec = { openapi: '3.1.0', paths: { '/infer': {
    get: { responses: { 200: { description: 'OK' } } }, post: { responses: { 402: { description: 'Custom' } } },
  } } }
  const annotated = withPaymentMetadata(spec, config.pricing)
  expect(annotated.paths['/infer']).toMatchObject({ get: { responses: { 402: { description: 'Payment required' } } }, post: spec.paths['/infer'].post })
  expect(spec.paths['/infer'].get.responses).not.toHaveProperty('402')
  expect(pricingFromOpenApi(annotated)).toEqual(config.pricing)
  const op = { 'x-toll-price': 2 }
  expect(pricingFromOpenApi({ paths: { '/abc': { get: op } } })).toEqual({ '/abc': 2 })
  expect(() => pricingFromOpenApi({ paths: { '/abc': { get: op, post: { 'x-toll-price': 1 } } } })).toThrow(/conflict/i)
  expect(() => pricingFromOpenApi({ paths: { '/abc/{id}': { get: op } } })).toThrow(/literal/)
  expect(() => pricingFromOpenApi({ paths: { '/abc': { 'x-toll-price': { sats: -2 } } } })).toThrow(/price/)
})

it('serves an opt-in public OpenAPI document without invoices or private route data', async () => {
  const rail = createLnurlcashRail({ mints: ['mint.example.org'], onNoteReceived: () => {} }, config.storage)
  const challenge = vi.spyOn(rail, 'challenge')
  const openApi = { openapi: '3.1.0', paths: { '/infer': { get: {}, head: {} } } }
  const engine = createTollBooth({ ...config, openApi, rails: [rail] })
  for (const method of ['GET', 'HEAD']) {
    const result = await engine.handle({ ...req, method, path: '/openapi.json' })
    expect(result).toMatchObject({ action: 'respond', status: 200, body: { paths: {
      '/infer': { 'x-toll-price': config.pricing['/infer'] },
    } } })
    expect(JSON.stringify(result)).not.toMatch(/private|x-payment-info|abababab/)
  }
  expect(await engine.handle({ ...req, method: 'POST', path: '/openapi.json' })).toMatchObject({ status: 400 })
  expect(challenge).not.toHaveBeenCalled()
  expect(() => createTollBooth({ ...config, openApi: { ...openApi, openapi: '3.0.0' } })).toThrow(/3.1/)
  expect(() => createTollBooth({ ...config, openApi: { ...openApi, paths: { '/openapi.json': {} } },
    pricing: { '/openapi.json': 1 } })).toThrow(/reserved/)
})

it('refreshes Lightning offers without inventing a fixed amount for tiered or dynamic prices', () => {
  const other = { method: 'other', intent: 'charge' }
  const get = { 'x-payment-info': { offers: [other, { method: 'lightning', intent: 'charge', amount: '999' }] } }
  const spec = { paths: { '/infer': { get, head: {}, post: {} } } }
  for (const [pricing, dynamic] of [[config.pricing, false], [{ '/infer': 3 }, true]] as const) {
    const annotated = withPaymentMetadata(spec, pricing, { lightning: true, dynamic })
    expect(annotated.paths['/infer']).toMatchObject({
      get: { 'x-payment-info': { offers: [other, { method: 'lightning', amount: null, currency: 'sat' }] } },
      head: { responses: { 402: { description: 'Payment required' } } },
    })
    expect(annotated.paths['/infer']).not.toHaveProperty('head.x-payment-info')
  }
  const usd = withPaymentMetadata(spec, { '/infer': { usd: 2 } }, { lightning: true })
  expect(usd.paths['/infer']).toMatchObject({ get: { 'x-payment-info': { offers: [other] } } })
  expect(usd.paths['/infer']).not.toHaveProperty('post.x-payment-info')
})
