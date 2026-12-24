// src/storage/memory.ts
import { timingSafeEqual } from 'node:crypto'
import type { ReceiptRecord } from '../core/receipts.js'
import type { Currency } from '../core/payment-rail.js'
import type { StorageBackend, DebitResult, StoredInvoice, PendingClaim, SecondPayment, Session } from './interface.js'

const DEFAULT_LEASE_MS = 30_000
/** `claimDeleted`: the cleanup removed a claim, and with it what that claim said about `creditBothPayments`. */
type StoredInvoiceRecord = StoredInvoice & { statusToken: string; claimDeleted?: boolean }

function toStoredInvoice(record: StoredInvoiceRecord): StoredInvoice {
  return {
    paymentHash: record.paymentHash,
    bolt11: record.bolt11,
    amountSats: record.amountSats,
    macaroon: record.macaroon,
    createdAt: record.createdAt,
  }
}

interface DualBalance { sat: number; usd: number }

function getBalance(balances: Map<string, DualBalance>, paymentHash: string, currency: Currency): number {
  return balances.get(paymentHash)?.[currency] ?? 0
}

function setBalance(balances: Map<string, DualBalance>, paymentHash: string, currency: Currency, value: number): void {
  const entry = balances.get(paymentHash) ?? { sat: 0, usd: 0 }
  entry[currency] = value
  balances.set(paymentHash, entry)
}

