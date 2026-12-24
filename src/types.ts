/**
 * Core type definitions for toll-booth.
 *
 * toll-booth is a generic L402 Lightning payment middleware for gating
 * any HTTP API behind a Lightning Network paywall.
 */

/**
 * A Lightning invoice returned from a backend after creation.
 */
export interface Invoice {
  /** The BOLT 11 payment request string. */
  bolt11: string
  /** The payment hash that identifies this invoice. */
  paymentHash: string
}

/**
 * The current status of a Lightning invoice.
 */
export interface InvoiceStatus {
  /** Whether the invoice has been paid. */
  paid: boolean
  /** The payment preimage, present only if the invoice has been paid. */
  preimage?: string
  /**
   * The backend has no record of this invoice. For one the booth issued, that
   * means the lookup reached the wrong place, not that the payer has not paid.
   */
  notFound?: boolean
}

/**
 * Abstraction over a Lightning node backend.
 *
 * Implement this interface to add support for a new Lightning node type
 * (e.g. phoenixd, LND, CLN).
 */
export interface LightningBackend {
  /** Optional read-only probe. Without it, health checks look up a random invoice. */
  healthCheck?(): Promise<boolean>

  /**
   * Create a new Lightning invoice for the given amount.
   * @param amountSats - Amount in satoshis.
   * @param memo - Optional human-readable invoice description.
   * @returns The created invoice.
   */
  createInvoice(amountSats: number, memo?: string): Promise<Invoice>

  /**
   * Check the payment status of an existing invoice. Return `paid: false` for an
   * unpaid invoice, adding `notFound: true` if the node does not know it. Throw if
   * the node could not answer. The payer is warned in both of those cases, instead
   * of being told they have not paid.
   * @param paymentHash - The payment hash of the invoice to check.
   * @returns The current invoice status.
   */
  checkInvoice(paymentHash: string): Promise<InvoiceStatus>

  /**
   * Pay a Lightning invoice (outbound payment).
   * Required for session intent refunds — not all deployments need this.
   * Backends that don't support outbound payments should throw.
   * @param bolt11 - The BOLT11 invoice to pay.
   * @returns The payment preimage proving payment was made.
   */
  sendPayment?(bolt11: string): Promise<{ preimage: string }>
}

import type { PricingOptions } from './core/types.js'
import type { Proof } from '@cashu/cashu-ts'
import type { Currency, PricingEntry } from './core/payment-rail.js'
import type { X402RailConfig } from './core/x402-types.js'

/**
 * Pricing table mapping route patterns to amounts.
 *
 * Keys are route patterns (e.g. `"/route"`). Values are either a number
 * (satoshis, backward-compatible) or a PriceInfo object for dual-currency
 * pricing (e.g. `{ sats: 10, usd: 1 }`).
 */
export type PricingTable = Record<string, PricingEntry>

/**
 * A credit tier offering volume discounts.
 *
 * The `amountSats` is what the user pays; `creditSats` is what they receive.
 * When `creditSats > amountSats`, the difference is the volume discount.
 */
export interface CreditTier {
  /** Amount the user pays in satoshis. */
  amountSats: number
  /** Credits received in satoshis (may exceed amountSats for volume discounts). */
  creditSats: number
  /** Human-readable label for this tier. */
  label: string
  /** x402 tier amount in cents (USD). */
  amountUsd?: number
  /** x402 tier credit in cents (USD). */
  creditUsd?: number
  /** What the agent gets for this tier, e.g. "1 request", "10 minutes access". */
  yields?: string
}

/**
 * Configuration for the xcashu (NUT-24) payment rail.
 */
export interface XCashuConfig {
  /** Temporary compatibility with clients that only read the original JSON creqA. */
  legacyJson?: boolean
  /** Accepted Cashu mint URLs (1+) */
  mints: string[]
  /** Currency unit, default 'sat' */
  unit?: Currency
  /**
   * Required. Called after each successful token swap with the server-side
   * proofs, which are the only copy of the payment: persist, melt or forward
   * them. The rail does not await it; a thrown error or rejection is logged.
   */
  onProofsReceived: (proofs: Proof[], mintUrl: string, amount: number) => void | Promise<void>
}

