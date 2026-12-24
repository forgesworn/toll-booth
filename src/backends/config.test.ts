import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { btcpayBackend } from './btcpay.js'
import { clnBackend } from './cln.js'
import { lnbitsBackend } from './lnbits.js'
import { lndBackend } from './lnd.js'
import { phoenixdBackend } from './phoenixd.js'

const base = 'http://[::1]:8000/node/'
const factories = [
  { name: 'phoenixdBackend', field: 'password', make: (url: string, password: string) => phoenixdBackend({ url, password }) },
  { name: 'clnBackend', field: 'rune', make: (url: string, rune: string) => clnBackend({ url, rune }) },
  { name: 'lnbitsBackend', field: 'apiKey', make: (url: string, apiKey: string) => lnbitsBackend({ url, apiKey }) },
  { name: 'lndBackend', field: 'macaroon', make: (url: string, macaroon: string) => lndBackend({ url, macaroon }) },
  { name: 'btcpayBackend', field: 'apiKey', make: (url: string, apiKey: string) => btcpayBackend({ url, storeId: 'store', apiKey }) },
  { name: 'btcpayBackend', field: 'storeId', make: (url: string, storeId: string) => btcpayBackend({ url, storeId, apiKey: 'key' }) },
]

beforeEach(() => { vi.stubGlobal('fetch', vi.fn()) })
afterEach(() => { vi.unstubAllGlobals() })

describe.each(factories)('$name configuration', ({ name, field, make }) => {
  it('rejects missing or invalid base URLs without echoing their contents', () => {
    for (const url of [undefined, '', ' ', 'localhost:123', 'https:/missing', 'https://', 'https://bad host',
      'ftp://private', 'https://user:secret@host', 'https://host/?secret', 'https://host/#secret']) {
      expect(() => make(url!, 'aabb')).toThrow(new Error(name + ': url must be an HTTP(S) base URL without credentials, query or fragment'))
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('names the missing credential at construction', () => {
    for (const value of [undefined, '', '  ']) {
      expect(() => make(base, value!)).toThrow(new RegExp('^' + name + ': ' + field))
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('allows local HTTP and HTTPS and preserves the proxy prefix', async () => {
    make('https://node.example', 'aabb')
    const backend = make(base, 'aabb')
    expect(fetch).not.toHaveBeenCalled()
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ invoices: [], status: 'Unpaid', paymentHash: '0'.repeat(64) }))
    await backend.checkInvoice('0'.repeat(64))
    expect(vi.mocked(fetch).mock.calls[0][0]).toMatch(/^http:\/\/\[::1\]:8000\/node\/[^/]/)
  })

  it('never follows a redirect with the credential attached', async () => {
    const backend = make(base, 'aabb')
    vi.mocked(fetch).mockImplementation(async () => new Response(null, { status: 308, headers: { Location: 'https://other.example/' } }))
    await expect(backend.createInvoice(1)).rejects.toThrow('308')
    await expect(backend.checkInvoice('0'.repeat(64))).rejects.toThrow('308')
    if (backend.sendPayment) await expect(backend.sendPayment('lnbc1')).rejects.toThrow('308')
    if (backend.healthCheck) await expect(backend.healthCheck()).resolves.toBe(false)
    for (const [, init] of vi.mocked(fetch).mock.calls) expect(init?.redirect).toBe('manual')
  })
})

describe.each([
  { name: 'clnBackend', field: 'rune', header: 'Rune', make: (rune: string) => clnBackend({ url: base, rune }) },
  { name: 'lnbitsBackend', field: 'apiKey', header: 'X-Api-Key', make: (apiKey: string) => lnbitsBackend({ url: base, apiKey }) },
])('$name header credential', ({ name, field, header, make }) => {
  it('rejects a value fetch would quote in its error', () => {
    for (const value of ['private\nkey', 'private key', 'private\u2019key', 'private\0key']) {
      expect(() => make(value)).toThrow(new Error(`${name}: ${field} must be printable ASCII without spaces`))
    }
  })

  it('accepts a trailing newline from a secret file', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ invoices: [] }))
    await make('key-_=\n').checkInvoice('0'.repeat(64))
    expect(vi.mocked(fetch).mock.calls[0][1]?.headers).toMatchObject({ [header]: 'key-_=' })
  })
})

describe('LND credentials', () => {
  it('rejects malformed hex without revealing it', () => {
    for (const macaroon of ['odd-secret', '000', 'ab cd']) {
      expect(() => lndBackend({ url: base, macaroon })).toThrow(new Error('lndBackend: macaroon must be hex-encoded bytes'))
    }
  })

  it('reads binary macaroons and keeps file errors private', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'toll-booth-lnd-'))
    const macaroonPath = join(dir, 'private.macaroon')
    try {
      const load = () => lndBackend({ url: base, macaroonPath })
      expect(load).toThrow(new Error('lndBackend: macaroonPath must point to a readable, non-empty file'))
      writeFileSync(macaroonPath, '')
      expect(load).toThrow(new Error('lndBackend: macaroonPath must point to a readable, non-empty file'))
      writeFileSync(macaroonPath, Buffer.from([0, 255]))
      const backend = load()
      expect(fetch).not.toHaveBeenCalled()
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ invoices: [] }))
      await backend.checkInvoice('0'.repeat(64))
      expect(vi.mocked(fetch).mock.calls[0][1]?.headers).toEqual({ 'Grpc-Metadata-macaroon': '00ff' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