export function memoryStorage(): StorageBackend {
  const balances = new Map<string, DualBalance>()
  const challenges = new Map<string, { paymentHash: string; expiresAt: number }>()
  const invoices = new Map<string, StoredInvoiceRecord>()
  const invoiceIps = new Map<string, string>()
  const settled = new Map<string, string | undefined>()
  const secondCredit = new Map<string, SecondPayment | 'credited'>()
  const claims = new Map<string, { token: string; claimedAt: string; leaseExpiresAt: number; creditBothPayments?: boolean }>()
  const sessions = new Map<string, Session>()
  const receipts = new Map<string, ReceiptRecord>()

  return {
    paymentChallenges: {
      put(id, paymentHash, expiresAt) { challenges.set(id, { paymentHash, expiresAt }) },
      get(id) {
        const row = challenges.get(id)
        return row && row.expiresAt > Date.now() ? row.paymentHash : undefined
      },
    },
    receipts: {
      atomic: fn => fn(),
      put: record => { receipts.set(record.id, { ...record }) },
      get(id) {
        const record = receipts.get(id)
        return record && { ...record }
      },
      pending: () => [...receipts.values()].filter(r => r.status === 'pending').map(r => ({ ...r })),
    },
    credit(paymentHash: string, amount: number, currency: Currency = 'sat'): void {
      if (amount <= 0) throw new RangeError('credit amount must be positive')
      const current = getBalance(balances, paymentHash, currency)
      setBalance(balances, paymentHash, currency, current + amount)
    },

    debit(paymentHash: string, amount: number, currency: Currency = 'sat'): DebitResult {
      const current = getBalance(balances, paymentHash, currency)
      if (current < amount) {
        return { success: false, remaining: current }
      }
      const remaining = current - amount
      setBalance(balances, paymentHash, currency, remaining)
      return { success: true, remaining }
    },

    balance(paymentHash: string, currency: Currency = 'sat'): number {
      return getBalance(balances, paymentHash, currency)
    },

    adjustCredits(paymentHash: string, delta: number, currency: Currency = 'sat'): number {
      const current = getBalance(balances, paymentHash, currency)
      const newBalance = Math.max(0, current + delta)
      setBalance(balances, paymentHash, currency, newBalance)
      return newBalance
    },

    settle(paymentHash: string): boolean {
      if (settled.has(paymentHash)) return false
      settled.set(paymentHash, undefined)
      return true
    },

    isSettled(paymentHash: string): boolean {
      return settled.has(paymentHash)
    },

    settleWithCredit(paymentHash: string, amount: number, settlementSecret?: string, currency: Currency = 'sat', secondPayment?: SecondPayment): boolean {
      if (amount < 0) throw new RangeError('settleWithCredit amount must not be negative')
      if (settled.has(paymentHash)) return false
      settled.set(paymentHash, settlementSecret)
      if (secondPayment && claims.get(paymentHash)?.creditBothPayments) secondCredit.set(paymentHash, secondPayment)
      claims.delete(paymentHash)
      const current = getBalance(balances, paymentHash, currency)
      setBalance(balances, paymentHash, currency, current + amount)
      return true
    },

    getSettlementSecret(paymentHash: string): string | undefined {
      return settled.get(paymentHash)
    },

    repairInvoiceSecret(paymentHash, secret) {
      if (invoices.has(paymentHash) && settled.has(paymentHash) && settled.get(paymentHash) === undefined &&
          getBalance(balances, paymentHash, 'sat') > 0) settled.set(paymentHash, secret)
    },

    settleSecondCredit(paymentHash: string, payment: SecondPayment, amount: number): boolean {
      if (amount < 0) throw new RangeError('settleSecondCredit amount must not be negative')
      if (secondCredit.get(paymentHash) !== payment) return false
      secondCredit.set(paymentHash, 'credited')
      setBalance(balances, paymentHash, 'sat', getBalance(balances, paymentHash, 'sat') + amount)
      return true
    },

    claimForRedeem(paymentHash: string, token: string, leaseMs?: number, creditBothPayments?: boolean): boolean {
      if (settled.has(paymentHash) || claims.has(paymentHash)) return false
      const invoice = invoices.get(paymentHash)
      claims.set(paymentHash, {
        token,
        claimedAt: new Date().toISOString(),
        leaseExpiresAt: Date.now() + (leaseMs ?? DEFAULT_LEASE_MS),
        ...(creditBothPayments === true && invoice && !invoice.claimDeleted && { creditBothPayments }),
      })
      return true
    },

    pendingClaims(): PendingClaim[] {
      return Array.from(claims.entries())
        .filter(([paymentHash]) => !settled.has(paymentHash))
        .map(([paymentHash, { leaseExpiresAt: _, ...claim }]) => ({ paymentHash, ...claim }))
    },

    hasPendingClaim(paymentHash: string): boolean {
      return claims.has(paymentHash) && !settled.has(paymentHash)
    },

    tryAcquireRecoveryLease(paymentHash: string, leaseMs: number, creditBothPayments?: boolean): PendingClaim | undefined {
      if (settled.has(paymentHash)) return undefined
      const claim = claims.get(paymentHash)
      if (!claim) return undefined
      if (Date.now() < claim.leaseExpiresAt) return undefined
      // Lease expired — acquire it
      claim.leaseExpiresAt = Date.now() + leaseMs
      if (creditBothPayments !== true) delete claim.creditBothPayments
      const { leaseExpiresAt: _, ...rest } = claim
      return { paymentHash, ...rest }
    },

    extendRecoveryLease(paymentHash: string, leaseMs: number): boolean {
      if (settled.has(paymentHash)) return false
      const claim = claims.get(paymentHash)
      if (!claim) return false
      if (Date.now() >= claim.leaseExpiresAt) return false
      claim.leaseExpiresAt = Date.now() + leaseMs
      return true
    },

    storeInvoice(paymentHash: string, bolt11: string, amountSats: number, macaroon: string, statusToken: string, clientIp?: string): void {
      if (invoices.has(paymentHash)) return
      invoices.set(paymentHash, {
        paymentHash,
        bolt11,
        amountSats,
        macaroon,
        statusToken,
        createdAt: new Date().toISOString(),
      })
      if (clientIp) invoiceIps.set(paymentHash, clientIp)
    },

    pendingInvoiceCount(clientIp: string): number {
      let count = 0
      for (const [paymentHash, ip] of invoiceIps) {
        if (ip === clientIp && !settled.has(paymentHash)) count++
      }
      return count
    },

    getInvoice(paymentHash: string): StoredInvoice | undefined {
      const invoice = invoices.get(paymentHash)
      return invoice ? toStoredInvoice(invoice) : undefined
    },

    getInvoiceForStatus(paymentHash: string, statusToken: string): StoredInvoice | undefined {
      const invoice = invoices.get(paymentHash)
      if (!invoice) return undefined
      // Constant-time comparison: pad the shorter buffer so timingSafeEqual
      // always runs, preventing length-based timing side-channels.
      const storedBuf = Buffer.from(invoice.statusToken)
      const providedBuf = Buffer.from(statusToken)
      const maxLen = Math.max(storedBuf.length, providedBuf.length)
      const a = Buffer.alloc(maxLen)
      const b = Buffer.alloc(maxLen)
      storedBuf.copy(a)
      providedBuf.copy(b)
      if (storedBuf.length !== providedBuf.length || !timingSafeEqual(a, b)) return undefined
      return toStoredInvoice(invoice)
    },

    pruneExpiredInvoices(maxAgeMs: number): number {
      const now = Date.now()
      for (const [id, row] of challenges) if (row.expiresAt <= now) challenges.delete(id)
      // An age too large for a date gives null, not an error, and then no invoice is too old
      const cutoff = new Date(now - maxAgeMs).toJSON()
      let pruned = 0
      for (const [hash, inv] of invoices) {
        if (inv.createdAt < cutoff && !claims.has(hash)) {
          invoices.delete(hash)
          invoiceIps.delete(hash)
          pruned++
        }
      }
      return pruned
    },

    pruneStaleRecords(_maxAgeMs: number): number {
      // Prune expired unsettled claims only. Settlement markers must never
      // be removed; doing so would allow spent credentials to be replayed
      // (isSettled returns false, settleWithCredit re-credits the balance).
      let pruned = 0
      const now = Date.now()
      for (const [id, record] of receipts) {
        if (record.status === 'final' && now - record.createdAt > _maxAgeMs) {
          receipts.delete(id)
          pruned++
        }
      }
      for (const [hash, claim] of claims) {
        if (!settled.has(hash) && now > claim.leaseExpiresAt + _maxAgeMs) {
          claims.delete(hash)
          const invoice = invoices.get(hash)
          if (invoice) invoice.claimDeleted = true
          pruned++
        }
      }
      return pruned
    },

    createSession(session: { sessionId: string, paymentHash: string, balanceSats: number, depositSats: number, bearerToken: string, expiresAt: string, returnInvoice?: string }): void {
      sessions.set(session.sessionId, {
        sessionId: session.sessionId,
        paymentHash: session.paymentHash,
        balanceSats: session.balanceSats,
        depositSats: session.depositSats,
        returnInvoice: session.returnInvoice ?? null,
        bearerToken: session.bearerToken,
        createdAt: new Date().toISOString(),
        expiresAt: session.expiresAt,
        closedAt: null,
        refundPreimage: null,
      })
    },

    getSession(sessionId: string): Session | null {
      return sessions.get(sessionId) ?? null
    },

    getSessionByBearer(bearerToken: string): Session | null {
      const providedBuf = Buffer.from(bearerToken)
      for (const session of sessions.values()) {
        const storedBuf = Buffer.from(session.bearerToken)
        if (storedBuf.length === providedBuf.length && timingSafeEqual(storedBuf, providedBuf)) {
          return session
        }
      }
      return null
    },

    deductSession(sessionId: string, amount: number): { newBalance: number } {
      const session = sessions.get(sessionId)
      if (!session || session.closedAt !== null) throw new Error(`Session not found or closed: ${sessionId}`)
      if (session.balanceSats < amount) throw new Error(`Insufficient session balance: ${session.balanceSats} < ${amount}`)
      session.balanceSats -= amount
      return { newBalance: session.balanceSats }
    },

    topUpSession(sessionId: string, amount: number): { newBalance: number } {
      const session = sessions.get(sessionId)
      if (!session || session.closedAt !== null) throw new Error(`Session not found or closed: ${sessionId}`)
      session.balanceSats += amount
      session.depositSats += amount
      return { newBalance: session.balanceSats }
    },

    createSessionWithSettlement(session: { sessionId: string, paymentHash: string, balanceSats: number, depositSats: number, bearerToken: string, expiresAt: string, returnInvoice?: string }): boolean {
      if (sessions.has(session.sessionId)) return false
      if (settled.has(session.paymentHash)) return false
      settled.set(session.paymentHash, undefined)
      sessions.set(session.sessionId, {
        sessionId: session.sessionId,
        paymentHash: session.paymentHash,
        balanceSats: session.balanceSats,
        depositSats: session.depositSats,
        returnInvoice: session.returnInvoice ?? null,
        bearerToken: session.bearerToken,
        createdAt: new Date().toISOString(),
        expiresAt: session.expiresAt,
        closedAt: null,
        refundPreimage: null,
      })
      return true
    },

    topUpSessionWithSettlement(sessionId: string, amount: number, paymentHash: string): { newBalance: number } | null {
      if (settled.has(paymentHash)) return null
      const session = sessions.get(sessionId)
      if (!session || session.closedAt !== null) throw new Error(`Session not found or closed: ${sessionId}`)
      settled.set(paymentHash, undefined)
      session.balanceSats += amount
      session.depositSats += amount
      return { newBalance: session.balanceSats }
    },

    closeSession(sessionId: string, refundPreimage?: string): boolean {
      const session = sessions.get(sessionId)
      if (session && session.closedAt === null) {
        session.closedAt = new Date().toISOString()
        session.refundPreimage = refundPreimage ?? null
        return true
      }
      return false
    },

    recordSessionRefund(sessionId: string, refundPreimage: string): void {
      const session = sessions.get(sessionId)
      if (session && session.closedAt !== null && session.refundPreimage === null) {
        session.refundPreimage = refundPreimage
      }
    },

    getExpiredSessions(): Session[] {
      const now = new Date().toISOString()
      const result: Session[] = []
      for (const session of sessions.values()) {
        if (session.closedAt === null && session.expiresAt < now) {
          result.push(session)
        }
      }
      return result
    },

    pruneClosedSessions(maxAgeMs: number): number {
      const cutoff = new Date(Date.now() - maxAgeMs).toISOString()
      let pruned = 0
      for (const [id, session] of sessions) {
        if (session.closedAt !== null && session.closedAt < cutoff) {
          sessions.delete(id)
          pruned++
        }
      }
      return pruned
    },

    close(): void {
      challenges.clear()
      balances.clear()
      invoices.clear()
      invoiceIps.clear()
      settled.clear()
      secondCredit.clear()
      claims.clear()
      sessions.clear()
      receipts.clear()
    },
  }
}
