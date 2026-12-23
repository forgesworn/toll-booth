// src/storage/sqlite.ts
import { timingSafeEqual } from 'node:crypto'
import { openSqlite } from './sqlite-runtime.js'
import type { ReceiptRecord } from '../core/receipts.js'
import type { Currency } from '../core/payment-rail.js'
import type { StorageBackend, DebitResult, StoredInvoice, PendingClaim, SecondPayment, Session } from './interface.js'

const DEFAULT_LEASE_MS = 30_000

interface ClaimRow { payment_hash: string; token: string; claimed_at: string; credit_both: number | null }

function toPendingClaim(row: ClaimRow): PendingClaim {
  return {
    paymentHash: row.payment_hash, token: row.token, claimedAt: row.claimed_at,
    ...(row.credit_both === 1 && { creditBothPayments: true }),
  }
}

export interface SqliteStorageConfig {
  path?: string
}

export function sqliteStorage(config?: SqliteStorageConfig): StorageBackend {
  const db = openSqlite(config?.path ?? ':memory:')
  db.pragma('journal_mode = WAL')

  db.exec(`
    CREATE TABLE IF NOT EXISTS credits (
      payment_hash TEXT PRIMARY KEY,
      balance INTEGER NOT NULL DEFAULT 0,
      balance_sats INTEGER NOT NULL DEFAULT 0,
      balance_usd INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS invoices (
      payment_hash TEXT PRIMARY KEY,
      bolt11 TEXT NOT NULL,
      amount_sats INTEGER NOT NULL,
      macaroon TEXT NOT NULL,
      status_token TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      claims_kept INTEGER
    )
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS settlements (
      payment_hash TEXT PRIMARY KEY,
      settlement_secret TEXT,
      settled_at TEXT NOT NULL DEFAULT (datetime('now')),
      second_credit TEXT
    )
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS claims (
      payment_hash TEXT PRIMARY KEY,
      token TEXT NOT NULL,
      claimed_at TEXT NOT NULL DEFAULT (datetime('now')),
      lease_expires_at TEXT,
      credit_both INTEGER
    )
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_totals (
      rail TEXT NOT NULL, currency TEXT NOT NULL,
      payments INTEGER NOT NULL, credited INTEGER NOT NULL,
      requests INTEGER NOT NULL, consumed INTEGER NOT NULL, refunded INTEGER NOT NULL,
      PRIMARY KEY (rail, currency)
    )
  `)
  db.exec('CREATE TABLE IF NOT EXISTS invoice_routes (payment_hash TEXT PRIMARY KEY, owner TEXT NOT NULL)')
  const setOwner = db.prepare('INSERT INTO invoice_routes (payment_hash, owner) VALUES (?, ?)')
  const getOwner = db.prepare('SELECT owner FROM invoice_routes WHERE payment_hash = ?')
  const addUsage = db.prepare(`
    INSERT INTO usage_totals (rail, currency, payments, credited, requests, consumed, refunded)
    VALUES (@rail, @currency, @payments, @credited, @requests, @consumed, @refunded)
    ON CONFLICT(rail, currency) DO UPDATE SET
      payments = payments + excluded.payments, credited = credited + excluded.credited,
      requests = requests + excluded.requests, consumed = consumed + excluded.consumed,
      refunded = refunded + excluded.refunded
  `)
  const readUsage = db.prepare('SELECT rail, currency, payments, credited, requests, consumed, refunded FROM usage_totals ORDER BY rail, currency')

  // Migration: add lease_expires_at column if upgrading from older schema
  try {
    db.exec('ALTER TABLE claims ADD COLUMN lease_expires_at TEXT')
  } catch {
    // Column already exists — ignore
  }

  // Migration: add credit_both column. Older claims keep NULL, so they are credited as one payment.
  try {
    db.exec('ALTER TABLE claims ADD COLUMN credit_both INTEGER')
  } catch {
    // Column already exists; ignore
  }

  // Migration: add status_token column and backfill older rows.
  try {
    db.exec('ALTER TABLE invoices ADD COLUMN status_token TEXT')
  } catch {
    // Column already exists — ignore
  }
  db.exec(`
    UPDATE invoices
    SET status_token = lower(hex(randomblob(32)))
    WHERE status_token IS NULL OR status_token = ''
  `)

  // Migration: add claims_kept column. It is 1 while no claim on the invoice has been deleted.
  // Earlier versions deleted claims without a trace, so invoices stored by them keep NULL.
  try {
    db.exec('ALTER TABLE invoices ADD COLUMN claims_kept INTEGER')
  } catch {
    // Column already exists; ignore
  }
  // A trigger, so that it also works when an earlier version opens this database and cleans up
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS claim_deleted AFTER DELETE ON claims
    BEGIN UPDATE invoices SET claims_kept = NULL WHERE payment_hash = OLD.payment_hash; END
  `)

  // Migration: add settlement_secret column to older schemas.
  try {
    db.exec('ALTER TABLE settlements ADD COLUMN settlement_secret TEXT')
  } catch {
    // Column already exists — ignore
  }

  // Migration: add second_credit column. Older settlements keep NULL, which allows no second credit.
  try {
    db.exec('ALTER TABLE settlements ADD COLUMN second_credit TEXT')
  } catch {
    // Column already exists; ignore
  }

  // Migration: add client_ip column to invoices table.
  try {
    db.exec('ALTER TABLE invoices ADD COLUMN client_ip TEXT')
  } catch {
    // Column already exists — ignore
  }

  // Migration: add dual-currency balance columns to credits table.
  try {
    db.exec('ALTER TABLE credits ADD COLUMN balance_sats INTEGER NOT NULL DEFAULT 0')
  } catch {
    // Column already exists — ignore
  }
  try {
    db.exec('ALTER TABLE credits ADD COLUMN balance_usd INTEGER NOT NULL DEFAULT 0')
  } catch {
    // Column already exists — ignore
  }
  // Copy legacy balance into balance_sats for existing rows.
  db.exec('UPDATE credits SET balance_sats = balance WHERE balance > 0 AND balance_sats = 0')

  // Migration: add sessions table.
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      payment_hash TEXT NOT NULL,
      balance_sats INTEGER NOT NULL DEFAULT 0,
      deposit_sats INTEGER NOT NULL DEFAULT 0,
      return_invoice TEXT,
      bearer_token TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      closed_at TEXT,
      refund_preimage TEXT
    )
  `)
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_bearer ON sessions(bearer_token)')

  // Per-currency prepared statements for credit operations
  const stmtCreditSat = db.prepare(`
    INSERT INTO credits (payment_hash, balance, balance_sats)
    VALUES (?, ?, ?)
    ON CONFLICT(payment_hash) DO UPDATE SET
      balance = balance + excluded.balance,
      balance_sats = balance_sats + excluded.balance_sats,
      updated_at = datetime('now')
  `)

  const stmtCreditUsd = db.prepare(`
    INSERT INTO credits (payment_hash, balance_usd)
    VALUES (?, ?)
    ON CONFLICT(payment_hash) DO UPDATE SET
      balance_usd = balance_usd + excluded.balance_usd,
      updated_at = datetime('now')
  `)

  const stmtDebitSat = db.prepare(`
    UPDATE credits SET balance = balance - ?, balance_sats = balance_sats - ?, updated_at = datetime('now')
    WHERE payment_hash = ? AND balance_sats >= ?
  `)

  const stmtDebitUsd = db.prepare(`
    UPDATE credits SET balance_usd = balance_usd - ?, updated_at = datetime('now')
    WHERE payment_hash = ? AND balance_usd >= ?
  `)

  const stmtBalanceSat = db.prepare(
    'SELECT balance_sats AS balance FROM credits WHERE payment_hash = ?'
  )

  const stmtBalanceUsd = db.prepare(
    'SELECT balance_usd AS balance FROM credits WHERE payment_hash = ?'
  )

  function debitFor(currency: Currency) { return currency === 'usd' ? stmtDebitUsd : stmtDebitSat }
  function balanceFor(currency: Currency) { return currency === 'usd' ? stmtBalanceUsd : stmtBalanceSat }

  const stmtStoreInvoice = db.prepare(`
    INSERT OR IGNORE INTO invoices (payment_hash, bolt11, amount_sats, macaroon, status_token, client_ip, claims_kept)
    VALUES (?, ?, ?, ?, ?, ?, 1)
  `)

  const stmtPendingInvoiceCount = db.prepare(`
    SELECT COUNT(*) as count FROM invoices i
    LEFT JOIN settlements s ON i.payment_hash = s.payment_hash
    WHERE i.client_ip = ? AND s.payment_hash IS NULL
  `)

  const stmtGetInvoice = db.prepare(
    'SELECT payment_hash, bolt11, amount_sats, macaroon, created_at FROM invoices WHERE payment_hash = ?'
  )

  const stmtGetInvoiceWithToken = db.prepare(
    `SELECT payment_hash, bolt11, amount_sats, macaroon, status_token, created_at
     FROM invoices
     WHERE payment_hash = ?`
  )

  const stmtSettle = db.prepare(
    'INSERT OR IGNORE INTO settlements (payment_hash, settlement_secret) VALUES (?, ?)'
  )

  const stmtIsSettled = db.prepare(
    'SELECT 1 FROM settlements WHERE payment_hash = ?'
  )

  const repairSecret = db.prepare(`
    UPDATE settlements SET settlement_secret = ?
    WHERE payment_hash = ? AND settlement_secret IS NULL
      AND payment_hash IN (SELECT payment_hash FROM invoices WHERE payment_hash = ?)
      AND payment_hash IN (SELECT payment_hash FROM credits WHERE payment_hash = ? AND balance_sats > 0)
  `)
  const stmtGetSettlementSecret = db.prepare(
    'SELECT settlement_secret FROM settlements WHERE payment_hash = ?'
  )

  // second_credit is written with the settlement: the payment that may still be credited, or NULL.
  // The stored claim decides, because the caller may have lost it to an attempt without the option.
  // It can then change only to 'credited', and never back.
  const stmtSettleWithSecond = db.prepare(`
    INSERT OR IGNORE INTO settlements (payment_hash, settlement_secret, second_credit)
    VALUES (@hash, @secret, (SELECT @second FROM claims WHERE payment_hash = @hash AND credit_both = 1))
  `)
  const stmtHasSecondCredit = db.prepare(
    'SELECT 1 FROM settlements WHERE payment_hash = ? AND second_credit = ?'
  )
  const stmtUseSecondCredit = db.prepare(
    "UPDATE settlements SET second_credit = 'credited' WHERE payment_hash = ? AND second_credit = ?"
  )

  // An earlier claim that was deleted may have been made without the option, so claims_kept counts too
  const stmtClaim = db.prepare(`
    INSERT OR IGNORE INTO claims (payment_hash, token, lease_expires_at, credit_both)
    VALUES (@hash, @token, @lease, (SELECT 1 FROM invoices WHERE @both AND payment_hash = @hash AND claims_kept = 1))
  `)

  const stmtPendingClaims = db.prepare(`
    SELECT c.payment_hash, c.token, c.claimed_at, c.credit_both
    FROM claims c
    LEFT JOIN settlements s ON c.payment_hash = s.payment_hash
    WHERE s.payment_hash IS NULL
  `)

  const stmtHasPendingClaim = db.prepare(`
    SELECT 1 FROM claims WHERE payment_hash = ?
    AND NOT EXISTS (SELECT 1 FROM settlements s WHERE s.payment_hash = claims.payment_hash)
  `)

  const stmtDeleteClaim = db.prepare(
    'DELETE FROM claims WHERE payment_hash = ?'
  )

  // One attempt without the option clears credit_both for good
  const stmtTryAcquireRecoveryLease = db.prepare(`
    UPDATE claims
    SET lease_expires_at = ?, credit_both = CASE WHEN ? THEN credit_both END
    WHERE payment_hash = ?
      AND (lease_expires_at IS NULL OR datetime(lease_expires_at) <= datetime('now'))
      AND payment_hash NOT IN (SELECT payment_hash FROM settlements)
  `)

  const stmtExtendRecoveryLease = db.prepare(`
    UPDATE claims
    SET lease_expires_at = ?
    WHERE payment_hash = ?
      AND datetime(lease_expires_at) > datetime('now')
      AND payment_hash NOT IN (SELECT payment_hash FROM settlements)
  `)

  const stmtGetClaim = db.prepare(
    'SELECT payment_hash, token, claimed_at, credit_both FROM claims WHERE payment_hash = ?'
  )

  const stmtPruneInvoices = db.prepare(`
    DELETE FROM invoices
    WHERE datetime(created_at) <= datetime('now', '-' || ? || ' seconds')
      AND payment_hash NOT IN (SELECT payment_hash FROM claims)
  `)

  const stmtPruneZeroCredits = db.prepare(`
    DELETE FROM credits
    WHERE balance_sats <= 0 AND balance_usd <= 0
      AND datetime(updated_at) <= datetime('now', '-' || ? || ' seconds')
  `)

  // Settlement markers must NEVER be pruned — doing so would allow spent
  // credentials to be replayed (isSettled returns false, settleWithCredit
  // re-credits the balance). This matches the memory storage invariant.

  // An unsettled claim is kept for the maximum age after its last lease, as in the memory storage.
  // A recovery that stalls past its lease can still succeed, and the payer needs the invoice then.
  const stmtPruneClaims = db.prepare(`
    DELETE FROM claims
    WHERE payment_hash IN (SELECT payment_hash FROM settlements)
      OR julianday(COALESCE(lease_expires_at, claimed_at)) < julianday(?)
  `)

  const txnClaimForRedeem = db.transaction((paymentHash: string, token: string, leaseExpiresAt: string, creditBothPayments: boolean) => {
    // Reject if already settled
    if (stmtIsSettled.get(paymentHash)) return false
    // Another process may have pruned the invoice, and then the payer could not get a token for it
    if (!stmtGetInvoice.get(paymentHash)) return false
    // Try to claim (INSERT OR IGNORE — fails silently if already claimed)
    const r = stmtClaim.run({ hash: paymentHash, token, lease: leaseExpiresAt, both: creditBothPayments ? 1 : 0 })
    return r.changes > 0
  })

  const txnSettleWithCredit = db.transaction((paymentHash: string, amount: number, settlementSecret?: string, currency: Currency = 'sat', secondPayment?: SecondPayment) => {
    if (amount < 0) throw new RangeError('settleWithCredit amount must not be negative')
    const r = stmtSettleWithSecond.run({ hash: paymentHash, secret: settlementSecret ?? null, second: secondPayment ?? null })
    if (r.changes > 0) {
      if (currency === 'usd') {
        stmtCreditUsd.run(paymentHash, amount)
      } else {
        stmtCreditSat.run(paymentHash, amount, amount)
      }
      stmtDeleteClaim.run(paymentHash)
      return true
    }
    return false
  })

  const txnSettleSecondCredit = db.transaction((paymentHash: string, payment: SecondPayment, amount: number) => {
    if (stmtUseSecondCredit.run(paymentHash, payment).changes === 0) return false
    stmtCreditSat.run(paymentHash, amount, amount)
    return true
  })

  const txnTryAcquireRecoveryLease = db.transaction((paymentHash: string, leaseExpiresAt: string, creditBothPayments: boolean): PendingClaim | undefined => {
    const r = stmtTryAcquireRecoveryLease.run(leaseExpiresAt, creditBothPayments ? 1 : 0, paymentHash)
    if (r.changes === 0) return undefined
    const row = stmtGetClaim.get(paymentHash) as ClaimRow | undefined
    return row && toPendingClaim(row)
  })

  const stmtAdjustCreditsSat = db.prepare(`
    UPDATE credits SET
      balance_sats = MAX(0, balance_sats + ?),
      balance = MAX(0, balance + ?),
      updated_at = datetime('now')
    WHERE payment_hash = ?
  `)

  const stmtAdjustCreditsUsd = db.prepare(`
    UPDATE credits SET balance_usd = MAX(0, balance_usd + ?), updated_at = datetime('now')
    WHERE payment_hash = ?
  `)

  const txnAdjustCredits = db.transaction((paymentHash: string, delta: number, currency: Currency = 'sat'): number => {
    const stmtBal = balanceFor(currency)
    const row = stmtBal.get(paymentHash) as { balance: number } | undefined
    if (!row) {
      const newBalance = Math.max(0, delta)
      if (currency === 'usd') {
        stmtCreditUsd.run(paymentHash, newBalance)
      } else {
        stmtCreditSat.run(paymentHash, newBalance, newBalance)
      }
      return newBalance
    }
    if (currency === 'usd') {
      stmtAdjustCreditsUsd.run(delta, paymentHash)
    } else {
      stmtAdjustCreditsSat.run(delta, delta, paymentHash)
    }
    const updated = stmtBal.get(paymentHash) as { balance: number }
    return updated.balance
  })

  // Session prepared statements
  const stmtCreateSession = db.prepare(`
    INSERT INTO sessions (session_id, payment_hash, balance_sats, deposit_sats, bearer_token, expires_at, return_invoice)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)

  const stmtGetSession = db.prepare(
    'SELECT session_id, payment_hash, balance_sats, deposit_sats, return_invoice, bearer_token, created_at, expires_at, closed_at, refund_preimage FROM sessions WHERE session_id = ?'
  )

  const stmtGetSessionByBearer = db.prepare(
    'SELECT session_id, payment_hash, balance_sats, deposit_sats, return_invoice, bearer_token, created_at, expires_at, closed_at, refund_preimage FROM sessions WHERE bearer_token = ?'
  )

  const stmtDeductSession = db.prepare(
    'UPDATE sessions SET balance_sats = balance_sats - ? WHERE session_id = ? AND balance_sats >= ? AND closed_at IS NULL'
  )

  const stmtTopUpSession = db.prepare(
    'UPDATE sessions SET balance_sats = balance_sats + ?, deposit_sats = deposit_sats + ? WHERE session_id = ? AND closed_at IS NULL'
  )

  const stmtCloseSession = db.prepare(
    "UPDATE sessions SET closed_at = datetime('now'), refund_preimage = ? WHERE session_id = ? AND closed_at IS NULL"
  )

  const stmtRecordSessionRefund = db.prepare(
    'UPDATE sessions SET refund_preimage = ? WHERE session_id = ? AND closed_at IS NOT NULL AND refund_preimage IS NULL'
  )

  const stmtGetExpiredSessions = db.prepare(
    "SELECT session_id, payment_hash, balance_sats, deposit_sats, return_invoice, bearer_token, created_at, expires_at, closed_at, refund_preimage FROM sessions WHERE closed_at IS NULL AND expires_at < datetime('now')"
  )

  const stmtPruneClosedSessions = db.prepare(
    "DELETE FROM sessions WHERE closed_at IS NOT NULL AND closed_at < datetime('now', '-' || ? || ' seconds')"
  )

  const stmtGetSessionBalance = db.prepare(
    'SELECT balance_sats FROM sessions WHERE session_id = ? AND closed_at IS NULL'
  )

  function rowToSession(row: Record<string, unknown>): Session {
    return {
      sessionId: row.session_id as string,
      paymentHash: row.payment_hash as string,
      balanceSats: row.balance_sats as number,
      depositSats: row.deposit_sats as number,
      returnInvoice: row.return_invoice as string | null,
      bearerToken: row.bearer_token as string,
      createdAt: row.created_at as string,
      expiresAt: row.expires_at as string,
      closedAt: row.closed_at as string | null,
      refundPreimage: row.refund_preimage as string | null,
    }
  }

  const txnDeductSession = db.transaction((sessionId: string, amount: number): { newBalance: number } => {
    const row = stmtGetSessionBalance.get(sessionId) as { balance_sats: number } | undefined
    if (!row) throw new Error(`Session not found or closed: ${sessionId}`)
    if (row.balance_sats < amount) throw new Error(`Insufficient session balance: ${row.balance_sats} < ${amount}`)
    stmtDeductSession.run(amount, sessionId, amount)
    return { newBalance: row.balance_sats - amount }
  })

  const txnTopUpSession = db.transaction((sessionId: string, amount: number): { newBalance: number } => {
    const row = stmtGetSessionBalance.get(sessionId) as { balance_sats: number } | undefined
    if (!row) throw new Error(`Session not found or closed: ${sessionId}`)
    stmtTopUpSession.run(amount, amount, sessionId)
    return { newBalance: row.balance_sats + amount }
  })

  type SessionInsert = { sessionId: string, paymentHash: string, balanceSats: number, depositSats: number, bearerToken: string, expiresAt: string, returnInvoice?: string }

  // Atomically create a session and consume its deposit payment hash.
  // Returns false if the session exists or the deposit hash was already
  // settled (replay) — nothing is written in either case.
  const txnCreateSessionWithSettlement = db.transaction((session: SessionInsert): boolean => {
    if (stmtGetSession.get(session.sessionId)) return false
    const r = stmtSettle.run(session.paymentHash, null)
    if (r.changes === 0) return false
    stmtCreateSession.run(session.sessionId, session.paymentHash, session.balanceSats, session.depositSats, session.bearerToken, session.expiresAt, session.returnInvoice ?? null)
    return true
  })

  // Atomically consume a top-up payment hash and credit the session.
  // Returns null if the hash was already settled (replay). Throws (rolling
  // back the settlement marker) if the session is missing or closed.
  const txnTopUpSessionWithSettlement = db.transaction((sessionId: string, amount: number, paymentHash: string): { newBalance: number } | null => {
    const r = stmtSettle.run(paymentHash, null)
    if (r.changes === 0) return null
    const row = stmtGetSessionBalance.get(sessionId) as { balance_sats: number } | undefined
    if (!row) throw new Error(`Session not found or closed: ${sessionId}`)
    stmtTopUpSession.run(amount, amount, sessionId)
    return { newBalance: row.balance_sats + amount }
  })

  const txnDebit = db.transaction((paymentHash: string, amount: number, currency: Currency = 'sat'): DebitResult => {
    const stmtBal = balanceFor(currency)
    const row = stmtBal.get(paymentHash) as { balance: number } | undefined
    const current = row?.balance ?? 0
    if (current < amount) {
      return { success: false, remaining: current }
    }
    const stmtDeb = debitFor(currency)
    const result = currency === 'sat'
      ? stmtDeb.run(amount, amount, paymentHash, amount)
      : stmtDeb.run(amount, paymentHash, amount)
    if (result.changes === 0) {
      return { success: false, remaining: current }
    }
    return { success: true, remaining: current - amount }
  })

  db.exec(`
    CREATE TABLE IF NOT EXISTS payment_receipts (
      id TEXT PRIMARY KEY, paymentHash TEXT NOT NULL, endpoint TEXT NOT NULL,
      mode TEXT NOT NULL, rail TEXT NOT NULL, currency TEXT NOT NULL,
      estimate INTEGER NOT NULL, charged INTEGER NOT NULL, createdAt INTEGER NOT NULL,
      status TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS receipts_by_status ON payment_receipts(status, createdAt);
  `)
  const putReceipt = db.prepare(`
    INSERT INTO payment_receipts (id, paymentHash, endpoint, mode, rail, currency, estimate, charged, createdAt, status)
    VALUES (@id, @paymentHash, @endpoint, @mode, @rail, @currency, @estimate, @charged, @createdAt, @status)
    ON CONFLICT(id) DO UPDATE SET charged = excluded.charged, status = excluded.status
  `)
  const getReceipt = db.prepare('SELECT * FROM payment_receipts WHERE id = ?')
  const pending = db.prepare("SELECT * FROM payment_receipts WHERE status = 'pending' ORDER BY createdAt")
  db.exec('CREATE TABLE IF NOT EXISTS payment_challenges (id TEXT PRIMARY KEY, payment_hash TEXT NOT NULL, expires_at INTEGER NOT NULL)')
  const putChallenge = db.prepare('INSERT OR IGNORE INTO payment_challenges (id, payment_hash, expires_at) VALUES (?, ?, ?)')
  const getChallenge = db.prepare('SELECT payment_hash FROM payment_challenges WHERE id = ? AND expires_at > ?')
  const pruneChallenges = db.prepare('DELETE FROM payment_challenges WHERE expires_at <= ?')
  const pruneReceipts = db.prepare("DELETE FROM payment_receipts WHERE status = 'final' AND createdAt < ?")

  return {
    receipts: {
      atomic: fn => db.transaction(fn).immediate(),
      put: record => { putReceipt.run(record) },
      get: id => getReceipt.get(id) as ReceiptRecord | undefined,
      pending: () => pending.all() as ReceiptRecord[],
    },
    paymentChallenges: {
      put(id, hash, expiresAt) { putChallenge.run(id, hash, expiresAt) },
      get(id) { return (getChallenge.get(id, Date.now()) as { payment_hash: string } | undefined)?.payment_hash },
    },
    invoiceRoutes: {
      get(hash) { return (getOwner.get(hash) as { owner: string } | undefined)?.owner },
      set(hash, name) { setOwner.run(hash, name) },
    },

    usageStore: {
      add(delta) { addUsage.run(delta) },
      totals() { return readUsage.all() as import('../stats.js').UsageTotal[] },
    },

    credit(paymentHash: string, amount: number, currency: Currency = 'sat'): void {
      if (amount <= 0) throw new RangeError('credit amount must be positive')
      if (currency === 'usd') {
        stmtCreditUsd.run(paymentHash, amount)
      } else {
        stmtCreditSat.run(paymentHash, amount, amount)
      }
    },

    debit(paymentHash: string, amount: number, currency: Currency = 'sat'): DebitResult {
      return txnDebit(paymentHash, amount, currency)
    },

    adjustCredits(paymentHash: string, delta: number, currency: Currency = 'sat'): number {
      return txnAdjustCredits(paymentHash, delta, currency)
    },

    balance(paymentHash: string, currency: Currency = 'sat'): number {
      const row = balanceFor(currency).get(paymentHash) as { balance: number } | undefined
      return row?.balance ?? 0
    },

    settle(paymentHash: string): boolean {
      const result = stmtSettle.run(paymentHash, null)
      return result.changes > 0
    },

    isSettled(paymentHash: string): boolean {
      return !!stmtIsSettled.get(paymentHash)
    },

    settleWithCredit(paymentHash: string, amount: number, settlementSecret?: string, currency: Currency = 'sat', secondPayment?: SecondPayment): boolean {
      return txnSettleWithCredit(paymentHash, amount, settlementSecret, currency, secondPayment)
    },

    getSettlementSecret(paymentHash: string): string | undefined {
      const row = stmtGetSettlementSecret.get(paymentHash) as { settlement_secret: string | null } | undefined
      return row?.settlement_secret ?? undefined
    },

    repairInvoiceSecret(paymentHash, secret) {
      repairSecret.run(secret, paymentHash, paymentHash, paymentHash)
    },

    settleSecondCredit(paymentHash: string, payment: SecondPayment, amount: number): boolean {
      if (amount < 0) throw new RangeError('settleSecondCredit amount must not be negative')
      // Every request with a Lightning credential comes here, so take the write lock only when needed
      if (!stmtHasSecondCredit.get(paymentHash, payment)) return false
      return txnSettleSecondCredit(paymentHash, payment, amount)
    },

    claimForRedeem(paymentHash: string, token: string, leaseMs?: number, creditBothPayments?: boolean): boolean {
      const ms = leaseMs ?? DEFAULT_LEASE_MS
      const leaseExpiresAt = new Date(Date.now() + ms).toISOString()
      // It reads before it writes, and SQLite does not wait for another writer once a read has begun
      return txnClaimForRedeem.immediate(paymentHash, token, leaseExpiresAt, creditBothPayments === true)
    },

    pendingClaims(): PendingClaim[] {
      return (stmtPendingClaims.all() as ClaimRow[]).map(toPendingClaim)
    },

    hasPendingClaim(paymentHash: string): boolean {
      return stmtHasPendingClaim.get(paymentHash) !== undefined
    },

    tryAcquireRecoveryLease(paymentHash: string, leaseMs: number, creditBothPayments?: boolean): PendingClaim | undefined {
      const leaseExpiresAt = new Date(Date.now() + leaseMs).toISOString()
      return txnTryAcquireRecoveryLease(paymentHash, leaseExpiresAt, creditBothPayments === true)
    },

    extendRecoveryLease(paymentHash: string, leaseMs: number): boolean {
      const leaseExpiresAt = new Date(Date.now() + leaseMs).toISOString()
      const result = stmtExtendRecoveryLease.run(leaseExpiresAt, paymentHash)
      return result.changes > 0
    },

    storeInvoice(paymentHash: string, bolt11: string, amountSats: number, macaroon: string, statusToken: string, clientIp?: string): void {
      stmtStoreInvoice.run(paymentHash, bolt11, amountSats, macaroon, statusToken, clientIp ?? null)
    },

    pendingInvoiceCount(clientIp: string): number {
      const row = stmtPendingInvoiceCount.get(clientIp) as { count: number }
      return row.count
    },

    getInvoice(paymentHash: string): StoredInvoice | undefined {
      const row = stmtGetInvoice.get(paymentHash) as {
        payment_hash: string
        bolt11: string
        amount_sats: number
        macaroon: string
        created_at: string
      } | undefined
      if (!row) return undefined
      return {
        paymentHash: row.payment_hash,
        bolt11: row.bolt11,
        amountSats: row.amount_sats,
        macaroon: row.macaroon,
        createdAt: row.created_at,
      }
    },

    getInvoiceForStatus(paymentHash: string, statusToken: string): StoredInvoice | undefined {
      const row = stmtGetInvoiceWithToken.get(paymentHash) as {
        payment_hash: string
        bolt11: string
        amount_sats: number
        macaroon: string
        status_token: string
        created_at: string
      } | undefined
      if (!row) return undefined
      // Constant-time comparison: pad the shorter buffer so timingSafeEqual
      // always runs, preventing length-based timing side-channels.
      const storedBuf = Buffer.from(row.status_token)
      const providedBuf = Buffer.from(statusToken)
      const maxLen = Math.max(storedBuf.length, providedBuf.length)
      const a = Buffer.alloc(maxLen)
      const b = Buffer.alloc(maxLen)
      storedBuf.copy(a)
      providedBuf.copy(b)
      if (storedBuf.length !== providedBuf.length || !timingSafeEqual(a, b)) return undefined
      return {
        paymentHash: row.payment_hash,
        bolt11: row.bolt11,
        amountSats: row.amount_sats,
        macaroon: row.macaroon,
        createdAt: row.created_at,
      }
    },

    pruneExpiredInvoices(maxAgeMs: number): number {
      pruneChallenges.run(Date.now())
      const maxAgeSecs = Math.floor(maxAgeMs / 1000)
      const result = stmtPruneInvoices.run(maxAgeSecs)
      return result.changes
    },

    pruneStaleRecords: db.transaction((maxAgeMs: number): number => {
      const maxAgeSecs = Math.floor(maxAgeMs / 1000)
      let total = 0
      total += pruneReceipts.run(Date.now() - maxAgeMs).changes
      total += stmtPruneZeroCredits.run(maxAgeSecs).changes
      // Settlement markers are intentionally never pruned (replay protection).
      // To the millisecond, like the lease: a claim must not go before its time is up.
      // An age too large for a date gives null, not an error, and then no claim is too old.
      total += stmtPruneClaims.run(new Date(Date.now() - maxAgeMs).toJSON()).changes
      return total
    }),

    createSession(session: { sessionId: string, paymentHash: string, balanceSats: number, depositSats: number, bearerToken: string, expiresAt: string, returnInvoice?: string }): void {
      stmtCreateSession.run(session.sessionId, session.paymentHash, session.balanceSats, session.depositSats, session.bearerToken, session.expiresAt, session.returnInvoice ?? null)
    },

    getSession(sessionId: string): Session | null {
      const row = stmtGetSession.get(sessionId) as Record<string, unknown> | undefined
      return row ? rowToSession(row) : null
    },

    getSessionByBearer(bearerToken: string): Session | null {
      const row = stmtGetSessionByBearer.get(bearerToken) as Record<string, unknown> | undefined
      return row ? rowToSession(row) : null
    },

    deductSession(sessionId: string, amount: number): { newBalance: number } {
      return txnDeductSession(sessionId, amount)
    },

    topUpSession(sessionId: string, amount: number): { newBalance: number } {
      return txnTopUpSession(sessionId, amount)
    },

    createSessionWithSettlement(session: SessionInsert): boolean {
      return txnCreateSessionWithSettlement(session)
    },

    topUpSessionWithSettlement(sessionId: string, amount: number, paymentHash: string): { newBalance: number } | null {
      return txnTopUpSessionWithSettlement(sessionId, amount, paymentHash)
    },

    closeSession(sessionId: string, refundPreimage?: string): boolean {
      return stmtCloseSession.run(refundPreimage ?? null, sessionId).changes > 0
    },

    recordSessionRefund(sessionId: string, refundPreimage: string): void {
      stmtRecordSessionRefund.run(refundPreimage, sessionId)
    },

    getExpiredSessions(): Session[] {
      const rows = stmtGetExpiredSessions.all() as Array<Record<string, unknown>>
      return rows.map(rowToSession)
    },

    pruneClosedSessions(maxAgeMs: number): number {
      const maxAgeSecs = Math.floor(maxAgeMs / 1000)
      const result = stmtPruneClosedSessions.run(maxAgeSecs)
      return result.changes
    },

    close(): void {
      db.close()
    },
  }
}
