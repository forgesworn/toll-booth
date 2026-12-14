// src/core/ietf-session.ts
//
// IETF Payment session intent (deposit/bearer/top-up/close lifecycle).
// Implements the session intent from forgesworn/payment-methods alongside
// the existing charge intent in ietf-payment.ts.

import { observe } from './observe.js'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { tryDecodeBolt11 } from 'farrier-kit/bolt11'
import type { StorageBackend, Session } from '../storage/interface.js'
import { assertValidRootKey } from '../macaroon.js'
import type { LightningBackend, SessionConfig } from '../types.js'
import type { PaymentRail, PriceInfo, ChallengeFragment, RailVerifyResult } from './payment-rail.js'
import type { TollBoothRequest } from './types.js'
import {
  computeChallengeId, checkedInvoice, paymentChallengeHeader, paymentCredential, validatePaymentConfig,
  verifyChallengeId,
  encodeJCS,
} from './ietf-payment.js'
import type { IETFChallengeParams, IETFCredential } from './ietf-payment.js'

// --- Refund invoice check ---

/**
 * May `bolt11` be paid as the refund of `balanceSats`?
 *
 * The invoice is fully decoded (checksum included, any letter case) and its
 * amount compared in millisatoshis. An invoice that does not decode is
 * refused. An amountless invoice is allowed: `sendPayment` carries no amount,
 * so backends refuse to pay one rather than choosing an amount themselves.
 */
function refundInvoiceMatches(bolt11: string, balanceSats: number): boolean {
  const decoded = tryDecodeBolt11(bolt11)
  if (!decoded) return false
  if (decoded.amountMsats === null) return true
  return decoded.amountMsats === BigInt(balanceSats) * 1000n
}

// --- Session-specific types ---

/** Session challenge request (embedded in challenge `request` param). */
export interface SessionChallengeRequest {
  method: string
  intent: string
  action: string
  deposit: {
    amount: string
    currency: string
    invoice: string
    paymentHash: string
    network: string
  }
  ttl: number
  returnInvoiceRequired: boolean
}

/** Session open payload (in credential `payload`). */
export interface SessionOpenPayload {
  action: 'open'
  preimage: string
  returnInvoice?: string
}

/** Session bearer payload (in credential `payload`). */
export interface SessionBearerPayload {
  action: 'bearer'
  sessionToken: string
}

/** Session top-up payload (in credential `payload`). */
export interface SessionTopUpPayload {
  action: 'topup'
  sessionToken: string
  preimage: string
}

/** Session close payload (in credential `payload`). */
export interface SessionClosePayload {
  action: 'close'
  sessionToken: string
  returnInvoice?: string
}

type SessionPayload =
  | SessionOpenPayload
  | SessionBearerPayload
  | SessionTopUpPayload
  | SessionClosePayload

// --- Session rail config ---

export interface IETFSessionRailConfig {
  header?: 'Payment-Authorization'
  /** 64-char hex secret for HMAC challenge binding (same as charge rail). */
  hmacSecret: string
  /** Protection space (e.g. 'api.example.com'). */
  realm: string
  /** Lightning backend for invoice creation and refund payments. */
  backend: LightningBackend
  /** Storage backend for session persistence. */
  storage: StorageBackend
  /** Session configuration with compliance guardrails. */
  session: SessionConfig
  /** Human-readable service description for challenges. */
  description?: string
  /** Human-readable service name for invoice memos. */
  serviceName?: string
  /** Callback fired on session events (open, close, expire). */
  onSessionEvent?: (event: SessionEvent) => void
}

export interface SessionEvent {
  type: 'open' | 'close' | 'expire' | 'topup' | 'deduct'
  sessionId: string
  paymentHash: string
  amountSats?: number
  balanceSats?: number
  refundPreimage?: string
  /** Settlement truth for an outbound refund. Unknown must be reconciled before any manual retry. */
  refundStatus?: 'settled' | 'unknown' | 'not-requested' | 'amount-mismatch'
  timestamp: string
}

// --- Defaults ---

const DEFAULT_MAX_DURATION_MS = 86_400_000    // 24 hours
const DEFAULT_MAX_DEPOSIT_SATS = 100_000      // ~$30 USD
const DEFAULT_PRUNE_INTERVAL_MS = 3_600_000   // 1 hour
const DEFAULT_CHALLENGE_EXPIRY_SECS = 900     // 15 minutes