/**
 * A bearer note this booth has taken as payment. `url` is the note as it
 * stands after settlement: a fresh secret only this booth holds.
 */
export interface ReceivedNote {
  /** The settled note, ready to hold, melt or forward. */
  url: string
  /** The note's spend secret (32 bytes hex). */
  k1: string
  /** What the mint says the note is worth, in millisats. */
  amountMsat: number
  /** The mint that issued it, e.g. `mint.example.com`. */
  host: string
}

/**
 * Configuration for the lnurlcash (LUD-25) payment rail.
 */
export interface LnurlcashRailConfig {
  /**
   * Accepted mints (1+). Each entry is a host (`mint.example.com`,
   * `127.0.0.1:8899`) or any URL on that host; both are normalised to the
   * host, and a note is only accepted when it was issued by one of them.
   */
  mints: string[]
  /** Currency unit. Notes are sat-denominated; 'sat' is the only value. */
  unit?: 'sat'
  /**
   * Require the note URL to carry a certificate (`c`, or the older `sig`)
   * that verifies against the mint's advertised pubkey under the rule for
   * its shape, and the replacement note to come back certified. Off by
   * default: a mint with no funding source of its own issues unsigned
   * notes, and the rotate is the check that matters.
   */
  requireSignature?: boolean
  /** Timeout for calls to the mint, in milliseconds. Default: 10000. */
  timeoutMs?: number
  /**
   * Called after a note has been settled, with the replacement note this
   * booth now owns. Required: the replacement secret exists only in memory,
   * so this is the only copy of the payment. Fire-and-forget: the rail does
   * NOT await this callback; a thrown error or rejection is logged.
   * Use it to melt, persist or forward the note.
   *
   * Also called when a rotate landed, or may have landed, but settlement
   * could not be confirmed (no signature, or the answer was lost). Access
   * is refused in that case, but the replacement secret is only held here,
   * so it is handed over for the operator to reconcile rather than dropped.
   * Such a note may turn out to be unspendable.
   */
  onNoteReceived: (note: ReceivedNote) => void | Promise<void>
}

/**
 * Configuration for the IETF Payment authentication rail.
 * Implements draft-httpauth-payment-01 with Lightning charge intent.
 */
export interface IETFPaymentConfig {
  /** Use a separate payment field when Authorization is already in use. */
  header?: 'Payment-Authorization'
  /** Pass the caller's Bearer authorisation to the configured upstream. Default false. */
  forwardBearer?: boolean
  /** Protection space (e.g. 'api.example.com'). Used in WWW-Authenticate realm. */
  realm: string
  /** 64-char hex HMAC secret for stateless challenge binding. Auto-derived from rootKey if omitted. */
  hmacSecret?: string
  /** Challenge expiry in seconds. Default: 900 (15 minutes). */
  challengeExpirySecs?: number
  /** Human-readable service description for challenges. */
  description?: string
}

/**
 * Configuration for the IETF Payment session intent.
 * Enables deposit/bearer/top-up/close lifecycle for streaming payments.
 * Requires a Lightning backend that supports `sendPayment()` for refunds.
 */
export interface SessionConfig {
  /** Purchase more than a single request when opening or topping up. */
  depositSats?: number
  /** Maximum session duration in milliseconds. Default: 86,400,000 (24 hours). */
  maxSessionDurationMs?: number
  /** Maximum deposit amount in satoshis. Default: 100,000. */
  maxDepositSats?: number
  /** Interval for sweeping expired sessions in milliseconds. Default: 3,600,000 (1 hour). */
  sessionPruneIntervalMs?: number
  /** Balance threshold (sats) below which NeedTopUp events are emitted. Default: 10% of deposit. */
  needTopUpThresholdSats?: number
}

