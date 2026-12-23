// src/e2e/l402-flow.integration.test.ts
//
// End-to-end test of the L402 payment flow against real LND nodes.
// Skipped by default — run via: npm run test:integration
//
import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest'
import { createHash } from 'node:crypto'
import http from 'node:http'
import { Booth } from '../booth.js'
import { lndBackend } from '../backends/lnd.js'
import { memoryStorage } from '../storage/memory.js'
import type { WebStandardHandler } from '../adapters/web-standard.js'

const aliceUrl = process.env.LND_REST_URL
const aliceMacaroon = process.env.LND_MACAROON
const bobUrl = process.env.LND_BOB_REST_URL
const bobMacaroon = process.env.LND_BOB_MACAROON
const hasCredentials = !!aliceUrl && !!aliceMacaroon && !!bobUrl && !!bobMacaroon

describe.skipIf(!hasCredentials)('L402 end-to-end flow', () => {
  // Upstream: a trivial HTTP server that always returns 200
  let upstreamServer: http.Server
  let upstreamPort: number
  let booth: Booth
  let request: (input: string | URL, init?: RequestInit) => Promise<Response>

  const setup = async () => {
    upstreamServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, path: _req.url }))
    })
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve))
    upstreamPort = (upstreamServer.address() as { port: number }).port

    const backend = lndBackend({ url: aliceUrl!, macaroon: aliceMacaroon! })

    booth = new Booth({
      adapter: 'web-standard',
      backend,
      pricing: { '/api/route': 10 },
      upstream: `http://127.0.0.1:${upstreamPort}`,
      rootKey: 'b'.repeat(64),
      storage: memoryStorage(),
      defaultInvoiceAmount: 1000,
      getClientIp: () => '127.0.0.1',
    })

    const middleware = booth.middleware as WebStandardHandler
    const invoiceStatusHandler = booth.invoiceStatusHandler as WebStandardHandler
    const createInvoiceHandler = booth.createInvoiceHandler as WebStandardHandler

    request = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input, 'http://localhost')
      const req = new Request(url, init)
      const path = url.pathname
      if (path.startsWith('/invoice-status/')) return invoiceStatusHandler(req)
      if (path === '/create-invoice') return createInvoiceHandler(req)
      return middleware(req)
    }
  }

  beforeAll(setup)

  afterAll(() => {
    booth?.close()
    upstreamServer?.close()
  })

  it('complete L402 flow: 402 → pay → authorise → proxy', async () => {
    // 1. Request priced endpoint — get 402
    const challengeRes = await request('/api/route')
    expect(challengeRes.status).toBe(402)

    const challengeBody = await challengeRes.json() as {
      l402: {
        invoice: string
        macaroon: string
        payment_hash: string
        amount_sats: number
      }
    }
    const challenge = challengeBody.l402
    expect(challenge.invoice).toMatch(/^lnbc/)
    expect(challenge.macaroon).toBeTruthy()
    expect(challenge.payment_hash).toMatch(/^[0-9a-f]{64}$/)

    // 2. Bob pays the invoice via LND REST
    const payRes = await fetch(`${bobUrl}/v1/channels/transactions`, {
      method: 'POST',
      headers: {
        'Grpc-Metadata-macaroon': bobMacaroon!,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ payment_request: challenge.invoice }),
    })

    expect(payRes.ok).toBe(true)
    const payData = await payRes.json() as {
      payment_preimage: string
      payment_error?: string
    }
    expect(payData.payment_error).toBeFalsy()

    const preimage = Buffer.from(payData.payment_preimage, 'base64').toString('hex')

    // 3. Request with L402 header — should be authorised and proxied
    const authedRes = await request('/api/route', {
      headers: { Authorization: `L402 ${challenge.macaroon}:${preimage}` },
    })

    expect(authedRes.status).toBe(200)
    const body = await authedRes.json()
    expect(body.ok).toBe(true)

    // 4. Verify credit balance header
    const balance = authedRes.headers.get('X-Credit-Balance')
    expect(balance).toBeTruthy()
    // Paid 1000 sats, route costs 10 → balance should be 990
    expect(Number(balance)).toBe(990)
  }, 60_000)

  it('subsequent requests deduct from credit balance', async () => {
    // Uses state from previous test — same booth instance.
    // Need a fresh invoice since the previous one is already settled.
    const challengeRes = await request('/api/route')
    expect(challengeRes.status).toBe(402)

    const challengeBody = await challengeRes.json() as {
      l402: { invoice: string; macaroon: string }
    }
    const challenge = challengeBody.l402

    // Bob pays
    const payRes = await fetch(`${bobUrl}/v1/channels/transactions`, {
      method: 'POST',
      headers: {
        'Grpc-Metadata-macaroon': bobMacaroon!,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ payment_request: challenge.invoice }),
    })
    const payData = await payRes.json() as { payment_preimage: string }
    const preimage = Buffer.from(payData.payment_preimage, 'base64').toString('hex')

    // First request: 1000 - 10 = 990
    const r1 = await request('/api/route', {
      headers: { Authorization: `L402 ${challenge.macaroon}:${preimage}` },
    })
    expect(r1.status).toBe(200)
    expect(Number(r1.headers.get('X-Credit-Balance'))).toBe(990)

    // Second request: 990 - 10 = 980
    const r2 = await request('/api/route', {
      headers: { Authorization: `L402 ${challenge.macaroon}:${preimage}` },
    })
    expect(r2.status).toBe(200)
    expect(Number(r2.headers.get('X-Credit-Balance'))).toBe(980)
  }, 60_000)

  it('pays an MPP charge on regtest once with independent app authentication', async () => {
    const charge = new Booth({
      adapter: 'web-standard', backend: lndBackend({ url: aliceUrl!, macaroon: aliceMacaroon! }),
      upstream: 'http://127.0.0.1:' + upstreamPort, storage: memoryStorage(), pricing: { '/data': 10 },
      ietfPayment: { realm: 'api.test', header: 'Payment-Authorization', forwardBearer: true },
    })
    try {
      const call = (headers: Record<string, string> = {}) => charge.middleware(new Request('https://api.test/data', { headers }))
      const response = await call()
      const auth = response.headers.get('www-authenticate')!.split(', Payment ').pop()!
      const challenge = Object.fromEntries([...auth.matchAll(/(\w+)="([^"]+)"/g)].map(m => [m[1], m[2]]))
      const request = JSON.parse(Buffer.from(challenge.request, 'base64url').toString())
      expect(request).toMatchObject({ amount: '10', currency: 'sat', methodDetails: { network: 'regtest' } })
      expect(request.methodDetails.invoice).toMatch(/^lnbcrt/)
      const bob = lndBackend({ url: bobUrl!, macaroon: bobMacaroon! })
      const { preimage } = await bob.sendPayment!(request.methodDetails.invoice)
      const credential = 'Payment ' + Buffer.from(JSON.stringify({ challenge, payload: { preimage } })).toString('base64url')
      const headers = { Authorization: 'Bearer demo', 'Payment-Authorization': credential }
      const paid = await call(headers)
      expect(paid.status).toBe(200)
      expect(JSON.parse(Buffer.from(paid.headers.get('Payment-Receipt')!, 'base64url').toString()))
        .toMatchObject({ status: 'success', reference: request.methodDetails.paymentHash, challengeId: challenge.id })
      expect((await call(headers)).status).toBe(402)
    } finally { charge.close() }
  }, 60_000)

  // The Cashu mint is simulated: `melt` pays the booth's own invoice, `swap` does not touch it.
  // `race` pays over Lightning, and uses the preimage, while the token is being swapped.
  it.each([
    { name: 'credits both payments, if told to, when Lightning follows a swapped Cashu token', order: ['swap', 'pay'], creditBothPayments: true, redeemed: 1, total: 2000 },
    { name: 'credits both payments, if told to, when Lightning is used during the swap', order: ['race'], creditBothPayments: true, redeemed: 1, total: 2000 },
    { name: 'credits the first payment by default when Lightning follows a swapped Cashu token', order: ['swap', 'pay'], redeemed: 1, total: 1000 },
    { name: 'credits once when the Cashu token is melted into the invoice', order: ['melt'], redeemed: 1, total: 1000 },
    { name: 'credits both payments, if told to, when a swapped Cashu token follows Lightning', order: ['pay', 'swap'], creditBothPayments: true, redeemed: 1, total: 2000 },
    { name: 'credits the first payment by default when a swapped Cashu token follows Lightning', order: ['pay', 'swap'], redeemed: 1, total: 1000 },
    { name: 'credits the Lightning payment when a Cashu token cannot be melted into the paid invoice', order: ['pay', 'melt'], redeemed: 1, total: 1000 },
  ])('$name', async ({ order, creditBothPayments, redeemed, total }) => {
    const bob = lndBackend({ url: bobUrl!, macaroon: bobMacaroon! })
    let invoice = ''
    let preimage = ''
    let redemptions = 0
    const alice = lndBackend({ url: aliceUrl!, macaroon: aliceMacaroon! })
    const pay = async () => {
      ({ preimage } = await bob.sendPayment!(invoice))
      const paymentHash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex')
      await vi.waitFor(async () => expect((await alice.checkInvoice(paymentHash)).paid).toBe(true), { timeout: 10_000, interval: 200 })
    }
    let macaroon = ''
    const use = (secret: string) => both.middleware(new Request('https://api.test/data', {
      headers: { Authorization: `L402 ${macaroon}:${secret}` },
    }))
    let spent = 0
    const both = new Booth({
      adapter: 'web-standard', backend: alice,
      upstream: 'http://127.0.0.1:' + upstreamPort, storage: memoryStorage(), pricing: { '/data': 10 },
      rootKey: 'd'.repeat(64), defaultInvoiceAmount: 1000, getClientIp: () => '127.0.0.1',
      redeemCashu: async () => {
        redemptions++
        if (!order.includes('swap')) await pay()
        if (order.includes('race')) { expect((await use(preimage)).status).toBe(200); spent += 10 }
        return 1000
      },
      creditBothPayments,
    })
    try {
      const { l402 } = await (await both.middleware(new Request('https://api.test/data'))).json() as {
        l402: { invoice: string; macaroon: string; payment_hash: string; payment_url: string }
      }
      ;({ invoice, macaroon } = l402)
      const statusToken = new URL(l402.payment_url, 'https://api.test').searchParams.get('token')
      let suffix = ''
      for (const step of order) {
        if (step === 'pay') { await pay(); continue }
        const response = await both.cashuRedeemHandler!(new Request('https://api.test/cashu-redeem', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: 'cashuA', paymentHash: l402.payment_hash, statusToken }),
        }))
        // The node refuses to pay an invoice twice, so that redemption stays pending
        const refused = step === 'melt' && order.includes('pay')
        expect(response.status).toBe(refused ? 202 : 200)
        if (!refused) suffix = (await response.json() as { token_suffix: string }).token_suffix
      }
      expect(redemptions).toBe(redeemed)

      for (const secret of [suffix, preimage, preimage, suffix].filter(Boolean)) {
        const response = await use(secret)
        expect(response.status).toBe(200)
        spent += 10
        if (secret === preimage) expect(Number(response.headers.get('X-Credit-Balance'))).toBe(total - spent)
      }
    } finally { both.close() }
  }, 60_000)
})
