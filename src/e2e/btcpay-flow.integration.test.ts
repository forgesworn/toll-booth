// src/e2e/btcpay-flow.integration.test.ts
//
// Pays BTCPay invoices from a second node: paid and expired lookups, then the
// full L402 flow through a Booth. Skipped by default; run via:
//
//   npm run test:integration:btcpay
//
import { createHash } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, it, expect } from 'vitest'
import { Booth } from '../booth.js'
import { btcpayBackend } from '../backends/btcpay.js'
import { memoryStorage } from '../storage/memory.js'
import type { WebStandardHandler } from '../adapters/web-standard.js'

const url = process.env.BTCPAY_URL
const storeId = process.env.BTCPAY_STORE_ID
const apiKey = process.env.BTCPAY_API_KEY
const unconfiguredStoreId = process.env.BTCPAY_UNCONFIGURED_STORE_ID
const payerUrl = process.env.PAYER_LND_REST_URL
const hasStack = !!url && !!storeId && !!apiKey && !!unconfiguredStoreId && !!payerUrl
const nodeDown = !!process.env.BTCPAY_NODE_DOWN

const make = (overrides = {}) =>
  btcpayBackend({ url: url!, storeId: storeId!, apiKey: apiKey!, network: 'regtest', ...overrides })

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Pay from the customer's LND node and return the preimage it learned. */
async function pay(bolt11: string): Promise<string> {
  const res = await fetch(`${payerUrl}/v2/router/send`, {
    method: 'POST',
    body: JSON.stringify({
      payment_request: bolt11,
      timeout_seconds: 20,
      fee_limit_sat: '10',
      no_inflight_updates: true,
    }),
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new Error(`payer returned HTTP ${res.status}`)
  const last = JSON.parse((await res.text()).trim().split('\n').at(-1)!)
  const status = last.result?.status
  if (status !== 'SUCCEEDED') throw new Error(`payment ${status}: ${last.result?.failure_reason ?? last.error?.message}`)
  return last.result.payment_preimage
}

/** BTCPay's own status, so a lookup bug is not mistaken for "not paid yet". */
async function btcpayStatus(paymentHash: string): Promise<string> {
  const res = await fetch(`${url}/api/v1/stores/${storeId}/lightning/BTC/invoices/${paymentHash}`, {
    headers: { Authorization: `token ${apiKey}` },
  })
  const body = await res.json() as { status?: string; code?: string }
  return body.status ?? `HTTP ${res.status} ${body.code}`
}

describe.skipIf(!hasStack || !nodeDown)('btcpay with its Lightning node stopped', () => {
  it('throws rather than reporting unpaid', async () => {
    await expect(make().checkInvoice('0'.repeat(64))).rejects.toThrow('BTCPay checkInvoice failed (HTTP 503)')
    // BTCPay reports this one as a bad request
    await expect(make().createInvoice(1)).rejects.toThrow('BTCPay createInvoice failed (HTTP 400)')
  }, 60_000)
})

describe.skipIf(!hasStack || nodeDown)('btcpay payment flow', () => {
  it.each([1, 2500])('finds a paid %i sat invoice by its original payment hash', async (sats) => {
    const backend = make()
    const invoice = await backend.createInvoice(sats, 'paid lookup')
    expect(await backend.checkInvoice(invoice.paymentHash)).toEqual({ paid: false })

    const payerPreimage = await pay(invoice.bolt11)
    await expect.poll(() => btcpayStatus(invoice.paymentHash), { timeout: 10_000 }).toBe('Paid')

    const status = await backend.checkInvoice(invoice.paymentHash)
    expect(status.paid).toBe(true)
    const digest = createHash('sha256').update(Buffer.from(status.preimage!, 'hex')).digest('hex')
    expect(digest === invoice.paymentHash, 'preimage hashes to the payment hash').toBe(true)
    expect(status.preimage === payerPreimage, 'preimage matches the payer\'s').toBe(true)
  }, 60_000)

  it('keeps one invoice unpaid after another is paid', async () => {
    const backend = make()
    const [first, second] = [await backend.createInvoice(5), await backend.createInvoice(5)]
    await pay(first.bolt11)
    expect(await backend.checkInvoice(second.paymentHash)).toEqual({ paid: false })
  }, 60_000)

  it('after expiry, reports a paid invoice as paid and an unpaid one as unpaid', async () => {
    const backend = make({ expirySecs: 10 })
    const paid = await backend.createInvoice(7)
    await pay(paid.bolt11)
    const unpaid = await backend.createInvoice(7)
    await sleep(11_000)
    // LND cancels an expired invoice, which BTCPay then reports as not found
    await expect.poll(() => btcpayStatus(unpaid.paymentHash), { timeout: 10_000 })
      .toMatch(/^(Expired|HTTP 404 invoice-not-found)$/)

    expect((await backend.checkInvoice(paid.paymentHash)).paid).toBe(true)
    expect((await backend.checkInvoice(unpaid.paymentHash)).paid).toBe(false)
  }, 60_000)

  it.skipIf(!process.env.BTCPAY_PRIVATE_CHANNEL)('adds a route hint for a private channel only when asked', async () => {
    const hints = async (privateRouteHints?: boolean) => {
      const { bolt11 } = await make({ privateRouteHints }).createInvoice(3)
      const decoded = await (await fetch(`${payerUrl}/v1/payreq/${bolt11}`)).json() as { route_hints: unknown[] }
      return decoded.route_hints.length
    }
    // Core Lightning offers no hint until it has seen a public channel of its peer,
    // so check that one can appear before checking that it does not by default
    await expect.poll(() => hints(true), { timeout: 30_000, interval: 1000 }).toBe(1)
    expect(await hints()).toBe(0)
  }, 60_000)

  it('throws rather than reporting unpaid when the store has no Lightning node', async () => {
    await expect(make({ storeId: unconfiguredStoreId }).checkInvoice('0'.repeat(64))).rejects.toThrow(/HTTP 404/)
  })

  it.each([
    ['a wrong API key', { apiKey: 'wrong' }, 401],
    ['a store the key does not cover', { storeId: 'someone-elses-store' }, 403],
  ])('throws rather than reporting unpaid with %s', async (_case, overrides, status) => {
    await expect(make(overrides).checkInvoice('0'.repeat(64))).rejects.toThrow(`HTTP ${status}`)
    await expect(make(overrides).createInvoice(1)).rejects.toThrow(`HTTP ${status}`)
  })

  it('rejects a regtest invoice when the network is left at mainnet', async () => {
    await expect(make({ network: undefined }).createInvoice(1)).rejects.toThrow(/invoice is on bcrt, expected bc/)
  })

  it('complete L402 flow: 402 → pay → status → authorise → proxy', async () => {
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const booth = new Booth({
      adapter: 'web-standard',
      backend: make(),
      pricing: { '/api/route': 10 },
      upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      rootKey: 'b'.repeat(64),
      storage: memoryStorage(),
      defaultInvoiceAmount: 1000,
      getClientIp: () => '127.0.0.1',
    })
    try {
      const middleware = booth.middleware as WebStandardHandler
      const invoiceStatus = booth.invoiceStatusHandler as WebStandardHandler
      const call = (authorization?: string) => middleware(new Request('http://localhost/api/route', {
        headers: authorization ? { Authorization: authorization } : {},
      }))

      const challengeRes = await call()
      expect(challengeRes.status).toBe(402)
      const { l402 } = await challengeRes.json() as {
        l402: { invoice: string; macaroon: string; payment_hash: string; payment_url: string }
      }
      const poll = async () =>
        await (await invoiceStatus(new Request(new URL(l402.payment_url, 'http://localhost')))).json() as
          { paid: boolean; preimage?: string }
      const unpaid = await poll()
      expect(unpaid.paid).toBe(false)
      expect(unpaid).not.toHaveProperty('check_failed')
      expect((await call(`L402 ${l402.macaroon}:${'0'.repeat(64)}`)).status).toBe(402)

      const preimage = await pay(l402.invoice)
      await expect.poll(async () => (await poll()).paid, { timeout: 10_000 }).toBe(true)
      expect((await poll()).preimage === preimage, 'payment page receives the preimage').toBe(true)

      for (const balance of [990, 980]) {
        const res = await call(`L402 ${l402.macaroon}:${preimage}`)
        expect(res.status).toBe(200)
        expect((await res.json() as { ok: boolean }).ok).toBe(true)
        expect(Number(res.headers.get('X-Credit-Balance'))).toBe(balance)
      }
    } finally {
      booth.close()
      upstream.close()
    }
  }, 60_000)
})