/**
 * Configuration for a toll-booth instance.
 */
export interface BoothConfig extends PricingOptions {
  /** Persist aggregate paid usage by rail and currency in the configured storage. */
  persistStats?: boolean

  /**
   * The Lightning backend to use for invoice creation and status checks.
   * Optional when using Cashu-only mode (`redeemCashu` provided without a backend).
   */
  backend?: LightningBackend

  /**
   * Pricing table mapping route patterns to amounts in satoshis.
   * Routes not listed here use `defaultInvoiceAmount` if set.
   */
  pricing: PricingTable

  /** The upstream URL to proxy authorised requests to. */
  upstream: string

  /**
   * Optional free-tier configuration. Requests matching these criteria
   * bypass the payment requirement.
   */
  freeTier?: { requestsPerDay: number } | { creditsPerDay: number }

  /**
   * Default invoice amount in satoshis. Controls how many credits are
   * minted per invoice, and is also used as the route cost when
   * `strictPricing` challenges an unpriced route.
   */
  defaultInvoiceAmount?: number

  /**
   * When true, unpriced routes are challenged (402) using `defaultInvoiceAmount`
   * as the cost, instead of being passed through for free. This prevents
   * mount-prefix mismatches or typos from silently bypassing billing.
   */
  strictPricing?: boolean

  /**
   * Root key used for macaroon generation and verification, as a
   * hex-encoded 32-byte string.
   * If omitted, a random key is generated at startup (not recommended for
   * production use, as tokens will be invalidated on restart).
   */
  rootKey?: string

  /**
   * Path to the SQLite database file used for invoice persistence.
   * Defaults to `./toll-booth.db` in the current working directory.
   */
  dbPath?: string

  /**
   * Trust reverse-proxy headers (`X-Forwarded-For` / `X-Real-IP`) for client IP.
   * Keep disabled unless behind a trusted reverse proxy. XFF is resolved
   * right-to-left (the entry appended by the closest proxy), so
   * client-prepended entries cannot spoof the resolved IP.
   */
  trustProxy?: boolean

  /**
   * IPs or IPv4 CIDRs of trusted proxy hops (e.g. `['10.0.0.0/8']`).
   * When set, these hops are skipped during right-to-left XFF resolution
   * so multi-proxy chains still resolve to the real client.
   */
  trustedProxies?: string[]

  /**
   * Custom callback to resolve the client IP for adapters that cannot infer
   * it directly (for example Deno, Bun, or Cloudflare Workers).
   * The callback receives the adapter-specific request object.
   */
  getClientIp?: (request: unknown) => string

  /**
   * Extra headers to include on every response (e.g. `{ 'X-Coverage': 'GB' }`).
   * Replaces the previously hardcoded `X-Coverage: GB` header.
   */
  responseHeaders?: Record<string, string>

  /**
   * Credit tiers with optional volume discounts.
   * Used by the payment page tier selector and the `/create-invoice` endpoint.
   */
  creditTiers?: CreditTier[]

  /**
   * Redeem a Cashu token as payment.
   * Returns the credited amount in satoshis. Implementations should be
   * idempotent for the same `paymentHash` if you rely on retry/recovery.
   * When provided, the payment page shows a Cashu option.
   */
  redeemCashu?: (token: string, paymentHash: string) => Promise<number>

  /**
   * Credit both payments when a payer pays one invoice with Cashu and with Lightning. Default
   * `false`: only the first is credited. Set it only if `redeemCashu` never pays the booth's own
   * invoice, for example by melting the token into it. If it does, every such payment could be
   * credited twice. Custom storage must implement `settleSecondCredit()`.
   */
  creditBothPayments?: boolean

  /** x402 stablecoin payment rail configuration. */
  x402?: X402RailConfig

