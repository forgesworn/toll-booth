import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { doctor } from './doctor.js'
import { failoverBackend } from './backends/failover.js'
import { paymentSimulator } from './backends/simulator.js'
import { sqliteStorage } from './storage/sqlite.js'
import { memoryStorage } from './storage/memory.js'
import { createTollBooth } from './core/toll-booth.js'

const config = {
  rootKey: randomBytes(32).toString('hex'), pricing: { '/a': 10 }, strictPricing: true,
  upstream: 'https://fixture.invalid', adapter: 'express' as const,
}

it('checks configuration, rates and backend availability without making an invoice or redeeming a claim', async () => {
  const storage = memoryStorage()
  storage.claimForRedeem('a'.repeat(64), 'fixture', -5000)
  const backend = paymentSimulator()
  const create = vi.spyOn(backend, 'createInvoice')
  const redeemCashu = vi.fn()
  const input = { ...config, storage, backend, redeemCashu, lnurlcash: { mints: ['mint.example.com'], onNoteReceived: () => {} } }
  expect((await doctor(input)).every(c => c.ok)).toBe(true)
  expect(create).not.toHaveBeenCalled()
  expect(redeemCashu).not.toHaveBeenCalled()
  backend.fail(true)
  const checks = await doctor({ ...input, pricing: { '/a': -1 }, rootKey: '' })
  expect(checks.filter(c => !c.ok).map(c => c.name)).toEqual(['configuration', 'pricing', 'lightning'])
})

it('recovers the issuing wallet after restart and never repeats an ambiguous outbound payment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'booth-routing-'))
  const path = join(dir, 'ledger.db')
  let storage = sqliteStorage({ path })
  const a = Object.assign(paymentSimulator(), { sendPayment: vi.fn().mockRejectedValue(new Error('unknown')) })
  const b = Object.assign(paymentSimulator(), { sendPayment: vi.fn() })
  const pool = () => failoverBackend({ a, b }, storage.invoiceRoutes!, { refundBackend: 'a' })
  try {
    const backend = pool()
    a.fail(true)
    expect(await backend.health()).toEqual({ a: false, b: true })
    const engine = createTollBooth({ ...config, storage, backend })
    const req = { method: 'GET', path: '/a', ip: '127.0.0.1', headers: {} }
    const result = await engine.handle(req)
    if (result.action !== 'challenge') throw new Error('Expected a challenge')
    const { payment_hash: hash, macaroon } = result.body.l402 as Record<string, string>
    const preimage = b.settle(hash)
    a.fail(false)
    storage.close()
    storage = sqliteStorage({ path })
    const restored = pool()
    expect(await restored.checkInvoice(hash)).toEqual({ paid: true, preimage })
    const next = createTollBooth({ ...config, storage, backend: restored })
    const authorization = 'L402 ' + macaroon + ':' + preimage
    expect(await next.handle({ ...req, headers: { authorization } })).toMatchObject({ action: 'proxy', creditBalance: 990 })
    await expect(restored.sendPayment!('fixture')).rejects.toThrow('unknown')
    expect(a.sendPayment).toHaveBeenCalledOnce()
    expect(b.sendPayment).not.toHaveBeenCalled()
  } finally { storage.close(); rmSync(dir, { recursive: true }) }
})