// --- Session rail factory ---

export function createIETFSessionRail(config: IETFSessionRailConfig): PaymentRail & {
  /** Start the auto-close sweep for expired sessions. Returns a stop function. */
  startSweep(): () => void
  /** Manually sweep expired sessions (useful for testing). */
  sweepExpired(): Promise<number>
  /** Get a session by bearer token (for NeedTopUp checks in streaming). */
  getSessionByBearer(token: string): Session | null
} {
  assertValidRootKey(config.hmacSecret, 'hmacSecret')
  validatePaymentConfig(config)
  const { hmacSecret, realm, backend, storage, description } = config
  if (!backend.sendPayment) {
    throw new Error('Session intent requires a Lightning backend that supports sendPayment() for refunds')
  }
  // A deposit counts only against a challenge recorded in this storage, so a
  // payment funds a session only where its challenge was issued.
  const challenges = storage.paymentChallenges
  if (!challenges) throw new Error('Session intent requires storage.paymentChallenges')
  const label = config.serviceName ?? 'toll-booth'
  const maxDurationMs = config.session.maxSessionDurationMs ?? DEFAULT_MAX_DURATION_MS
  const maxDepositSats = config.session.maxDepositSats ?? DEFAULT_MAX_DEPOSIT_SATS
  const pruneIntervalMs = config.session.sessionPruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS

  for (const [key, value] of Object.entries({ maxDurationMs, maxDepositSats, pruneIntervalMs, depositSats: config.session.depositSats ?? 1 })) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid session ${key}`)
  }
  if (pruneIntervalMs > 2_147_483_647 || (config.session.depositSats ?? 0) > maxDepositSats) {
    throw new Error('Session sweep interval or deposit exceeds its limit')
  }

  function emitEvent(event: SessionEvent) {
    observe(config.onSessionEvent, event)
  }

  /** Sweep expired sessions: auto-close and attempt refund. */
  async function sweepExpired(): Promise<number> {
    const expired = storage.getExpiredSessions()
    let count = 0
    for (const session of expired) {
      try {
        const closed = await closeAndRefund(session, session.balanceSats > 0 ? 'close' : 'expire')
        if (closed) count++
      } catch (err) {
        // Emit event so operators can observe stuck sessions
        emitEvent({
          type: 'expire',
          sessionId: session.sessionId,
          paymentHash: session.paymentHash,
          amountSats: session.balanceSats,
          balanceSats: session.balanceSats,
          timestamp: new Date().toISOString(),
        })
      }
    }
    // Also prune long-closed sessions
    storage.pruneClosedSessions(maxDurationMs)
    return count
  }

  type RefundStatus = 'settled' | 'unknown' | 'not-requested' | 'amount-mismatch'

  /**
   * Close a session, then refund its remaining balance.
   *
   * The close is the atomic claim: only the caller whose closeSession()
   * flipped the session from open to closed may refund, so a concurrent
   * close and sweep cannot both pay. Once closed, the session serves no
   * further requests (bearer auth and deductSession both require an open
   * session), and the balance is re-read after closing so a deduction that
   * raced the close is not refunded.
   *
   * @returns null when another caller had already closed the session.
   */
  async function closeAndRefund(
    session: Session,
    eventType: 'close' | 'expire',
  ): Promise<{ preimage?: string; status: RefundStatus; balanceSats: number } | null> {
    if (storage.closeSession(session.sessionId) === false) return null
    const closed = storage.getSession(session.sessionId) ?? session
    const balanceSats = closed.balanceSats
    // Refund-to-originator: always the return invoice given at open.
    const returnInvoice = closed.returnInvoice

    let refundPreimage: string | undefined
    let refundStatus: RefundStatus = 'not-requested'
    if (balanceSats > 0 && returnInvoice && backend.sendPayment) {
      if (!refundInvoiceMatches(returnInvoice, balanceSats)) {
        // Undecodable, or its amount is not the remaining balance: never
        // pay it. The session stays closed for operator reconciliation.
        refundStatus = 'amount-mismatch'
      } else {
        try {
          const result = await backend.sendPayment(returnInvoice)
          refundPreimage = result.preimage
          refundStatus = 'settled'
          storage.recordSessionRefund?.(session.sessionId, refundPreimage)
        } catch {
          // The backend may have submitted the payment before losing its
          // response. The closed session and retained balance are the
          // durable reconciliation record; never retry automatically.
          refundStatus = 'unknown'
        }
      }
    }

    emitEvent({
      type: eventType,
      sessionId: session.sessionId,
      paymentHash: session.paymentHash,
      amountSats: balanceSats,
      balanceSats: 0,
      refundPreimage,
      refundStatus,
      timestamp: new Date().toISOString(),
    })
    return {
      ...(refundPreimage ? { preimage: refundPreimage } : {}),
      status: refundStatus,
      balanceSats,
    }
  }

  return {
    type: 'ietf-session',
    creditSupported: true,

    canChallenge(price: PriceInfo): boolean {
      return price.sats !== undefined && price.sats > 0 && price.sats <= maxDepositSats
    },

    detect(req: TollBoothRequest): boolean {
      const auth = paymentCredential(req, config.header)
      if (!/^Payment\s/i.test(auth)) return false
      // Distinguish session from charge: check if payload has session action
      const token = auth.replace(/^Payment\s+/i, '')
      try {
        const decoded = JSON.parse(Buffer.from(token, 'base64url').toString())
        const action = decoded?.payload?.action
        return action === 'bearer' || action === 'open' || action === 'topup' || action === 'close'
      } catch {
        return false
      }
    },

    async challenge(route: string, price: PriceInfo): Promise<ChallengeFragment> {
      const depositSats = Math.min(Math.max(price.sats!, config.session.depositSats ?? 0), maxDepositSats)
      const invoice = await backend.createInvoice(depositSats, `${label}: session deposit for ${route}`)

      const { network, expires } = checkedInvoice(invoice, depositSats, DEFAULT_CHALLENGE_EXPIRY_SECS)
      const ttlSecs = Math.floor(maxDurationMs / 1000)
      const sessionRequest: SessionChallengeRequest = {
        method: 'lightning',
        intent: 'session',
        action: 'challenge',
        deposit: {
          amount: String(depositSats),
          currency: 'sat',
          invoice: invoice.bolt11,
          paymentHash: invoice.paymentHash,
          network,
        },
        ttl: ttlSecs,
        returnInvoiceRequired: true,
      }

      const requestEncoded = encodeJCS(sessionRequest as unknown as Record<string, unknown>)

      const challengeParams: IETFChallengeParams = {
        realm,
        method: 'lightning',
        intent: 'session',
        request: requestEncoded,
        expires,
        ...(config.header && { header: config.header }),
        ...(description && { description }),
      }

      const id = computeChallengeId(hmacSecret, challengeParams)
      challenges.put(id, invoice.paymentHash, Date.parse(expires))

      return {
        headers: {
          'WWW-Authenticate': paymentChallengeHeader(id, challengeParams),
        },
        body: {
          ietf_session: {
            scheme: 'Payment',
            description: 'Lightning session deposit (toll-booth extension)',
            method: 'lightning',
            intent: 'session',
            payment_hash: invoice.paymentHash,
            deposit_sats: depositSats,
            ttl_seconds: ttlSecs,
          },
        },
      }
    },

    async verify(req: TollBoothRequest, price?: PriceInfo): Promise<RailVerifyResult> {
      const auth = paymentCredential(req, config.header)
      const token = auth.replace(/^Payment\s+/i, '')

      let credential: IETFCredential
      try {
        credential = JSON.parse(Buffer.from(token, 'base64url').toString())
      } catch {
        return { authenticated: false, paymentId: '', mode: 'credit', currency: 'sat' }
      }

      const payload = credential?.payload as unknown as SessionPayload
      if (!payload?.action) {
        return { authenticated: false, paymentId: '', mode: 'credit', currency: 'sat' }
      }

      // --- Bearer auth (most common — used on every request) ---
      if (payload.action === 'bearer') {
        const bearer = payload as SessionBearerPayload
        if (typeof bearer.sessionToken !== 'string' || !bearer.sessionToken) {
          return { authenticated: false, paymentId: '', mode: 'credit', currency: 'sat' }
        }
        const session = storage.getSessionByBearer(bearer.sessionToken)
        if (!session || session.closedAt) {
          return { authenticated: false, paymentId: '', mode: 'credit', currency: 'sat' }
        }
        // Check session not expired
        if (new Date(session.expiresAt).getTime() < Date.now()) {
          return { authenticated: false, paymentId: session.paymentHash, mode: 'credit', currency: 'sat' }
        }
        return {
          authenticated: true,
          paymentId: session.sessionId,
          mode: 'session',
          creditBalance: session.balanceSats,
          settlement: null,
          currency: 'sat',
        }
      }

      // --- Open, top-up, close require challenge verification ---
      const challenge = credential.challenge
      if (typeof challenge?.id !== 'string' || challenge.header !== config.header || challenge.realm !== realm || challenge.method !== 'lightning' || challenge.intent !== 'session' || !challenge.request) {
        return { authenticated: false, paymentId: '', mode: 'credit', currency: 'sat' }
      }

      // Verify HMAC binding
      const params: IETFChallengeParams = {
        header: challenge.header,
        realm: challenge.realm,
        method: challenge.method,
        intent: challenge.intent,
        request: challenge.request,
        expires: challenge.expires,
        digest: challenge.digest,
        description: challenge.description,
        opaque: challenge.opaque,
      }
      if (!verifyChallengeId(hmacSecret, challenge.id, params)) {
        return { authenticated: false, paymentId: '', mode: 'credit', currency: 'sat' }
      }

      // Check challenge expiry
      if (challenge.expires) {
        const expiresAt = new Date(challenge.expires).getTime()
        if (isNaN(expiresAt) || Date.now() >= expiresAt) {
          return { authenticated: false, paymentId: '', mode: 'credit', currency: 'sat' }
        }
      }

      // Decode session request
      let sessionRequest: SessionChallengeRequest
      try {
        sessionRequest = JSON.parse(Buffer.from(challenge.request, 'base64url').toString())
      } catch {
        return { authenticated: false, paymentId: '', mode: 'credit', currency: 'sat' }
      }

      const paymentHash = sessionRequest.deposit?.paymentHash
      if (!paymentHash || !/^[0-9a-f]{64}$/i.test(paymentHash)) {
        return { authenticated: false, paymentId: '', mode: 'credit', currency: 'sat' }
      }

      // Only a challenge this storage issued can fund an open or a top-up.
      if ((payload.action === 'open' || payload.action === 'topup') && challenges.get(challenge.id) !== paymentHash) {
        return { authenticated: false, paymentId: '', mode: 'credit', currency: 'sat' }
      }

      // --- Open: verify deposit preimage, create session ---
      if (payload.action === 'open') {
        const open = payload as SessionOpenPayload
        if (typeof open.preimage !== 'string' || !/^[0-9a-f]{64}$/i.test(open.preimage) ||
            (open.returnInvoice !== undefined && typeof open.returnInvoice !== 'string')) {
          return { authenticated: false, paymentId: paymentHash, mode: 'credit', currency: 'sat' }
        }

        // Verify preimage
        const computed = createHash('sha256').update(Buffer.from(open.preimage, 'hex')).digest()
        const expected = Buffer.from(paymentHash, 'hex')
        if (!timingSafeEqual(computed, expected)) {
          return { authenticated: false, paymentId: paymentHash, mode: 'credit', currency: 'sat' }
        }

        // Check deposit limit
        const depositSats = parseInt(sessionRequest.deposit.amount, 10)
        if (!Number.isSafeInteger(depositSats) || depositSats < (price?.sats ?? 1) || depositSats > maxDepositSats || (price && price.sats === undefined)) {
          return { authenticated: false, paymentId: paymentHash, mode: 'credit', currency: 'sat' }
        }

        // Create session — reject replay of same deposit.
        // The deposit payment hash is atomically marked settled in the same
        // operation, so the same challenge+preimage cannot later be replayed
        // as a top-up on this session.
        const sessionId = paymentHash // Deterministic: one session per deposit

        const bearerToken = randomBytes(32).toString('hex')
        const expiresAt = new Date(Date.now() + maxDurationMs).toISOString()

        const created = storage.createSessionWithSettlement({
          sessionId,
          paymentHash,
          balanceSats: depositSats,
          depositSats,
          bearerToken,
          expiresAt,
          returnInvoice: open.returnInvoice,
        })
        if (!created) {
          return { authenticated: false, paymentId: paymentHash, mode: 'credit', currency: 'sat' }
        }

        emitEvent({
          type: 'open',
          sessionId,
          paymentHash,
          amountSats: depositSats,
          balanceSats: depositSats,
          timestamp: new Date().toISOString(),
        })

        return {
          authenticated: true,
          paymentId: sessionId,
          mode: 'session',
          creditBalance: depositSats,
          settlement: { id: paymentHash, amount: depositSats },
          currency: 'sat',
          responseHeaders: {
            'X-Session-Token': bearerToken,
            'X-Session-Expires': expiresAt,
            'X-Session-Id': sessionId,
          },
        }
      }

      // --- Top-up and close require an existing session ---
      if (payload.action === 'topup') {
        const topup = payload as SessionTopUpPayload
        if (typeof topup.sessionToken !== 'string' || !topup.sessionToken || typeof topup.preimage !== 'string' || !/^[0-9a-f]{64}$/i.test(topup.preimage)) {
          return { authenticated: false, paymentId: paymentHash, mode: 'credit', currency: 'sat' }
        }

        const session = storage.getSessionByBearer(topup.sessionToken)
        if (!session || session.closedAt) {
          return { authenticated: false, paymentId: paymentHash, mode: 'credit', currency: 'sat' }
        }

        // Verify top-up preimage
        const computed = createHash('sha256').update(Buffer.from(topup.preimage, 'hex')).digest()
        const expected = Buffer.from(paymentHash, 'hex')
        if (!timingSafeEqual(computed, expected)) {
          return { authenticated: false, paymentId: paymentHash, mode: 'credit', currency: 'sat' }
        }

        // Check deposit cap
        const topupAmount = parseInt(sessionRequest.deposit.amount, 10)
        if (!Number.isSafeInteger(topupAmount) || topupAmount <= 0 || session.depositSats + topupAmount > maxDepositSats ||
            Date.parse(session.expiresAt) <= Date.now() || (price && (price.sats === undefined || session.balanceSats + topupAmount < price.sats))) {
          return { authenticated: false, paymentId: session.sessionId, mode: 'credit', currency: 'sat' }
        }

        // Atomically consume the top-up payment hash and credit the session.
        // A replayed top-up (same challenge+preimage) is rejected because its
        // payment hash is already settled.
        const topupResult = storage.topUpSessionWithSettlement(session.sessionId, topupAmount, paymentHash)
        if (!topupResult) {
          return { authenticated: false, paymentId: session.sessionId, mode: 'credit', currency: 'sat' }
        }
        const { newBalance } = topupResult

        emitEvent({
          type: 'topup',
          sessionId: session.sessionId,
          paymentHash,
          amountSats: topupAmount,
          balanceSats: newBalance,
          timestamp: new Date().toISOString(),
        })

        return {
          authenticated: true,
          paymentId: session.sessionId,
          mode: 'session',
          creditBalance: newBalance,
          settlement: { id: paymentHash, amount: topupAmount },
          currency: 'sat',
        }
      }

      if (payload.action === 'close') {
        const close = payload as SessionClosePayload
        if (typeof close.sessionToken !== 'string' || !close.sessionToken) {
          return { authenticated: false, paymentId: paymentHash, mode: 'credit', currency: 'sat' }
        }

        const session = storage.getSessionByBearer(close.sessionToken)
        if (!session || session.closedAt) {
          return { authenticated: false, paymentId: paymentHash, mode: 'credit', currency: 'sat' }
        }

        // Close first (atomic claim), then refund. A replayed or concurrent
        // close loses the claim and is rejected.
        const closed = await closeAndRefund(session, 'close')
        if (!closed) {
          return { authenticated: false, paymentId: paymentHash, mode: 'credit', currency: 'sat' }
        }

        return {
          authenticated: true,
          paymentId: session.sessionId,
          mode: 'session',
          creditBalance: 0,
          sessionClosed: true,
          currency: 'sat',
          responseHeaders: {
            'X-Session-Closed': 'true',
            'X-Refund-Status': closed.status,
            ...(closed.preimage && { 'X-Refund-Preimage': closed.preimage }),
          },
        }
      }

      return { authenticated: false, paymentId: '', mode: 'session', currency: 'sat' }
    },

    startSweep(): () => void {
      const timer = setInterval(() => { sweepExpired().catch(() => {}) }, pruneIntervalMs)
      timer.unref?.()
      return () => clearInterval(timer)
    },

    sweepExpired,

    getSessionByBearer(token: string): Session | null {
      return storage.getSessionByBearer(token)
    },
  }
}