  /**
   * xcashu (NUT-24) config — accept Cashu ecash via X-Cashu header.
   * Proofs are swapped at the configured mint(s) using cashu-ts.
   */
  xcashu?: XCashuConfig

  /**
   * lnurlcash (LUD-25) config: accept a bearer note URL via the
   * `X-LNURLcash` header. The note is settled with one rotate at the mint,
   * which is both the double-spend check and the transfer of ownership.
   */
  lnurlcash?: LnurlcashRailConfig

  /**
   * IETF Payment authentication rail (draft-httpauth-payment-01).
   * Adds `WWW-Authenticate: Payment` challenges alongside L402.
   * Requires a Lightning backend for invoice creation.
   */
  ietfPayment?: IETFPaymentConfig

  /**
   * IETF Payment session intent configuration.
   * Enables deposit/bearer/top-up/close for streaming payments.
   * Requires `ietfPayment` and a Lightning backend with `sendPayment()`.
   */
  ietfSession?: SessionConfig

  /**
   * Human-readable service name used in Lightning invoice descriptions.
   * Defaults to `'toll-booth'`. Example: `'satgate'` produces invoices
   * like `"satgate: 1000 sats credit"`.
   */
  serviceName?: string

  /**
   * Service description shown in 402 response bodies.
   * Only included when `serviceName` is also set.
   */
  description?: string

  /**
   * Timeout in milliseconds for upstream proxy requests.
   * Defaults to 30000 (30 seconds).
   */
  upstreamTimeout?: number

  /**
   * Maximum age of stored invoices in milliseconds. Invoices older than
   * this are periodically pruned. Set to 0 to disable pruning.
   * Default: 86400000 (24 hours).
   */
  invoiceMaxAgeMs?: number

  /**
   * Rate limit for invoice creation. When configured, limits the number of
   * pending (unpaid) invoices per client IP.
   */
  invoiceRateLimit?: { maxPendingPerIp: number }

  /**
   * Optional list of ISO 3166-1 alpha-2 country codes to block.
   * Requests from these countries receive 403 Forbidden.
   * Country is determined from the header specified by `countryHeader`.
   * If not set, no geo-blocking is applied.
   *
   * @example blockedCountries: OFAC_SANCTIONED
   * @example blockedCountries: [...OFAC_SANCTIONED, 'BY']
   */
  blockedCountries?: readonly string[]

  /**
   * HTTP header containing the ISO 3166-1 alpha-2 country code.
   * Typically set by a reverse proxy or CDN (e.g. Cloudflare, nginx GeoIP2).
   * Default: 'CF-IPCountry'.
   */
  countryHeader?: string
}

/**
 * A record of a payment event stored for audit and idempotency purposes.
 */
export interface PaymentEvent {
  /** Amount in native units (sats or US cents). */
  amount?: number
  timestamp: string
  /** With `creditBothPayments`, one invoice can send two events. `rail` tells them apart. */
  paymentHash: string
  amountSats: number
  currency?: Currency  // 'sat' | 'usd', defaults to 'sat'
  rail?: string        // 'l402' | 'x402' | custom
}

/**
 * A record of an incoming HTTP request, used for analytics and
 * free-tier tracking.
 */
export interface RequestEvent {
  /** Amount in native units (sats or US cents). */
  amount?: number
  timestamp: string
  endpoint: string
  rail?: string
  satsDeducted: number
  remainingBalance: number
  latencyMs: number
  authenticated: boolean
  currency?: Currency
  tier?: string
}

/**
 * A record of a 402 challenge issued to a client.
 */
export interface ChallengeEvent {
  timestamp: string
  endpoint: string
  amountSats: number
}

/**
 * Optional event handlers for observing toll-booth lifecycle events.
 */
export type EventHandler = {
  onSessionEvent?: (event: import('./core/ietf-session.js').SessionEvent) => void
  onPayment?: (event: PaymentEvent) => void
  onRequest?: (event: RequestEvent) => void
  onChallenge?: (event: ChallengeEvent) => void
}
