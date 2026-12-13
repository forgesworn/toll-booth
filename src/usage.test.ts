import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { Booth } from './booth.js'
import { memoryStorage } from './storage/memory.js'
import { mintMacaroon } from './macaroon.js'

const hex = () => randomBytes(32).toString('hex')
const rootKey = hex()
const config = {
  rootKey, adapter: 'web-standard' as const, upstream: 'https://fixture.invalid',
  strictPricing: true, pricing: { '/a': { sats: 8, usd: 15 } },
}
const request = (headers: Record<string, string>) => new Request('https://test/a', { headers })

it('separates cents, counts a payment once across restarts and reconciles actual usage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'booth-stats-'))
  const dbPath = join(dir, 'usage.db')
  const onPayment = vi.fn()
  const payment = { sender: 'test', signature: 'sig', network: 'base', nonce: 'fixture', amount: 50 }
  const txHash = hex()
  const open = () => new Booth({
    ...config, persistStats: true, dbPath, onPayment,
    x402: { network: 'base', receiverAddress: '0x' + '3'.repeat(40), facilitator: {
      verify: async () => ({ valid: true, txHash, amount: 50, sender: 'test' }),
    } },
  })
  const upstream = vi.fn(async () => new Response('paid', { headers: { 'x-toll-cost': '10' } }))
  vi.stubGlobal('fetch', upstream)
  let booth = open()
  try {
    for (const balance of [40, 30]) {
      const res = await booth.middleware(request({ 'x-payment': JSON.stringify(payment) }))
      expect(res.headers.get('x-credit-balance')).toBe(String(balance))
      booth.close()
      booth = open()
    }
    expect(onPayment).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ rail: 'x402', currency: 'usd', amount: 50, amountSats: 0 }))
    expect(booth.stats.snapshot().usage).toEqual([
      { rail: 'x402', currency: 'usd', payments: 1, credited: 50, requests: 2, consumed: 20, refunded: 0 },
    ])
    expect(booth.stats.snapshot().revenue.invoicesPaid).toBe(0)
    expect(booth.stats.snapshot().revenue.totalConsumed).toBe(0)
    expect(new Headers(upstream.mock.calls[0][1].headers).has('x-payment')).toBe(false)
  } finally {
    booth.close()
    vi.unstubAllGlobals()
    rmSync(dir, { recursive: true })
  }
})

it('counts a Cashu redemption once, including retries and subsequent L402 usage', async () => {
  const storage = memoryStorage()
  const booth = new Booth({ ...config, storage, redeemCashu: async () => 50 })
  const paymentHash = hex(), statusToken = hex()
  const mac = mintMacaroon(rootKey, paymentHash, 50)
  storage.storeInvoice(paymentHash, '', 50, mac, statusToken)
  vi.stubGlobal('fetch', async () => new Response('ok'))
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await booth.cashuRedeemHandler!(new Request('https://test/cashu-redeem', {
        method: 'POST', body: JSON.stringify({ token: 'fixture', paymentHash, statusToken }),
      }))
      const { token_suffix } = await res.json()
      expect((await booth.middleware(request({ authorization: 'L402 ' + mac + ':' + token_suffix }))).status).toBe(200)
    }
    expect(booth.stats.snapshot().revenue).toEqual({
      invoicesPaid: 0, cashuRedemptions: 1, totalCredited: 50, totalConsumed: 16,
    })
  } finally { booth.close(); vi.unstubAllGlobals() }
})
