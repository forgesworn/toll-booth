// src/booth.ts
import { report } from './core/diagnostics.js'
import { observe } from './core/observe.js'
import type { BoothConfig, EventHandler, PaymentEvent } from './types.js'
import { normalisePricingTable } from './core/payment-rail.js'
import type { PaymentRail } from './core/payment-rail.js'
import type { StorageBackend } from './storage/interface.js'
import type { CreateInvoiceDeps } from './core/create-invoice.js'
import type { InvoiceStatusDeps } from './core/invoice-status.js'
import { createTollBooth } from './core/toll-booth.js'
import { createL402Rail } from './core/l402-rail.js'
import { assertValidRootKey } from './macaroon.js'
import { createX402Rail } from './core/x402-rail.js'
import { createXCashuRail } from './core/xcashu-rail.js'
import { createLnurlcashRail } from './core/lnurlcash-rail.js'
import { createIETFSessionRail } from './core/ietf-session.js'
import { createIETFPaymentRail } from './core/ietf-payment.js'
import { sqliteStorage } from './storage/sqlite.js'
import { StatsCollector } from './stats.js'
import { createHash, randomBytes } from 'node:crypto'
import { REDEEM_LEASE_MS, acquireClaim, assertSecondCredit, creditRedemption } from './core/cashu-redeem.js'
import type { CashuRedeemDeps } from './core/cashu-redeem.js'

import {
  createExpressMiddleware,
  createExpressInvoiceStatusHandler,
  createExpressCreateInvoiceHandler,
  createExpressCashuHandler,
} from './adapters/express.js'
import {
  createWebStandardMiddleware,
  createWebStandardInvoiceStatusHandler,
  createWebStandardCreateInvoiceHandler,
  createWebStandardCashuHandler,
} from './adapters/web-standard.js'

/**
 * Shannon entropy over the raw bytes of a hex-encoded key.
 * Returns true if the key has dangerously low entropy (< 2.0 bits per byte).
 * A 32-byte key from `crypto.randomBytes(32)` typically has ~7.5+ bits/byte.
 */
function hasLowEntropy(hexKey: string): boolean {
  const bytes = Buffer.from(hexKey, 'hex')
  const freq = new Map<number, number>()
  for (const b of bytes) {
    freq.set(b, (freq.get(b) ?? 0) + 1)
  }
  let entropy = 0
  for (const count of freq.values()) {
    const p = count / bytes.length
    entropy -= p * Math.log2(p)
  }
  return entropy < 2.0
}

export type AdapterType = 'express' | 'web-standard'

type Handler<A extends AdapterType> = A extends 'express'
  ? ReturnType<typeof createExpressMiddleware> : ReturnType<typeof createWebStandardMiddleware>

export interface BoothOptions<A extends AdapterType = AdapterType> extends BoothConfig {
  adapter: A
  storage?: StorageBackend
}

/**
 * Encapsulates the middleware, invoice-status handler, create-invoice handler,
 * and optional redemption endpoints with shared internal state.
 *
 * The `adapter` option selects the framework integration:
 * - `'express'` — Express middleware and handlers
 * - `'web-standard'` — Web Standards (Request/Response) handlers
 *
 * ```typescript
 * const booth = new Booth({ adapter: 'express', ...config })
 * app.get('/invoice-status/:paymentHash', booth.invoiceStatusHandler)
 * app.post('/create-invoice', booth.createInvoiceHandler)
 * app.use('/*', booth.middleware)
 * ```
 */
export class Booth<A extends AdapterType = AdapterType> {
  readonly middleware: Handler<A>
  readonly invoiceStatusHandler: Handler<A>
  readonly createInvoiceHandler: Handler<A>
  readonly cashuRedeemHandler?: Handler<A>

  /** Usage totals can persist across restarts with persistStats. */
  readonly stats: StatsCollector

  private readonly storage: StorageBackend
  private readonly engine: ReturnType<typeof createTollBooth>
  private readonly rootKey: string
  private readonly redeemCashu?: (token: string, paymentHash: string) => Promise<number>
  private readonly creditDeps: Omit<CashuRedeemDeps, 'redeem'>
  private readonly pruneTimer?: ReturnType<typeof setInterval>
  private readonly stopSessionSweep?: () => void
  private closed = false

