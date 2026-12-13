import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sqliteStorage } from '../storage/sqlite.js'
import { memoryStorage } from '../storage/memory.js'
import type { StorageBackend } from '../storage/interface.js'
import { createTollBooth } from './toll-booth.js'
import { receiptPath } from './discovery.js'
import type { RailVerifyResult } from './payment-rail.js'

const hash = 'a'.repeat(64)
const request = { path: '/work', method: 'GET', headers: {}, ip: '127.0.0.1' }
const lookup = (token: string) => ({ ...request, path: receiptPath, headers: { authorization: 'Receipt ' + token } })

function create(storage: StorageBackend, mode: RailVerifyResult['mode'] = 'credit', onAdjustment = vi.fn()) {
  return createTollBooth({
    storage, rootKey: 'cd'.repeat(32), pricing: { '/work': { usd: 12, sats: 3 } }, strictPricing: true,
    upstream: 'https://upstream.invalid', receipts: true, onAdjustment,
    rails: [{
      type: 'test', creditSupported: mode === 'credit', detect: () => true,
      challenge: async () => ({ headers: {}, body: {} }),
      verify: () => ({ authenticated: true, mode, currency: mode === 'credit' ? 'usd' : 'sat', paymentId: hash }),
    }],
  })
}

it('recovers a pending debit after restart and commits one correction across SQLite connections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'booth-restart-'))
  const path = join(dir, 'db')
  const before = sqliteStorage({ path })
  try {
    before.credit(hash, 12, 'usd')
    const result = await create(before).handle(request)
    if (result.action !== 'proxy') throw new Error('Expected debit')
    const token = result.headers['X-Receipt-Token']
    const id = result.receiptId!
    expect(JSON.stringify(before.receipts!.get(id))).not.toContain(token)
    before.pruneStaleRecords(0)
    before.close()
    const one = sqliteStorage({ path })
    const two = sqliteStorage({ path })
    try {
      const observe = vi.fn()
      const a = create(one, 'credit', observe)
      const b = create(two, 'credit', observe)
      expect(a.pendingPayments()).toMatchObject([{ id, currency: 'usd', estimate: 12, endpoint: '/work' }])
      for (const invalid of [-1, NaN, 3.3, 121]) expect(a.resolvePayment(id, invalid)).toBeUndefined()
      expect(a.reconcile('b'.repeat(64), 0, id).adjusted).toBe(false)
      expect(a.resolvePayment(id, 7)).toMatchObject({ charged: 7, balance: 5 })
      expect(b.resolvePayment(id, 0)).toBeUndefined()
      expect(b.pendingPayments()).toEqual([])
      expect(two.balance(hash, 'usd')).toBe(5)
      expect(two.balance(hash, 'sat')).toBe(0)
      expect(observe).toHaveBeenCalledExactlyOnceWith({ rail: 'test', currency: 'usd', endpoint: '/work', delta: -5 })
      expect(await b.handle(lookup(token))).toMatchObject({ body: { status: 'final', balance: 5 } })
    } finally { one.close(); two.close() }
  } finally { before.close(); rmSync(dir, { recursive: true, force: true }) }
})

it('rolls back the debit if SQLite cannot insert the receipt', async () => {
  const storage = sqliteStorage()
  try {
    storage.credit(hash, 20, 'usd')
    storage.receipts!.put = () => { throw new Error('write failed') }
    await expect(create(storage).handle(request)).rejects.toThrow('write failed')
    expect(storage.balance(hash, 'usd')).toBe(20)
  } finally { storage.close() }
})

describe.each([memoryStorage, sqliteStorage])('%s', factory => {
  it('authenticates a read-only balance check and reports only available credit on a surcharge', async () => {
    const storage = factory()
    try {
      const engine = create(storage)
      storage.credit(hash, 20, 'usd')
      const result = await engine.handle(request)
      if (result.action !== 'proxy') throw new Error('Expected debit')
      const token = result.headers['X-Receipt-Token']
      for (const secret of ['', hash, result.receiptId!]) {
        expect(await engine.handle(lookup(secret))).toMatchObject({ status: 401 })
      }
      storage.credit(hash, 2, 'usd')
      const read = await engine.handle(lookup(token))
      expect(read).toMatchObject({ body: { balance: 10, status: 'pending' } })
      expect(JSON.stringify(read)).not.toContain(hash)
      expect(engine.resolvePayment(result.receiptId!, 30)).toMatchObject({ charged: 22, balance: 0, status: 'final' })
      expect(await engine.handle(request)).toMatchObject({ status: 402 })
      expect(engine.pendingPayments()).toHaveLength(0)
    } finally { storage.close() }
  })

  it('preserves per-request settlement and never creates credits on reconciliation', async () => {
    const storage = factory()
    try {
      const engine = create(storage, 'per-request')
      const result = await engine.handle(request)
      if (result.action !== 'proxy') throw new Error('Expected settlement')
      expect(engine.resolvePayment(result.receiptId!, 0)).toBeUndefined()
      engine.complete(result, { headers: new Headers({ 'x-toll-cost': '0' }), status: 200, elapsedMs: 1 })
      expect(await engine.handle(lookup(result.headers['X-Receipt-Token']))).toMatchObject({ body: { status: 'final', charged: 3 } })
      expect(await engine.handle(request)).toMatchObject({ status: 402 })
      expect(storage.balance(hash)).toBe(0)
    } finally { storage.close() }
  })
})

