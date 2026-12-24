// src/storage/interface.ts
import type { Currency } from '../core/payment-rail.js'

export interface DebitResult {
  success: boolean
  remaining: number
}

export interface StoredInvoice {
  paymentHash: string
  bolt11: string
  amountSats: number
  macaroon: string
  createdAt: string
}

export interface PendingClaim {
  paymentHash: string
  token: string
  claimedAt: string
  /** Set if every attempt to redeem this claim was made with `creditBothPayments` on. */
  creditBothPayments?: boolean
}

export interface Session {
  sessionId: string
  paymentHash: string
  balanceSats: number
  depositSats: number
  returnInvoice: string | null
  bearerToken: string
  createdAt: string
  expiresAt: string
  closedAt: string | null
  refundPreimage: string | null
}

/** The payment that may still be credited after an invoice was settled with the other one. */
export type SecondPayment = 'cashu' | 'lightning'

export interface StorageBackend {
  /** Outstanding Lightning charges, indexed by the opaque HMAC challenge ID. */
  paymentChallenges?: {
    put(id: string, paymentHash: string, expiresAt: number): void
    get(id: string): string | undefined
  }
  receipts?: import('../core/receipts.js').ReceiptStore
  invoiceRoutes?: import('../backends/failover.js').InvoiceRoutes
  /** Optional per-rail totals. Used only when the operator enables persistent stats. */
  usageStore?: import('../stats.js').UsageStore
  credit(paymentHash: string, amount: number, currency?: Currency): void
  debit(paymentHash: string, amount: number, currency?: Currency): DebitResult
  balance(paymentHash: string, currency?: Currency): number
  /** Adjust credits by delta. Positive = refund, negative = additional charge. Clamps to zero. Returns new balance. */
  adjustCredits(paymentHash: string, delta: number, currency?: Currency): number
  /** Atomically mark a payment hash as settled. Returns true if newly settled, false if already was. */
  settle(paymentHash: string): boolean
  /** Check whether a payment hash has been settled. */
  isSettled(paymentHash: string): boolean
  /**
   * Atomically settle and credit in one operation. Returns true if newly settled, false if already was.
   * If it settles, `secondPayment` is given, and the stored claim says `creditBothPayments` at that
   * moment, record in the same transaction that one payment of that kind may still be credited with
   * `settleSecondCredit`. Otherwise record nothing. Read the claim here and do not rely on the
   * caller: an attempt without the option may have taken the claim over since.
   */
  settleWithCredit(
    paymentHash: string, amount: number, settlementSecret?: string, currency?: Currency, secondPayment?: SecondPayment,
  ): boolean
  /** Optional secret required for non-preimage L402 authorisation after settlement (e.g. Cashu flow). */
  getSettlementSecret(paymentHash: string): string | undefined
  /** Fill a missing secret for an already settled, funded invoice. Never overwrite a secret or issue credit. */
  repairInvoiceSecret?(paymentHash: string, secret: string): void
  /**
   * Use up the second credit that `settleWithCredit` allowed for `payment`, and add `amount` sats,
   * in one transaction. Returns true only the first time. Return false if none was allowed, or if
   * it was allowed for the other kind of payment. Never remove the record that it was used, or the
   * same payment could be credited again. Without this method a second payment is not credited.
   */
  settleSecondCredit?(paymentHash: string, payment: SecondPayment, amount: number): boolean
  /**
   * Write-ahead claim with an exclusive lease before an irreversible external call.
   * Returns true if newly claimed, false if already claimed or settled.
   * Sets a lease that expires after `leaseMs` milliseconds (default 30000).
   * The claim persists across restarts for crash recovery.
   * If several processes share the storage, also return false when the invoice is gone, and
   * check that in the same transaction: another process may prune it just before the claim.
   * `creditBothPayments` is passed only while that option is on. Store it with the claim, unless an
   * unsettled claim on the same invoice was, or may have been, deleted: that one may have been made
   * without it. This includes every invoice stored before your storage kept track of such claims.
   */
  claimForRedeem(paymentHash: string, token: string, leaseMs?: number, creditBothPayments?: boolean): boolean
  /** Returns all claims that were never settled (for crash recovery on startup). */
  pendingClaims(): PendingClaim[]
  /**
   * Whether this payment has a claim that was never settled. Payment pages ask every few
   * seconds, so implement it as a keyed lookup. Without it, `pendingClaims()` is searched.
   */
  hasPendingClaim?(paymentHash: string): boolean
  /**
   * Atomically acquire an exclusive recovery lease on an existing pending claim.
   * Only succeeds if the claim exists, is not settled, and the previous lease has expired.
   * Returns the claim if the lease was acquired, undefined otherwise.
   * Return `creditBothPayments: true` only if it was stored with the claim and is passed here too.
   * Otherwise clear it for good: this attempt may pay the booth's own invoice. A claim without it
   * is credited as a single payment.
   */
  tryAcquireRecoveryLease(paymentHash: string, leaseMs: number, creditBothPayments?: boolean): PendingClaim | undefined
  /**
   * Extend an active lease on a pending claim, and leave its `creditBothPayments` as it is.
   * Returns true if extended, false if missing/settled/expired.
   */
  extendRecoveryLease(paymentHash: string, leaseMs: number): boolean
  storeInvoice(paymentHash: string, bolt11: string, amountSats: number, macaroon: string, statusToken: string, clientIp?: string): void
  /** Count pending (unpaid) invoices for a given client IP hash. */
  pendingInvoiceCount(clientIp: string): number
  getInvoice(paymentHash: string): StoredInvoice | undefined
  getInvoiceForStatus(paymentHash: string, statusToken: string): StoredInvoice | undefined
  /** Delete invoices older than maxAgeMs, except those with a claim. Returns the number of deleted rows. */
  pruneExpiredInvoices(maxAgeMs: number): number
  /**
   * Delete zero-balance credits and aged claims. Returns total deleted rows. Never delete a
   * settlement or the record of a second credit: its payment could then be credited again.
   * Run it before `pruneExpiredInvoices`, so an invoice goes together with its claim.
   * Keep an unsettled claim until `maxAgeMs` after its last lease ended: a recovery that stalls
   * can still succeed, and the payer then needs the invoice to collect the token. When you delete
   * an unsettled claim, note that on its invoice in the same transaction, for `claimForRedeem`.
   */
  pruneStaleRecords(maxAgeMs: number): number
  createSession(session: { sessionId: string, paymentHash: string, balanceSats: number, depositSats: number, bearerToken: string, expiresAt: string, returnInvoice?: string }): void
  /**
   * Atomically create a session and mark its deposit payment hash as settled.
   * Returns false (and writes nothing) if the session already exists or the
   * payment hash was already settled — this prevents a deposit preimage from
   * being replayed as a top-up after the session is open.
   */
  createSessionWithSettlement(session: { sessionId: string, paymentHash: string, balanceSats: number, depositSats: number, bearerToken: string, expiresAt: string, returnInvoice?: string }): boolean
  getSession(sessionId: string): Session | null
  getSessionByBearer(bearerToken: string): Session | null
  deductSession(sessionId: string, amount: number): { newBalance: number }
  topUpSession(sessionId: string, amount: number): { newBalance: number }
  /**
   * Atomically mark a top-up payment hash as settled and credit the session.
   * Returns the new balance, or null if the payment hash was already settled
   * (replay). Throws if the session is missing or closed. The settlement
   * marker and balance update commit or roll back together.
   */
  topUpSessionWithSettlement(sessionId: string, amount: number, paymentHash: string): { newBalance: number } | null
  /**
   * Close a session if it is still open. Implementations should return
   * true when this call closed it and false when it was already closed or
   * missing, so exactly one caller wins the right to refund. (`void` is
   * accepted for older custom backends, but loses that guarantee.)
   */
  closeSession(sessionId: string, refundPreimage?: string): boolean | void
  /** Record the preimage of a refund paid after the session was closed. */
  recordSessionRefund?(sessionId: string, refundPreimage: string): void
  getExpiredSessions(): Session[]
  pruneClosedSessions(maxAgeMs: number): number
  close(): void
}