  constructor(config: BoothOptions<A> & EventHandler) {
    if (config.ietfSession && !config.ietfPayment) throw new Error('ietfSession requires ietfPayment')
    if (config.ietfSession && !config.backend?.sendPayment) throw new Error('ietfSession requires backend.sendPayment()')
    // Checked before storage opens, so a refused config leaves no database behind.
    if (config.xcashu && typeof config.xcashu.onProofsReceived !== 'function') {
      throw new Error('xcashu requires onProofsReceived to keep the received proofs')
    }
    if (config.lnurlcash && typeof config.lnurlcash.onNoteReceived !== 'function') {
      throw new Error('lnurlcash requires onNoteReceived to keep the received notes')
    }
    if (!config.backend && !config.redeemCashu && !config.x402 && !config.xcashu && !config.lnurlcash) {
      throw new Error('At least one payment method required: provide a Lightning backend, redeemCashu callback, x402 config, xcashu config, or lnurlcash config')
    }

    // Auto-generate only when no key is given at all. A supplied key,
    // including an empty string from an unset ROOT_KEY= line, is validated.
    let rootKeyInput: string
    if (config.rootKey !== undefined) {
      rootKeyInput = config.rootKey
    } else {
      rootKeyInput = randomBytes(32).toString('hex')
      console.warn(
        '[toll-booth] WARNING: rootKey not provided; auto-generated a random key. ' +
        'All macaroons will be invalidated on restart. Set ROOT_KEY for production use.',
      )
    }
    assertValidRootKey(rootKeyInput)
    this.rootKey = rootKeyInput.toLowerCase()

    // Warn on trivially weak keys
    if (hasLowEntropy(this.rootKey)) {
      console.warn(
        '[toll-booth] WARNING: rootKey has very low entropy. ' +
        'Use a cryptographically random key for production.',
      )
    }

    if (config.storage && config.dbPath) {
      throw new Error('Provide either storage or dbPath, not both')
    }
    this.storage = config.storage ?? sqliteStorage({ path: config.dbPath ?? './toll-booth.db' })
    if (config.persistStats && !this.storage.usageStore) throw new Error('persistStats requires storage with a usageStore')
    assertSecondCredit(config.creditBothPayments, this.storage)
    this.stats = new StatsCollector(config.persistStats ? this.storage.usageStore : undefined)

    const defaultAmount = config.defaultInvoiceAmount ?? 1000

    // Wire stats collection while preserving user-provided callbacks
    const userOnPayment = config.onPayment
    const userOnRequest = config.onRequest
    const userOnChallenge = config.onChallenge
    const stats = this.stats

    const onPayment = (event: PaymentEvent) => {
      observe(e => stats.recordPayment(e), event)
      observe(userOnPayment, event)
    }
    this.creditDeps = {
      backend: config.backend, creditBothPayments: config.creditBothPayments, storage: this.storage,
      onSettled: ({ paymentHash, credited }) => onPayment({
        timestamp: new Date().toISOString(), paymentHash, amount: credited,
        amountSats: credited, currency: 'sat', rail: 'cashu',
      }),
    }

    const normalisedPricing = normalisePricingTable(config.pricing)

    // Build payment rails array
    const rails: PaymentRail[] = []

    if (config.backend || config.redeemCashu) {
      rails.push(createL402Rail({ rootKey: this.rootKey, storage: this.storage, defaultAmount, backend: config.backend, serviceName: config.serviceName, creditBothPayments: config.creditBothPayments }))
    }

    if (config.x402) {
      rails.push(createX402Rail({ ...config.x402, storage: this.storage }))
    }

    if (config.xcashu) {
      rails.push(createXCashuRail(config.xcashu, this.storage))
    }

    if (config.lnurlcash) {
      rails.push(createLnurlcashRail(config.lnurlcash, this.storage))
    }

    let sessionRail: ReturnType<typeof createIETFSessionRail> | undefined
    if (config.ietfPayment) {
      if (!config.backend) {
        throw new Error('IETF Payment rail requires a Lightning backend for invoice creation')
      }
      // Derive HMAC secret from rootKey if not explicitly provided.
      // SHA256("toll-booth-ietf-hmac-v1" || rootKey) for domain separation.
      const hmacSecret = config.ietfPayment.hmacSecret ?? createHash('sha256')
        .update(`toll-booth-ietf-hmac-v1${this.rootKey}`)
        .digest('hex')
      const shared = {
        hmacSecret,
        realm: config.ietfPayment.realm,
        header: config.ietfPayment.header,
        backend: config.backend,
        storage: this.storage,
        description: config.ietfPayment.description,
        serviceName: config.serviceName,
      }
      rails.push(createIETFPaymentRail({ ...shared, challengeExpirySecs: config.ietfPayment.challengeExpirySecs }))
      if (config.ietfSession) {
        sessionRail = createIETFSessionRail({
          ...shared, session: config.ietfSession,
          onSessionEvent(event) {
            if (event.refundStatus === 'settled') observe(amount => stats.recordRefund('ietf-session', amount), event.amountSats ?? 0)
            observe(config.onSessionEvent, event)
          },
        })
        rails.push(sessionRail)
      }
    }

    this.engine = createTollBooth({
      backend: config.backend,
      storage: this.storage,
      pricing: config.pricing,
      normalisedPricing,
      upstream: config.upstream,
      defaultInvoiceAmount: defaultAmount,
      rootKey: this.rootKey,
      freeTier: config.freeTier,
      strictPricing: config.strictPricing,
      discovery: config.discovery,
      openApi: config.openApi,
      receipts: config.receipts,
      resolvePrice: config.resolvePrice,
      measureCost: config.measureCost,
      creditTiers: config.creditTiers,
      invoiceRateLimit: config.invoiceRateLimit,
      serviceName: config.serviceName,
      description: config.description,
      blockedCountries: config.blockedCountries,
      countryHeader: config.countryHeader,
      rails,
      onPayment,
      onAdjustment: ({ rail, currency, endpoint, delta }) => stats.recordAdjustment(rail, currency, endpoint, delta),
      onRequest: (event) => {
        observe(e => stats.recordRequest(e), event)
        return userOnRequest?.(event)
      },
      onChallenge: (event) => {
        stats.recordChallenge(event)
        return userOnChallenge?.(event)
      },
    })

    const createInvoiceDeps: CreateInvoiceDeps = {
      backend: config.backend,
      storage: this.storage,
      rootKey: this.rootKey,
      tiers: config.creditTiers ?? [],
      defaultAmount,
      maxPendingPerIp: config.invoiceRateLimit?.maxPendingPerIp,
      serviceName: config.serviceName,
    }

    const invoiceStatusDeps: InvoiceStatusDeps = {
      backend: config.backend,
      storage: this.storage,
      tiers: config.creditTiers,
      cashuEnabled: !!config.redeemCashu,
    }

    const upstream = config.upstream.replace(/\/$/, '')

    const adapterConfig = {
      engine: this.engine,
      forwardBearer: config.ietfPayment?.header === 'Payment-Authorization' && config.ietfPayment.forwardBearer === true,
      upstream,
      trustProxy: config.trustProxy,
      trustedProxies: config.trustedProxies,
      getClientIp: config.getClientIp,
      responseHeaders: config.responseHeaders,
      upstreamTimeout: config.upstreamTimeout,
    }

    const cashuRedeemDeps = config.redeemCashu
      ? { ...this.creditDeps, redeem: config.redeemCashu }
      : undefined

    // Keep handler inference tied to the adapter chosen at construction.
    const factories = config.adapter === 'express'
      ? { middleware: createExpressMiddleware, status: createExpressInvoiceStatusHandler,
          invoice: createExpressCreateInvoiceHandler, cashu: createExpressCashuHandler }
      : { middleware: createWebStandardMiddleware, status: createWebStandardInvoiceStatusHandler,
          invoice: createWebStandardCreateInvoiceHandler, cashu: createWebStandardCashuHandler }
    this.middleware = factories.middleware(adapterConfig) as Handler<A>
    this.invoiceStatusHandler = factories.status(invoiceStatusDeps) as Handler<A>
    this.createInvoiceHandler = factories.invoice({
      deps: createInvoiceDeps, trustProxy: config.trustProxy,
      trustedProxies: config.trustedProxies, getClientIp: config.getClientIp,
    }) as Handler<A>
    if (cashuRedeemDeps) {
      this.redeemCashu = config.redeemCashu
      this.cashuRedeemHandler = factories.cashu(cashuRedeemDeps) as Handler<A>
    }

    this.stopSessionSweep = sessionRail?.startSweep()

    // Invoice expiry pruning
    const maxAge = config.invoiceMaxAgeMs ?? 86_400_000 // 24 hours
    if (maxAge > 0) {
      const timer = setInterval(() => {
        // In this order, an unresolved Cashu claim takes its invoice with it. An invoice left
        // without its claim would be offered for payment again.
        this.storage.pruneStaleRecords(maxAge)
        this.storage.pruneExpiredInvoices(maxAge)
      }, 3_600_000) // every hour
      timer.unref()
      this.pruneTimer = timer
    }

    // Auto-recover any pending Cashu claims from a previous crash
    if (this.redeemCashu) {
      const fn = this.redeemCashu
      this.recoverPendingClaims(fn).catch(() => report('cashuRecovery'))
    }
  }

