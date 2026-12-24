import { describe, it, expect, vi, beforeEach } from 'vitest'
import { btcpayBackend, type BTCPayConfig } from './btcpay.js'
import { simulatedInvoice } from './simulator.js'

const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)

beforeEach(() => mockFetch.mockReset())

// Real 1 sat invoice, its payment hash and the preimage that hashes to it
const INVOICE = 'lnbc10n1pj48ugqpp5urnh55r5z2cjpahduc0ky22mrfajluva8hxg7ujnu5txx3cv3z8qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqgp0xzz'
const VALID_HASH = 'e0e77a507412b120f6ede61f62295b1a7b2ff19d3dcc8f7253e51663470c888e'
const PREIMAGE = 'aa'.repeat(32)
const BASE = 'https://btcpay.example.com/api/v1/stores/store123/lightning/BTC'

describe('btcpayBackend', () => {
  const backend = btcpayBackend({
    url: 'https://btcpay.example.com',
    storeId: 'store123',
    apiKey: 'test-api-key',
  })

  describe('createInvoice', () => {
    it('calls POST /lightning/BTC/invoices with millisatoshis and expiry', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({
          id: VALID_HASH,
          status: 'Unpaid',
          BOLT11: INVOICE,
          paymentHash: VALID_HASH,
        }),
      })

      const invoice = await backend.createInvoice(1, 'test memo')

      expect(mockFetch).toHaveBeenCalledOnce()
      const [url, opts] = mockFetch.mock.calls[0]
      expect(url).toBe(`${BASE}/invoices`)
      expect(opts.method).toBe('POST')
      expect(opts.headers['Authorization']).toBe('token test-api-key')
      expect(opts.headers['Content-Type']).toBe('application/json')
      expect(opts.signal).toBeInstanceOf(AbortSignal)

      const body = JSON.parse(opts.body)
      expect(body.amount).toBe('1000')
      expect(body.description).toBe('test memo')
      expect(body.expiry).toBe(3600)
      expect(body.privateRouteHints).toBe(false)

      expect(invoice.bolt11).toBe(INVOICE)
      expect(invoice.paymentHash).toBe(VALID_HASH)
    })

    it('uses default memo when none provided', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ status: 'Unpaid', BOLT11: INVOICE, paymentHash: VALID_HASH }),
      })

      await backend.createInvoice(1)

      const body = JSON.parse(mockFetch.mock.calls[0][1].body)
      expect(body.description).toBe('toll-booth payment')
    })

    it('uses the configured expiry and private route hints', async () => {
      const b = btcpayBackend({
        url: 'https://btcpay.example.com', storeId: 'store123', apiKey: 'key', expirySecs: 600, privateRouteHints: true,
      })
      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ status: 'Unpaid', BOLT11: INVOICE, paymentHash: VALID_HASH }),
      })

      await b.createInvoice(1)

      expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toMatchObject({ expiry: 600, privateRouteHints: true })
    })

    it.each([0, -1, 1.5, NaN, 31_536_001])('rejects the expiry %s at construction', (expirySecs) => {
      expect(() => btcpayBackend({ url: 'https://btcpay.example.com', storeId: 'store123', apiKey: 'key', expirySecs }))
        .toThrow('btcpayBackend: expirySecs must be a positive integer of at most 31536000')
    })

    it.each([0, -1, 1.5, NaN, Infinity, 2 ** 31])('rejects the timeout %s at construction', (timeout) => {
      expect(() => btcpayBackend({ url: 'https://btcpay.example.com', storeId: 'store123', apiKey: 'key', timeout }))
        .toThrow('btcpayBackend: timeout must be a positive integer')
    })

    it.each(['', 'true', '1', 1])('rejects the private route hints setting %j at construction', (value) => {
      expect(() => btcpayBackend({ url: 'https://btcpay.example.com', storeId: 'store123', apiKey: 'key', privateRouteHints: value as unknown as boolean }))
        .toThrow('btcpayBackend: privateRouteHints must be true or false')
    })

    it('strips trailing slash from URL, then trims and encodes the store ID', async () => {
      const b = btcpayBackend({ url: 'https://btcpay.example.com/', storeId: 'a/b\n', apiKey: 'key' })
      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ status: 'Unpaid', BOLT11: INVOICE, paymentHash: VALID_HASH }),
      })

      await b.createInvoice(1)
      expect(mockFetch.mock.calls[0][0]).toBe('https://btcpay.example.com/api/v1/stores/a%2Fb/lightning/BTC/invoices')
    })

    it.each(['.', '..', ' ..\n'])('rejects the store ID %j, which would change the API path', (storeId) => {
      expect(() => btcpayBackend({ url: 'https://btcpay.example.com', storeId, apiKey: 'key' }))
        .toThrow('btcpayBackend: storeId is not a store ID')
    })

    // As a floating point product this amount is wrong
    it('sends a large amount as exact millisatoshis', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 400 })

      await expect(backend.createInvoice(9_007_199_254_740_971)).rejects.toThrow('HTTP 400')
      expect(JSON.parse(mockFetch.mock.calls[0][1].body).amount).toBe('9007199254740971000')
    })

    it.each([
      { status: 'Unpaid', BOLT11: INVOICE },
      { status: 'Unpaid', BOLT11: INVOICE, paymentHash: VALID_HASH.toUpperCase() },
      null,
    ])('throws when the response %j has no valid payment hash', async (body) => {
      mockFetch.mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify(body) })

      await expect(backend.createInvoice(1)).rejects.toThrow(/payment hash/)
    })

    // The first three decode to the right invoice, but would break the response header or its type
    it.each([`${INVOICE}\r\n`, ` ${INVOICE}`, [INVOICE], '', undefined])('throws without quoting the invoice when BOLT11 is %j', async (BOLT11) => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ status: 'Unpaid', BOLT11, paymentHash: VALID_HASH }),
      })

      await expect(backend.createInvoice(1)).rejects.toThrow(new Error('BTCPay createInvoice returned no valid invoice'))
    })

    it.each(['Paid', 'Expired', undefined])('throws when the new invoice is already %s', async (status) => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ status, BOLT11: INVOICE, paymentHash: VALID_HASH }),
      })

      await expect(backend.createInvoice(1)).rejects
        .toThrow(new Error('BTCPay createInvoice returned an invoice that is not awaiting payment'))
    })

    it.each([0, -1, 1.5, NaN])('rejects the invalid amount %s without calling BTCPay', async (amount) => {
      await expect(backend.createInvoice(amount)).rejects.toThrow(/positive safe integer/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws when the invoice amount does not match the request', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ status: 'Unpaid', BOLT11: INVOICE, paymentHash: VALID_HASH }),
      })

      await expect(backend.createInvoice(2)).rejects.toThrow(/commitment/)
    })

    it('throws when the invoice does not match the payment hash', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ status: 'Unpaid', BOLT11: INVOICE, paymentHash: 'b'.repeat(64) }),
      })

      await expect(backend.createInvoice(1)).rejects.toThrow(/commitment/)
    })

    it('throws on HTTP error', async () => {
      const cancel = vi.fn()
      const start = (c: ReadableStreamDefaultController) => c.enqueue(new TextEncoder().encode('leak-canary'))
      mockFetch.mockResolvedValueOnce(new Response(new ReadableStream({ start, cancel }), { status: 403 }))

      await expect(backend.createInvoice(1)).rejects.toThrow(new Error('BTCPay createInvoice failed (HTTP 403)'))
      expect(cancel, 'releases the connection').toHaveBeenCalledOnce()
    })
  })

  describe('apiKey', () => {
    const make = (apiKey: string) => btcpayBackend({ url: 'https://btcpay.example.com', storeId: 'store123', apiKey })

    it.each(['leak\ncanary', 'leak\0canary', 'leak canary', 'leak\u00e9canary'])('rejects %j without revealing it', (apiKey) => {
      expect(() => make(apiKey)).toThrow(new Error('btcpayBackend: apiKey must be printable ASCII without spaces'))
    })

    it('ignores surrounding whitespace, such as the newline at the end of a key file', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify({ status: 'Unpaid', paymentHash: VALID_HASH }) })
      await make('key\n').checkInvoice(VALID_HASH)
      expect(mockFetch.mock.calls[0][1].headers['Authorization']).toBe('token key')
    })
  })

  describe('network', () => {
    const config = { url: 'https://btcpay.example.com', storeId: 'store123', apiKey: 'key' }
    const respondWith = (prefix: string) => mockFetch.mockResolvedValueOnce({
      ok: true,
      text: async () => JSON.stringify({ status: 'Unpaid', BOLT11: simulatedInvoice(1, VALID_HASH, prefix), paymentHash: VALID_HASH }),
    })

    it.each([
      ['mainnet', 'bc'], ['testnet', 'tb'], ['signet', 'tbs'], ['regtest', 'bcrt'],
    ] as const)('%s accepts only invoices for that network', async (network, prefix) => {
      const b = btcpayBackend({ ...config, network })
      respondWith(prefix)
      expect((await b.createInvoice(1)).paymentHash).toBe(VALID_HASH)
      respondWith(prefix === 'bc' ? 'bcrt' : 'bc')
      await expect(b.createInvoice(1)).rejects.toThrow(/commitment: invoice is on/)
    })

    it('expects mainnet by default', async () => {
      respondWith('bcrt')
      await expect(backend.createInvoice(1)).rejects.toThrow(/invoice is on bcrt, expected bc/)
    })

    it.each(['bcrt', 'toString', ''])('rejects the unknown network "%s" at construction', (network) => {
      expect(() => btcpayBackend({ ...config, network: network as BTCPayConfig['network'] }))
        .toThrow('btcpayBackend: network must be one of mainnet, testnet, signet, regtest')
    })
  })

  describe('checkInvoice', () => {
    it('returns paid=true with preimage when settled', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({
          id: VALID_HASH,
          status: 'Paid',
          paymentHash: VALID_HASH,
          preimage: PREIMAGE,
        }),
      })

      const status = await backend.checkInvoice(VALID_HASH)

      expect(mockFetch).toHaveBeenCalledOnce()
      const [url, opts] = mockFetch.mock.calls[0]
      expect(url).toBe(`${BASE}/invoices/${VALID_HASH}`)
      expect(opts.headers['Authorization']).toBe('token test-api-key')
      expect(opts.signal).toBeInstanceOf(AbortSignal)
      expect(status.paid).toBe(true)
      expect(status.preimage).toBe(PREIMAGE)
    })

    // LNDhub stores report a paid invoice this way: unpaid would hide the fault
    it.each([undefined, null, '', 'b'.repeat(64)])('returns paid without a preimage when it is %s', async (preimage) => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ status: 'Paid', paymentHash: VALID_HASH, preimage }),
      })

      await expect(backend.checkInvoice(VALID_HASH)).resolves.toEqual({ paid: true })
    })

    // BTCPay withholds the preimage until payment; the status must decide even if it did not
    it.each([
      ['Unpaid', null], ['Unpaid', PREIMAGE], ['Expired', null], ['Expired', PREIMAGE],
    ])('returns only paid=false when %s with preimage %s', async (status, preimage) => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ status, paymentHash: VALID_HASH, preimage }),
      })

      await expect(backend.checkInvoice(VALID_HASH)).resolves.toEqual({ paid: false })
    })

    it.each([undefined, null, 'Settled'])('throws on the unexpected status %s', async (status) => {
      mockFetch.mockResolvedValueOnce(Response.json({ status, paymentHash: VALID_HASH, preimage: PREIMAGE }))

      await expect(backend.checkInvoice(VALID_HASH)).rejects
        .toThrow(new Error('BTCPay checkInvoice returned an unknown invoice status'))
    })

    it.each([
      null,
      {},
      { status: 'Unpaid' },
      { status: 'Unpaid', paymentHash: null },
      { status: 'Unpaid', paymentHash: 'b'.repeat(64) },
      { status: 'Paid', paymentHash: 'b'.repeat(64), preimage: PREIMAGE },
    ])('throws when the answer is not for this invoice: %j', async (body) => {
      mockFetch.mockResolvedValueOnce(Response.json(body))

      await expect(backend.checkInvoice(VALID_HASH)).rejects
        .toThrow(new Error('BTCPay checkInvoice returned a different invoice'))
    })

    it.each([
      '{"code":"other","message":"invoice-not-found"}', '{"code":"invoice-not-found"', 'invoice-not-found', 'null',
    ])('throws on the 404 body %s', async (body) => {
      mockFetch.mockResolvedValueOnce(new Response(body, { status: 404 }))

      await expect(backend.checkInvoice(VALID_HASH)).rejects.toThrow(new Error('BTCPay checkInvoice failed (HTTP 404)'))
    })

    it('returns notFound when BTCPay does not know the invoice', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        text: async () => '{"code":"invoice-not-found","message":"Impossible to find a lightning invoice with this id"}',
      })

      await expect(backend.checkInvoice(VALID_HASH)).resolves.toEqual({ paid: false, notFound: true })
    })

    it('throws when an error other than 404 mentions a missing invoice', async () => {
      mockFetch.mockResolvedValueOnce(Response.json({ code: 'invoice-not-found' }, { status: 502 }))
      await expect(backend.checkInvoice(VALID_HASH)).rejects.toThrow('HTTP 502')
    })

    it('throws when the store has no Lightning node', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        text: async () => '{"code":"lightning-not-configured","message":"The lightning node is not set up"}',
      })

      await expect(backend.checkInvoice(VALID_HASH)).rejects.toThrow(/404/)
    })

    it('throws on 401 (auth failure)', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 401,
        text: async () => 'leak-canary',
      })

      await expect(backend.checkInvoice(VALID_HASH)).rejects.toThrow(new Error('BTCPay checkInvoice failed (HTTP 401)'))
    })

    it('releases the connection of a failed lookup without reading the reply', async () => {
      const cancel = vi.fn()
      mockFetch.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status: 502 }))

      await expect(backend.checkInvoice(VALID_HASH)).rejects.toThrow(new Error('BTCPay checkInvoice failed (HTTP 502)'))
      expect(cancel).toHaveBeenCalledOnce()
    })

    it('throws on 503 (node unavailable)', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 503,
        text: async () => '{"code":"lightning-node-unavailable"}',
      })

      await expect(backend.checkInvoice(VALID_HASH)).rejects.toThrow(/503/)
    })

    it('rejects invalid payment hash', async () => {
      await expect(backend.checkInvoice('not-a-hash')).rejects.toThrow(/Invalid payment hash/)
    })
  })

  it('does not follow redirects', async () => {
    mockFetch.mockImplementation(async () => new Response(null, { status: 308, headers: { Location: 'https://other.example/' } }))
    const backend = btcpayBackend({ url: 'https://btcpay.example', storeId: 'store1', apiKey: 'key' })
    await expect(backend.createInvoice(1)).rejects.toThrow('HTTP 308')
    await expect(backend.checkInvoice('0'.repeat(64))).rejects.toThrow('HTTP 308')
    expect(mockFetch.mock.calls.map(([, init]) => init.redirect)).toEqual(['manual', 'manual'])
  })

  it.each([[undefined, 30_000], [1234, 1234]])('with timeout %s, limits each request to %i ms', async (timeout, expected) => {
    const spy = vi.spyOn(AbortSignal, 'timeout')
    try {
      mockFetch.mockImplementation(async () => new Response(null, { status: 503 }))
      const b = btcpayBackend({ url: 'https://btcpay.example.com', storeId: 'store123', apiKey: 'key', timeout })
      await expect(b.createInvoice(1)).rejects.toThrow('HTTP 503')
      await expect(b.checkInvoice(VALID_HASH)).rejects.toThrow('HTTP 503')
      expect(spy.mock.calls).toEqual([[expected], [expected]])
    } finally {
      spy.mockRestore()
    }
  })

  it('reports a timeout while reading the body as a timeout', async () => {
    const timeout = new DOMException('The operation timed out.', 'TimeoutError')
    mockFetch.mockResolvedValue({ ok: true, status: 200, text: async () => { throw timeout } })
    await expect(backend.createInvoice(1)).rejects.toBe(timeout)
    await expect(backend.checkInvoice(VALID_HASH)).rejects.toBe(timeout)
  })

  describe('invalid JSON from BTCPay', () => {
    const canary = '{"secret":"canary"'
    const badJson = (status: number) => ({
      ok: true,
      status,
      text: async () => canary,
    })

    it('createInvoice rejects without leaking the body', async () => {
      mockFetch.mockResolvedValueOnce(badJson(200))
      const err = await backend.createInvoice(1).catch((e) => e)
      expect(err.message).toBe('BTCPay createInvoice returned invalid JSON (HTTP 200)')
      expect(err.cause).toBeUndefined()
      expect(String(err.stack)).not.toContain('canary')
    })

    it('checkInvoice rejects without leaking the body', async () => {
      mockFetch.mockResolvedValueOnce(badJson(200))
      const err = await backend.checkInvoice(VALID_HASH).catch((e) => e)
      expect(err.message).toBe('BTCPay checkInvoice returned invalid JSON (HTTP 200)')
      expect(err.cause).toBeUndefined()
      expect(String(err.stack)).not.toContain('canary')
    })
  })
})
