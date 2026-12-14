import { simulatedInvoice } from '../backends/simulator.js'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Booth } from '../booth.js'
import { memoryStorage } from '../storage/memory.js'
import { sqliteStorage } from '../storage/sqlite.js'
import { mintMacaroon } from '../macaroon.js'
import { handleInvoiceStatus, renderInvoiceStatusHtml } from './invoice-status.js'
import { handleCashuRedeem } from './cashu-redeem.js'
import { createTollBooth } from './toll-booth.js'
import { createLnurlcashRail } from './lnurlcash-rail.js'
import { createIETFPaymentRail } from './ietf-payment.js'
import { createX402Rail } from './x402-rail.js'

const hex = () => randomBytes(32).toString('hex')
const rootKey = hex()
const config = {
  rootKey, upstream: 'https://fixture.invalid', strictPricing: true,
  pricing: { '/api': { default: { sats: 5, usd: 2 }, premium: { sats: 42, usd: 15 } } },
}
const req = { path: '/api', tier: 'premium', method: 'GET', headers: {}, ip: '127.0.0.1' }
const backend = {
  createInvoice: async (amount: number) => { const paymentHash = hex(); return { bolt11: simulatedInvoice(amount, paymentHash), paymentHash } },
  checkInvoice: async () => ({ paid: false }),
}

describe.each(['memory', 'sqlite'])('%s recovery', kind => {
  it('recovers a spendable credential once and honours it alongside unpaid Lightning', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'booth-recover-'))
    const open = () => sqliteStorage({ path: join(dir, 'ledger.db') })
    let storage = kind === 'memory' ? memoryStorage() : open()
    const paymentHash = hex()
    const statusToken = hex()
    const macaroon = mintMacaroon(rootKey, paymentHash, 500)
    storage.storeInvoice(paymentHash, 'lnfixture', 500, macaroon, statusToken)
    storage.claimForRedeem(paymentHash, 'fixture', -5000)
    if (kind === 'sqlite') {
      storage.close()
      storage = open()
    }
    const redeem = vi.fn(async () => 500)
    const booth = new Booth({ ...config, adapter: 'web-standard', storage, backend, redeemCashu: redeem })
    try {
      await vi.waitFor(() => expect(storage.isSettled(paymentHash)).toBe(true))
      const status = await handleInvoiceStatus({ storage, backend }, paymentHash, statusToken)
      expect(status).toMatchObject({ paid: true, tokenSuffix: expect.stringMatching(/^[a-f0-9]{64}$/) })
      const page = await renderInvoiceStatusHtml({ storage, backend }, paymentHash, statusToken)
      expect(page.html).toContain(macaroon + ':' + status.tokenSuffix)
      const retry = await handleCashuRedeem({ storage, redeem }, { token: 'fixture', paymentHash, statusToken })
      expect(retry).toEqual({ success: true, credited: 0, tokenSuffix: status.tokenSuffix })
      expect(redeem).toHaveBeenCalledTimes(1)
      const engine = createTollBooth({ ...config, storage })
      expect(await engine.handle({ ...req, headers: { authorization: 'L402 ' + macaroon + ':' + status.tokenSuffix } }))
        .toMatchObject({ action: 'proxy', creditBalance: 458 })
    } finally {
      booth.close()
      rmSync(dir, { recursive: true })
    }
  })

  it('repairs legacy funded settlements only after verifying the invoice token', async () => {
    const storage = kind === 'memory' ? memoryStorage() : sqliteStorage()
    try {
      const hash = hex(), token = hex()
      storage.storeInvoice(hash, '', 500, 'mac', token)
      storage.settleWithCredit(hash, 500)
      expect((await handleInvoiceStatus({ storage }, hash, hex())).found).toBe(false)
      expect(storage.getSettlementSecret(hash)).toBeUndefined()
      const result = await handleInvoiceStatus({ storage }, hash, token)
      expect(result.tokenSuffix).toMatch(/^[a-f0-9]{64}$/)
      expect(storage.getSettlementSecret(hash)).toBe(result.tokenSuffix)
      expect(storage.balance(hash)).toBe(500)
    } finally { storage.close() }
  })
})

it('uses the requested tier for probes, all per-request quotations and free credits', async () => {
  const storage = memoryStorage()
  const rails = [
    createLnurlcashRail({ mints: ['mint.example.com'], onNoteReceived: () => {} }, storage),
    createIETFPaymentRail({ backend, storage, realm: 'test', hmacSecret: hex() }),
    createX402Rail({ network: 'base', receiverAddress: '0x' + '3'.repeat(40), facilitator: { verify: vi.fn() } }),
  ]
  const engine = createTollBooth({ ...config, storage, rails })
  expect(await engine.handle({ ...req, method: 'HEAD' })).toMatchObject({
    headers: { 'X-L402-Price-Sats': '42', 'X-L402-Price-Usd': '15' },
  })
  expect(await engine.handle(req)).toMatchObject({
    body: { lnurlcash: { amount: '42' }, ietf_payment: { amount_sats: 42 }, x402: { amount_usd: 15 } },
  })
  const free = createTollBooth({ ...config, storage, freeTier: { creditsPerDay: 100 } })
  expect(await free.handle(req)).toMatchObject({ freeRemaining: 58 })
})

it('keeps a failed observer outside the paid request and challenge flow', async () => {
  const storage = memoryStorage()
  const secret = hex()
  const paymentHash = createHash('sha256').update(Buffer.from(secret, 'hex')).digest('hex')
  const fail = () => { throw new Error('observer unavailable') }
  const engine = createTollBooth({ ...config, storage, onPayment: fail, onRequest: async () => fail(), onChallenge: fail })
  expect(await engine.handle(req)).toMatchObject({ status: 402 })
  const authorization = 'L402 ' + mintMacaroon(rootKey, paymentHash, 100) + ':' + secret
  expect(await engine.handle({ ...req, headers: { authorization } })).toMatchObject({ action: 'proxy', creditBalance: 58 })
})