  /** Review unfinished upstream requests. No payment is retried. */
  pendingPayments() { return this.engine.pendingPayments() }

  /** Resolve a pending debit once, using the confirmed cost in its original unit. */
  resolvePayment(id: string, actualCost: number) { return this.engine.resolvePayment(id, actualCost) }

  /** Reset free-tier counters for all IPs. */
  resetFreeTier(): void {
    this.engine.freeTier?.reset()
  }

  /**
   * Recover Cashu redemptions that were claimed but never settled (crash recovery).
   * Automatically called on startup when Cashu is enabled. Can also be called
   * manually. This requires an idempotent `redeemCashu` implementation keyed by
   * `paymentHash`. For each pending claim, retries the redeem call:
   * - If recovery lease is acquired: attempts redeem
   * - On success: settles with the credited amount
   * - On failure: leaves the claim pending for the next recovery attempt
   *
   * Returns the number of successfully recovered claims.
   */
  async recoverPendingClaims(
    redeemFn: (token: string, paymentHash: string) => Promise<number>,
  ): Promise<number> {
    const claims = this.storage.pendingClaims()
    let recovered = 0
    const renewIntervalMs = Math.max(1_000, Math.floor(REDEEM_LEASE_MS / 2))
    for (const claim of claims) {
      if (this.closed) break

      // Respect active leases so startup recovery does not race in-flight requests
      // (or another process already handling this claim).
      const leasedClaim = acquireClaim(this.creditDeps, claim.paymentHash)
      if (!leasedClaim) continue

      const timer = setInterval(() => {
        if (this.closed) { clearInterval(timer); return }
        this.storage.extendRecoveryLease(leasedClaim.paymentHash, REDEEM_LEASE_MS)
      }, renewIntervalMs)

      try {
        const credited = await redeemFn(leasedClaim.token, leasedClaim.paymentHash)
        // Guard against overpayment (same check as handleCashuRedeem)
        const invoice = this.storage.getInvoice(leasedClaim.paymentHash)
        if (!Number.isSafeInteger(credited) || credited < 0) continue
        if (invoice?.amountSats !== undefined && credited > invoice.amountSats) {
          report('cashuOverpayment')
          continue
        }
        if (creditRedemption(this.creditDeps, leasedClaim, invoice?.bolt11, credited).added) recovered++
      } catch {
        // Transient failure (network, mint outage) — leave claim pending
        // for the next recovery attempt. Do NOT settle with 0.
      } finally {
        clearInterval(timer)
      }
    }
    return recovered
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.stopSessionSweep?.()
    if (this.pruneTimer) clearInterval(this.pruneTimer)
    this.storage.close()
  }
}
