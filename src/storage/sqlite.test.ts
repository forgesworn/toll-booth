// src/storage/sqlite.test.ts
import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Worker } from 'node:worker_threads'
import Database from 'better-sqlite3'
import { sqliteStorage } from './sqlite.js'
import type { StorageBackend } from './interface.js'

describe('sqliteStorage', () => {
  let storage: StorageBackend

  afterEach(() => {
    storage?.close()
  })

  it('credits and reads balance', () => {
    storage = sqliteStorage()
    storage.credit('abc123', 500)
    expect(storage.balance('abc123')).toBe(500)

    // Accumulates
    storage.credit('abc123', 300)
    expect(storage.balance('abc123')).toBe(800)
  })

  it('returns zero for unknown hash', () => {
    storage = sqliteStorage()
    expect(storage.balance('nonexistent')).toBe(0)
  })

  it('debits when sufficient balance', () => {
    storage = sqliteStorage()
    storage.credit('abc123', 1000)

    const result = storage.debit('abc123', 400)
    expect(result).toEqual({ success: true, remaining: 600 })
    expect(storage.balance('abc123')).toBe(600)
  })

  it('rejects debit when insufficient balance', () => {
    storage = sqliteStorage()
    storage.credit('abc123', 100)

    const result = storage.debit('abc123', 200)
    expect(result).toEqual({ success: false, remaining: 100 })
    expect(storage.balance('abc123')).toBe(100)
  })

  it('stores and retrieves invoices', () => {
    storage = sqliteStorage()
    storage.storeInvoice('hash1', 'lnbc1...', 1000, 'mac1', 'token1')

    const invoice = storage.getInvoice('hash1')
    expect(invoice).toBeDefined()
    expect(invoice!.paymentHash).toBe('hash1')
    expect(invoice!.bolt11).toBe('lnbc1...')
    expect(invoice!.amountSats).toBe(1000)
    expect(invoice!.macaroon).toBe('mac1')
    expect(invoice!.createdAt).toBeTruthy()
  })

  it('returns undefined for unknown invoice', () => {
    storage = sqliteStorage()
    expect(storage.getInvoice('nonexistent')).toBeUndefined()
  })

  it('is idempotent on duplicate invoice store', () => {
    storage = sqliteStorage()
    storage.storeInvoice('hash1', 'lnbc1...', 1000, 'mac1', 'token1')
    storage.storeInvoice('hash1', 'lnbc2...', 2000, 'mac2', 'token2')

    const invoice = storage.getInvoice('hash1')
    expect(invoice!.bolt11).toBe('lnbc1...')
    expect(invoice!.amountSats).toBe(1000)
  })

  it('retrieves invoice only when status token matches', () => {
    storage = sqliteStorage()
    storage.storeInvoice('hash1', 'lnbc1...', 1000, 'mac1', 'token1')

    expect(storage.getInvoiceForStatus('hash1', 'wrong-token')).toBeUndefined()
    expect(storage.getInvoiceForStatus('hash1', 'token1')).toEqual(
      expect.objectContaining({
        paymentHash: 'hash1',
        bolt11: 'lnbc1...',
        amountSats: 1000,
        macaroon: 'mac1',
      }),
    )
  })

  it('settle returns true on first call, false on subsequent', () => {
    storage = sqliteStorage()
    expect(storage.settle('hash1')).toBe(true)
    expect(storage.settle('hash1')).toBe(false)
    expect(storage.settle('hash1')).toBe(false)
  })

  it('isSettled reflects settlement state', () => {
    storage = sqliteStorage()
    expect(storage.isSettled('hash1')).toBe(false)
    storage.settle('hash1')
    expect(storage.isSettled('hash1')).toBe(true)
  })

  it('settleWithCredit atomically settles and credits', () => {
    storage = sqliteStorage()
    expect(storage.settleWithCredit('hash1', 500)).toBe(true)
    expect(storage.isSettled('hash1')).toBe(true)
    expect(storage.balance('hash1')).toBe(500)
  })

  it('stores settlement secret when provided', () => {
    storage = sqliteStorage()
    expect(storage.settleWithCredit('hash1', 500, 'secret-abc')).toBe(true)
    expect(storage.getSettlementSecret('hash1')).toBe('secret-abc')
  })

  it('settleWithCredit rejects if already settled (no double credit)', () => {
    storage = sqliteStorage()
    expect(storage.settleWithCredit('hash1', 500)).toBe(true)
    expect(storage.settleWithCredit('hash1', 500)).toBe(false)
    expect(storage.balance('hash1')).toBe(500) // not 1000
  })

  it('claimForRedeem returns true on first call, false on duplicate', () => {
    storage = sqliteStorage()
    storage.storeInvoice('hash1', 'lnbc1', 100, 'mac', 'token')
    expect(storage.claimForRedeem('hash1', 'cashuA...')).toBe(true)
    expect(storage.claimForRedeem('hash1', 'cashuA...')).toBe(false)
  })

  it.each<[string, (path: string) => unknown]>([
    ['claimForRedeem', () => storage.claimForRedeem('hash1', 'token1')],
    ['opening the database', path => { sqliteStorage({ path }).close(); return true }],
  ])('%s waits while another connection writes', async (_name, action) => {
    const dir = mkdtempSync(join(tmpdir(), 'booth-claim-'))
    const path = join(dir, 'ledger.db')
    storage = sqliteStorage({ path })
    storage.storeInvoice('hash1', 'lnfixture', 1000, 'mac', 'status')
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads')
      const db = require('better-sqlite3')(workerData)
      db.exec("BEGIN IMMEDIATE; INSERT INTO credits (payment_hash) VALUES ('other')")
      parentPort.postMessage('writing')
      setTimeout(() => { db.exec('COMMIT'); db.close() }, 200)
    `, { eval: true, workerData: path })
    try {
      const exited = new Promise(resolve => worker.once('exit', resolve))
      await new Promise((resolve, reject) => worker.once('message', resolve).once('error', reject))
      expect(action(path)).toBe(true)
      await exited
    } finally {
      await worker.terminate()
      storage.close()
      storage = sqliteStorage()
      rmSync(dir, { recursive: true })
    }
  })

  it('claimForRedeem rejects if the invoice is gone', () => {
    storage = sqliteStorage()
    expect(storage.claimForRedeem('hash1', 'cashuA...')).toBe(false)
    expect(storage.pendingClaims()).toEqual([])
  })

  it('claimForRedeem rejects if already settled', () => {
    storage = sqliteStorage()
    storage.storeInvoice('hash1', 'lnbc1', 100, 'mac', 'token')
    storage.settle('hash1')
    expect(storage.claimForRedeem('hash1', 'cashuA...')).toBe(false)
  })

  it('tryAcquireRecoveryLease does not acquire while lease is active', () => {
    storage = sqliteStorage()
    storage.storeInvoice('hash1', 'lnbc1', 100, 'mac', 'token')
    expect(storage.claimForRedeem('hash1', 'tokenA', 30_000)).toBe(true)
    expect(storage.tryAcquireRecoveryLease('hash1', 30_000)).toBeUndefined()
  })

  it('tryAcquireRecoveryLease acquires when lease is expired', () => {
    storage = sqliteStorage()
    storage.storeInvoice('hash1', 'lnbc1', 100, 'mac', 'token')
    expect(storage.claimForRedeem('hash1', 'tokenA', -1)).toBe(true)

    const claim = storage.tryAcquireRecoveryLease('hash1', 30_000)
    expect(claim).toBeDefined()
    expect(claim!.paymentHash).toBe('hash1')
    expect(claim!.token).toBe('tokenA')
  })

  it('extendRecoveryLease extends while lease is active', () => {
    storage = sqliteStorage()
    storage.storeInvoice('hash1', 'lnbc1', 100, 'mac', 'token')
    expect(storage.claimForRedeem('hash1', 'tokenA', 30_000)).toBe(true)
    expect(storage.extendRecoveryLease('hash1', 30_000)).toBe(true)
  })

  it('extendRecoveryLease returns false when lease is expired', () => {
    storage = sqliteStorage()
    storage.storeInvoice('hash1', 'lnbc1', 100, 'mac', 'token')
    expect(storage.claimForRedeem('hash1', 'tokenA', -1)).toBe(true)
    expect(storage.extendRecoveryLease('hash1', 30_000)).toBe(false)
  })

  it('pendingClaims returns unsettled claims', () => {
    storage = sqliteStorage()
    storage.storeInvoice('hash1', 'lnbc1', 100, 'mac', 'token')
    storage.claimForRedeem('hash1', 'tokenA')
    storage.storeInvoice('hash2', 'lnbc1', 100, 'mac', 'token')
    storage.claimForRedeem('hash2', 'tokenB')

    // Settle hash1
    storage.settleWithCredit('hash1', 100)

    const pending = storage.pendingClaims()
    expect(pending).toHaveLength(1)
    expect(pending[0].paymentHash).toBe('hash2')
    expect(pending[0].token).toBe('tokenB')
    expect(['hash1', 'hash2', 'hash3'].map(hash => storage.hasPendingClaim!(hash))).toEqual([false, true, false])
    // A claim that outlives its settlement is not pending
    storage.settle('hash2')
    expect(storage.hasPendingClaim!('hash2')).toBe(false)
  })

  it('settleWithCredit clears the claim row', () => {
    storage = sqliteStorage()
    storage.storeInvoice('hash1', 'lnbc1', 100, 'mac', 'token')
    storage.claimForRedeem('hash1', 'tokenA')
    expect(storage.pendingClaims()).toHaveLength(1)

    storage.settleWithCredit('hash1', 500)
    expect(storage.pendingClaims()).toHaveLength(0)
  })

  describe('adjustCredits', () => {
    it('refunds credits (positive delta)', () => {
      storage = sqliteStorage()
      storage.credit('hash1', 100)
      const newBalance = storage.adjustCredits('hash1', 50)
      expect(newBalance).toBe(150)
      expect(storage.balance('hash1')).toBe(150)
    })

    it('deducts additional credits (negative delta)', () => {
      storage = sqliteStorage()
      storage.credit('hash1', 100)
      const newBalance = storage.adjustCredits('hash1', -30)
      expect(newBalance).toBe(70)
      expect(storage.balance('hash1')).toBe(70)
    })

    it('clamps balance to zero on over-deduction', () => {
      storage = sqliteStorage()
      storage.credit('hash1', 50)
      const newBalance = storage.adjustCredits('hash1', -100)
      expect(newBalance).toBe(0)
      expect(storage.balance('hash1')).toBe(0)
    })

    it('works on non-existent payment hash (creates entry)', () => {
      storage = sqliteStorage()
      const newBalance = storage.adjustCredits('hash1', 100)
      expect(newBalance).toBe(100)
      expect(storage.balance('hash1')).toBe(100)
    })

    it('zero delta is a no-op', () => {
      storage = sqliteStorage()
      storage.credit('hash1', 100)
      const newBalance = storage.adjustCredits('hash1', 0)
      expect(newBalance).toBe(100)
    })
  })

  describe('pendingInvoiceCount', () => {
    it('returns 0 when no invoices exist', () => {
      storage = sqliteStorage()
      expect(storage.pendingInvoiceCount('1.2.3.4')).toBe(0)
    })

    it('counts pending invoices for an IP', () => {
      storage = sqliteStorage()
      storage.storeInvoice('hash1', 'lnbc1', 100, 'mac1', 'tok1', '1.2.3.4')
      storage.storeInvoice('hash2', 'lnbc2', 100, 'mac2', 'tok2', '1.2.3.4')
      expect(storage.pendingInvoiceCount('1.2.3.4')).toBe(2)
    })

    it('does not count invoices from other IPs', () => {
      storage = sqliteStorage()
      storage.storeInvoice('hash1', 'lnbc1', 100, 'mac1', 'tok1', '1.2.3.4')
      storage.storeInvoice('hash2', 'lnbc2', 100, 'mac2', 'tok2', '5.6.7.8')
      expect(storage.pendingInvoiceCount('1.2.3.4')).toBe(1)
    })

    it('does not count settled invoices', () => {
      storage = sqliteStorage()
      storage.storeInvoice('hash1', 'lnbc1', 100, 'mac1', 'tok1', '1.2.3.4')
      storage.settleWithCredit('hash1', 100)
      expect(storage.pendingInvoiceCount('1.2.3.4')).toBe(0)
    })

    it('returns 0 for invoices stored without clientIp', () => {
      storage = sqliteStorage()
      storage.storeInvoice('hash1', 'lnbc1', 100, 'mac1', 'tok1')
      expect(storage.pendingInvoiceCount('1.2.3.4')).toBe(0)
    })
  })

  describe('dual-currency', () => {
    it('tracks sats and usd balances independently', () => {
      const store = sqliteStorage({ path: ':memory:' })
      store.settleWithCredit('hash-a', 1000)
      store.settleWithCredit('hash-b', 500, undefined, 'usd')
      expect(store.balance('hash-a')).toBe(1000)
      expect(store.balance('hash-b', 'usd')).toBe(500)
      store.close()
    })

    it('debits from correct currency column', () => {
      const store = sqliteStorage({ path: ':memory:' })
      store.settleWithCredit('hash-a', 1000, undefined, 'usd')
      store.debit('hash-a', 100, 'usd')
      expect(store.balance('hash-a', 'usd')).toBe(900)
      expect(store.balance('hash-a')).toBe(0)  // sats untouched
      store.close()
    })

    it('adjustCredits works with usd', () => {
      const store = sqliteStorage({ path: ':memory:' })
      store.settleWithCredit('hash-a', 1000, undefined, 'usd')
      store.adjustCredits('hash-a', -200, 'usd')
      expect(store.balance('hash-a', 'usd')).toBe(800)
      store.close()
    })

    it('same hash can hold both currencies independently', () => {
      const store = sqliteStorage({ path: ':memory:' })
      store.credit('hash-a', 1000)           // sat
      store.credit('hash-a', 200, 'usd')
      expect(store.balance('hash-a')).toBe(1000)        // sat unchanged
      expect(store.balance('hash-a', 'usd')).toBe(200)  // usd separate
      store.close()
    })

    it('debit fails for uncredited currency even when other currency has funds', () => {
      const store = sqliteStorage({ path: ':memory:' })
      store.credit('hash-a', 1000)  // sat
      const result = store.debit('hash-a', 500, 'usd')
      expect(result.success).toBe(false)
      expect(result.remaining).toBe(0)
      expect(store.balance('hash-a')).toBe(1000)  // sat untouched
      store.close()
    })

    it('balance returns 0 for uncredited currency', () => {
      const store = sqliteStorage({ path: ':memory:' })
      store.credit('hash-a', 1000)  // sat
      expect(store.balance('hash-a', 'usd')).toBe(0)
      store.close()
    })
  })

  it('prunes an old claim only once its lease has run out', () => {
    storage = sqliteStorage()
    storage.storeInvoice('active', 'lnbc1', 100, 'mac', 'token')
    storage.claimForRedeem('active', 'token', 30_000)
    storage.storeInvoice('stale', 'lnbc1', 100, 'mac', 'token')
    storage.claimForRedeem('stale', 'token', -1000)
    storage.pruneStaleRecords(0)
    expect(storage.pendingClaims().map(claim => claim.paymentHash)).toEqual(['active'])
  })

  it('keeps an old claim and its invoice for the maximum age after its last lease', () => {
    const dir = mkdtempSync(join(tmpdir(), 'toll-booth-claims-'))
    const day = 86_400_000
    try {
      const path = join(dir, 'booth.db')
      storage = sqliteStorage({ path })
      // The recovery of one has stalled just past its lease. Nothing has tried the other for two days.
      for (const [hash, lease] of [['recovering', -1000], ['abandoned', -2 * day]] as const) {
        storage.storeInvoice(hash, 'lnbc1', 100, 'mac', 'token')
        storage.claimForRedeem(hash, 'cashuA...', lease)
      }
      const db = new Database(path)
      db.exec(`
        UPDATE claims SET claimed_at = datetime('now', '-2 days');
        UPDATE invoices SET created_at = datetime('now', '-2 days');
      `)
      db.close()
      storage.pruneStaleRecords(day)
      storage.pruneExpiredInvoices(day)
      expect(storage.pendingClaims().map(claim => claim.paymentHash)).toEqual(['recovering'])
      expect(storage.getInvoice('abandoned')).toBeUndefined()

      // The payer can still collect the token when the recovery succeeds
      expect(storage.settleWithCredit('recovering', 100, 'secret')).toBe(true)
      expect(storage.getInvoiceForStatus('recovering', 'token')).toBeDefined()
    } finally {
      storage?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([3_600_000, 1_900])('keeps a claim and its invoice for every millisecond of a %i ms maximum age', maxAge => {
    const dir = mkdtempSync(join(tmpdir(), 'toll-booth-claims-'))
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-01-01T12:37:29.999Z') })
    try {
      const path = join(dir, 'booth.db')
      storage = sqliteStorage({ path })
      storage.storeInvoice('recovering', 'lnbc1', 100, 'mac', 'token')
      storage.claimForRedeem('recovering', 'cashuA...', 30_000)
      const db = new Database(path)
      db.exec("UPDATE invoices SET created_at = '2020-01-01 00:00:00'")
      db.close()
      const keptAt = (time: string) => {
        vi.setSystemTime(Date.parse(time) + maxAge)
        storage.pruneStaleRecords(maxAge)
        storage.pruneExpiredInvoices(maxAge)
        return [storage.pendingClaims().length, storage.getInvoice('recovering') ? 1 : 0]
      }
      // The lease ends at 12:37:59.999
      for (const time of ['12:37:59.000', '12:37:59.205', '12:37:59.999']) {
        expect(keptAt(`2026-01-01T${time}Z`), time).toEqual([1, 1])
      }
      expect(keptAt('2026-01-01T12:38:00.000Z')).toEqual([0, 0])
    } finally {
      vi.useRealTimers()
      storage?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([Number.MAX_SAFE_INTEGER, Infinity])('keeps unresolved claims and invoices when the maximum age is %d', maxAge => {
    storage = sqliteStorage({ path: ':memory:' })
    for (const hash of ['unresolved', 'settled']) {
      storage.storeInvoice(hash, 'lnbc1', 100, 'mac', 'token')
      storage.claimForRedeem(hash, 'cashuA...', -1000)
    }
    storage.settleWithCredit('settled', 100)
    storage.pruneStaleRecords(maxAge)
    storage.pruneExpiredInvoices(maxAge)
    expect(storage.pendingClaims().map(claim => claim.paymentHash)).toEqual(['unresolved'])
    expect(storage.getInvoice('unresolved')).toBeDefined()
  })

  it('prunes an old claim made before claims had a lease', () => {
    const dir = mkdtempSync(join(tmpdir(), 'toll-booth-claims-'))
    try {
      const path = join(dir, 'old.db')
      const old = new Database(path)
      old.exec(`
        CREATE TABLE claims (payment_hash TEXT PRIMARY KEY, token TEXT NOT NULL, claimed_at TEXT NOT NULL DEFAULT (datetime('now')));
        INSERT INTO claims VALUES ('old', 'token', '2020-01-01 00:00:00');
      `)
      old.close()
      storage = sqliteStorage({ path })
      expect(storage.pendingClaims()).toHaveLength(1)
      storage.pruneStaleRecords(0)
      expect(storage.pendingClaims()).toEqual([])
    } finally {
      storage?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('prunes invoices older than maxAgeMs', () => {
    storage = sqliteStorage()
    storage.storeInvoice('h1', 'bolt11', 100, 'mac', 'tok1')
    storage.storeInvoice('h2', 'bolt11', 200, 'mac', 'tok2')
    // Both just created — pruning with 1 hour window should delete nothing
    expect(storage.pruneExpiredInvoices(3_600_000)).toBe(0)
    expect(storage.getInvoice('h1')).toBeDefined()
    // Pruning with 0ms window should delete both
    expect(storage.pruneExpiredInvoices(0)).toBe(2)
    expect(storage.getInvoice('h1')).toBeUndefined()
    expect(storage.getInvoice('h2')).toBeUndefined()
  })
})

describe('sqliteStorage second credit', () => {
  it('opens a database from an earlier version and credits its unfinished claims as one payment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'booth-migrate-'))
    const path = join(dir, 'ledger.db')
    try {
      const first = sqliteStorage({ path })
      first.storeInvoice('old', 'lnfixture', 100, 'macaroon', 'status')
      first.close()
      const old = new Database(path)
      old.exec(`DROP TABLE claims; CREATE TABLE claims (
        payment_hash TEXT PRIMARY KEY, token TEXT NOT NULL,
        claimed_at TEXT NOT NULL DEFAULT (datetime('now')), lease_expires_at TEXT
      )`)
      old.prepare('INSERT INTO claims (payment_hash, token) VALUES (?, ?)').run('old', 'cashuA')
      old.close()
      for (let i = 0; i < 2; i++) {
        const storage = sqliteStorage({ path })
        const claim = { paymentHash: 'old', token: 'cashuA', claimedAt: expect.any(String) }
        expect(storage.pendingClaims()).toEqual([claim])
        expect(storage.tryAcquireRecoveryLease('old', -5000, true)).toEqual(claim)
        storage.close()
      }
    } finally { rmSync(dir, { recursive: true }) }
  })

  it.each([
    'claims ADD COLUMN credit_both', 'invoices ADD COLUMN claims_kept', 'settlements ADD COLUMN second_credit',
  ])('leaves the database of an earlier version as it was if the upgrade fails at %s', step => {
    const dir = mkdtempSync(join(tmpdir(), 'booth-migrate-'))
    const path = join(dir, 'ledger.db')
    try {
      const first = sqliteStorage({ path })
      first.storeInvoice('old', 'lnfixture', 100, 'macaroon', 'status')
      first.claimForRedeem('old', 'cashuA', -5000)
      first.close()
      const old = new Database(path)
      old.exec(`DROP TRIGGER claim_deleted; ALTER TABLE invoices DROP COLUMN claims_kept;
        ALTER TABLE claims DROP COLUMN credit_both; ALTER TABLE settlements DROP COLUMN second_credit`)
      const schema = () => old.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all()
      const before = schema()

      const exec = Database.prototype.exec
      const spy = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql: string) {
        if (sql.includes(step)) throw new Error('database is locked')
        return exec.call(this, sql)
      })
      try {
        expect(() => sqliteStorage({ path })).toThrow('database is locked')
      } finally { spy.mockRestore() }
      expect(schema()).toEqual(before)
      // The earlier version deletes the claim when it settles, and must still be able to
      expect(old.prepare('DELETE FROM claims').run().changes).toBe(1)
      old.close()

      const storage = sqliteStorage({ path })
      storage.storeInvoice('new', 'lnfixture', 100, 'macaroon', 'status')
      expect(storage.claimForRedeem('new', 'cashuA', 30_000, true)).toBe(true)
      expect(storage.settleWithCredit('new', 100, 'secret', 'sat', 'lightning')).toBe(true)
      expect(storage.settleSecondCredit!('new', 'lightning', 100)).toBe(true)
      storage.close()
    } finally { rmSync(dir, { recursive: true }) }
  })

  it.each([
    ['is retried here', { retry: true }],
    ['is finished by the attempt that lost it', {}],
    ['is renewed and finished by the attempt that lost it', { renew: true }],
  ])('allows no second credit for a claim that an earlier version took over and that then %s', (_name, { retry, renew }: { retry?: boolean, renew?: boolean }) => {
    const dir = mkdtempSync(join(tmpdir(), 'booth-migrate-'))
    const path = join(dir, 'ledger.db')
    try {
      const storage = sqliteStorage({ path })
      const old = new Database(path)
      // As 7.1.1 and 7.2.0 take over a claim, and then renew their lease
      const lease = old.prepare('UPDATE claims SET lease_expires_at = ? WHERE payment_hash = ?')
      const flags = () => storage.pendingClaims().map(claim => claim.creditBothPayments)
      storage.storeInvoice('hash', 'lnfixture', 100, 'macaroon', 'status')
      storage.claimForRedeem('hash', 'cashuA', -5000, true)
      expect(flags()).toEqual([true])
      for (const ms of [30_000, retry ? -1000 : 45_000]) {
        lease.run(new Date(Date.now() + ms).toISOString(), 'hash')
        expect(flags()).toEqual([undefined])
      }
      old.close()
      if (retry) expect(storage.tryAcquireRecoveryLease('hash', 30_000, true)).toEqual({ paymentHash: 'hash', token: 'cashuA', claimedAt: expect.any(String) })
      if (renew) expect(storage.extendRecoveryLease('hash', 60_000)).toBe(true)
      expect(flags()).toEqual([undefined])
      expect(storage.settleWithCredit('hash', 100, 'secret', 'sat', 'lightning')).toBe(true)
      expect(storage.settleSecondCredit!('hash', 'lightning', 100)).toBe(false)
      expect(storage.balance('hash')).toBe(100)
      storage.close()
    } finally { rmSync(dir, { recursive: true }) }
  })

  it('allows no second credit for an invoice from an earlier version, whose claims may have been deleted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'booth-migrate-'))
    const path = join(dir, 'ledger.db')
    try {
      const old = new Database(path)
      // As 7.1.1 leaves it after its cleanup: the invoice without its unfinished claim
      old.exec(`CREATE TABLE invoices (
        payment_hash TEXT PRIMARY KEY, bolt11 TEXT NOT NULL, amount_sats INTEGER NOT NULL, macaroon TEXT NOT NULL,
        status_token TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), client_ip TEXT
      )`)
      const insert = old.prepare("INSERT INTO invoices (payment_hash, bolt11, amount_sats, macaroon, status_token) VALUES (?, 'lnfixture', 100, 'macaroon', 'status')")
      for (const hash of ['old 0', 'old 1']) insert.run(hash)
      old.close()
      for (let i = 0; i < 2; i++) {
        const storage = sqliteStorage({ path })
        storage.storeInvoice(`old ${i}`, 'lnfixture', 100, 'macaroon', 'status')
        storage.storeInvoice(`new ${i}`, 'lnfixture', 100, 'macaroon', 'status')
        for (const age of ['old', 'new']) {
          const hash = `${age} ${i}`
          expect(storage.claimForRedeem(hash, 'cashuA', 30_000, true)).toBe(true)
          expect(storage.pendingClaims()).toEqual([
            { paymentHash: hash, token: 'cashuA', claimedAt: expect.any(String), ...(age === 'new' && { creditBothPayments: true }) },
          ])
          expect(storage.settleWithCredit(hash, 100, 'secret', 'sat', 'lightning')).toBe(true)
          expect(storage.settleSecondCredit!(hash, 'lightning', 100)).toBe(age === 'new')
          expect(storage.balance(hash)).toBe(age === 'new' ? 200 : 100)
        }
        storage.close()
      }
    } finally { rmSync(dir, { recursive: true }) }
  })

  it('allows no second credit after an earlier version, run on the same database, deleted a claim', () => {
    const dir = mkdtempSync(join(tmpdir(), 'booth-migrate-'))
    const path = join(dir, 'ledger.db')
    try {
      const storage = sqliteStorage({ path })
      const old = new Database(path)
      for (const hash of ['kept', 'deleted']) {
        storage.storeInvoice(hash, 'lnfixture', 100, 'macaroon', 'status')
        expect(storage.claimForRedeem(hash, 'cashuA', 30_000)).toBe(true)
      }
      // The cleanup of 7.1.1 knows nothing about the invoice's marker
      old.prepare("DELETE FROM claims WHERE payment_hash = 'deleted'").run()
      old.close()
      expect(storage.claimForRedeem('deleted', 'cashuA', 30_000, true)).toBe(true)
      expect(storage.pendingClaims().map(c => [c.paymentHash, c.creditBothPayments])).toEqual([['kept', undefined], ['deleted', undefined]])
      expect(storage.settleWithCredit('deleted', 100, 'secret', 'sat', 'lightning')).toBe(true)
      expect(storage.settleSecondCredit!('deleted', 'lightning', 100)).toBe(false)
      storage.close()
    } finally { rmSync(dir, { recursive: true }) }
  })

  it('opens a database from an earlier version and allows no second credit for its payments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'booth-migrate-'))
    const path = join(dir, 'ledger.db')
    try {
      const old = new Database(path)
      old.exec(`CREATE TABLE settlements (
        payment_hash TEXT PRIMARY KEY, settlement_secret TEXT, settled_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`)
      old.prepare('INSERT INTO settlements (payment_hash, settlement_secret) VALUES (?, ?)').run('old', 'secret')
      old.close()
      for (let i = 0; i < 2; i++) {
        const storage = sqliteStorage({ path })
        expect(storage.isSettled('old')).toBe(true)
        for (const payment of ['cashu', 'lightning'] as const) expect(storage.settleSecondCredit!('old', payment, 5)).toBe(false)
        expect(storage.balance('old')).toBe(0)
        storage.close()
      }
    } finally { rmSync(dir, { recursive: true }) }
  })

  it('credits once when another process uses the credit first', () => {
    const dir = mkdtempSync(join(tmpdir(), 'booth-race-'))
    const path = join(dir, 'ledger.db')
    const other = sqliteStorage({ path })
    const prepare = Database.prototype.prepare
    let overtaken = 0
    // Let the other connection settle between this one's check and its update
    const spy = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
      const statement = prepare.call(this, sql)
      if (!/^SELECT 1 FROM settlements .*second_credit/.test(sql)) return statement
      return {
        get: (hash: string, payment: string) => {
          const row = statement.get(hash, payment)
          if (other.settleSecondCredit!(hash, 'lightning', 5)) overtaken++
          return row
        },
      } as unknown as Database.Statement
    })
    const storage = sqliteStorage({ path })
    spy.mockRestore()
    try {
      storage.storeInvoice('hash', 'lnfixture', 10, 'macaroon', 'status')
      storage.claimForRedeem('hash', 'cashuA', 30_000, true)
      storage.settleWithCredit('hash', 10, undefined, 'sat', 'lightning')
      expect(storage.settleSecondCredit!('hash', 'lightning', 5)).toBe(false)
      expect(overtaken).toBe(1)
      expect(storage.balance('hash')).toBe(15)
    } finally {
      storage.close()
      other.close()
      rmSync(dir, { recursive: true })
    }
  })

  it('keeps the credit available if adding it fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'booth-atomic-'))
    const path = join(dir, 'ledger.db')
    const storage = sqliteStorage({ path })
    const other = new Database(path)
    try {
      storage.storeInvoice('hash', 'lnfixture', 10, 'macaroon', 'status')
      storage.claimForRedeem('hash', 'cashuA', 30_000, true)
      storage.settleWithCredit('hash', 10, undefined, 'sat', 'lightning')
      other.exec("CREATE TRIGGER refuse BEFORE UPDATE ON credits BEGIN SELECT RAISE(ABORT, 'refused'); END")
      expect(() => storage.settleSecondCredit!('hash', 'lightning', 5)).toThrow('refused')
      other.exec('DROP TRIGGER refuse')
      expect(storage.settleSecondCredit!('hash', 'lightning', 5)).toBe(true)
      expect(storage.balance('hash')).toBe(15)
    } finally {
      other.close()
      storage.close()
      rmSync(dir, { recursive: true })
    }
  })
})

describe('sqliteStorage session settlement', () => {
  let storage: ReturnType<typeof sqliteStorage>

  afterEach(() => {
    storage?.close()
  })

  const session = {
    sessionId: 's1',
    paymentHash: 'ph1',
    balanceSats: 500,
    depositSats: 500,
    bearerToken: 'tok',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }

  it('createSessionWithSettlement marks the deposit hash settled', () => {
    storage = sqliteStorage()
    expect(storage.createSessionWithSettlement(session)).toBe(true)
    expect(storage.isSettled('ph1')).toBe(true)
    expect(storage.getSession('s1')?.balanceSats).toBe(500)
  })

  it('createSessionWithSettlement rejects duplicate session or settled hash', () => {
    storage = sqliteStorage()
    expect(storage.createSessionWithSettlement(session)).toBe(true)
    // Same session again
    expect(storage.createSessionWithSettlement(session)).toBe(false)
    // Different session id but already-settled deposit hash
    expect(storage.createSessionWithSettlement({ ...session, sessionId: 's2' })).toBe(false)
    expect(storage.getSession('s2')).toBeNull()
  })

  it('topUpSessionWithSettlement credits once and rejects replay', () => {
    storage = sqliteStorage()
    storage.createSessionWithSettlement(session)
    expect(storage.topUpSessionWithSettlement('s1', 200, 'ph2')).toEqual({ newBalance: 700 })
    // Replay of the same top-up hash is rejected without crediting
    expect(storage.topUpSessionWithSettlement('s1', 200, 'ph2')).toBeNull()
    expect(storage.getSession('s1')?.balanceSats).toBe(700)
  })

  it('topUpSessionWithSettlement rolls back the settlement marker when the session is closed', () => {
    storage = sqliteStorage()
    storage.createSessionWithSettlement(session)
    storage.closeSession('s1')
    expect(() => storage.topUpSessionWithSettlement('s1', 200, 'ph3')).toThrow()
    // The marker must not be left behind by the failed transaction
    expect(storage.isSettled('ph3')).toBe(false)
  })

  it('closeSession reports whether this call closed the session, and a refund preimage can be recorded after', () => {
    storage = sqliteStorage()
    storage.createSessionWithSettlement(session)
    expect(storage.closeSession('s1')).toBe(true)
    expect(storage.closeSession('s1')).toBe(false)
    expect(storage.closeSession('missing')).toBe(false)
    storage.recordSessionRefund!('s1', 'd'.repeat(64))
    expect(storage.getSession('s1')?.refundPreimage).toBe('d'.repeat(64))
  })
})

it('keeps issued Lightning challenges across restarts and ignores expired ones', () => {
  const dir = mkdtempSync(join(tmpdir(), 'booth-challenges-'))
  const path = join(dir, 'payments.sqlite')
  try {
    const hash = 'f'.repeat(64)
    const first = sqliteStorage({ path })
    try {
      first.paymentChallenges!.put('current', hash, Date.now() + 60000)
      first.paymentChallenges!.put('expired', hash, Date.now() - 1)
    } finally { first.close() }
    const second = sqliteStorage({ path })
    try {
      expect(second.paymentChallenges!.get('current')).toBe(hash)
      expect(second.paymentChallenges!.get('expired')).toBeUndefined()
      second.pruneExpiredInvoices(1000)
      expect(second.paymentChallenges!.get('current')).toBe(hash)
    } finally { second.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
