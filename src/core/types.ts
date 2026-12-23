// src/core/types.ts
import { createHmac, randomBytes } from 'node:crypto'
import type { LightningBackend, CreditTier, PaymentEvent, RequestEvent, ChallengeEvent } from '../types.js'
import type { StorageBackend, StoredInvoice } from '../storage/interface.js'
import type { PaymentRail, PriceInfo, PricingEntry } from './payment-rail.js'

/** Matches a valid 64-char lowercase hex payment hash. */
export const PAYMENT_HASH_RE = /^[0-9a-f]{64}$/

/** Random per-process key for {@link hashIp} when no key is supplied. */
let processIpHashKey: Uint8Array | undefined

/**
 * Derive the {@link hashIp} key from a deployment's root key, so IP hashes
 * are stable across restarts (pending-invoice limits keep working with
 * persistent storage) but cannot be computed without the root key.
 */
export function deriveIpHashKey(rootKey: string): Buffer {
  return createHmac('sha256', rootKey).update('toll-booth-ip-hash-v1').digest()
}

/**
 * Keyed one-way hash of an IP address, rotated daily.
 *
 * Rate limiting still works (the same IP gives the same hash within a UTC
 * day), but the raw IP cannot be recovered from storage: the hash is an
 * HMAC under a secret key, so the IPv4 space cannot be brute-forced
 * without it. When no key is given a random per-process key is used.
 */
export function hashIp(ip: string, key: Uint8Array = (processIpHashKey ??= randomBytes(32))): string {
  const day = new Date().toISOString().slice(0, 10)
  return createHmac('sha256', key).update(`${day}:${ip}`).digest('hex').slice(0, 32)
}

export interface TollBoothRequest {
  method: string
  path: string
  headers: Record<string, string | undefined>
  ip: string
  body?: ReadableStream | null
  tier?: string
}

export type TollBoothResult =
  | {
    action: 'proxy'
    upstream: string
    headers: Record<string, string>
    paymentHash?: string
    estimatedCost?: number
    creditBalance?: number
    freeRemaining?: number
    tier?: string
    /** Identifies this request's cost estimate; pass it to `engine.reconcile`. Set for credit-mode payments only. */
    reconcileId?: string
    /** Opaque public reference. Receipt access also requires the client's separate token. */
    receiptId?: string
  }
  | { action: 'challenge'; status: 400 | 401 | 402 | 429; headers: Record<string, string>; body: Record<string, unknown> }
  | { action: 'respond'; status: 200; headers: Record<string, string>; body: Record<string, unknown> }
  | { action: 'pass'; upstream: string; headers: Record<string, string> }
  | { action: 'blocked'; status: 403; body: Record<string, unknown> }

export interface ReconcileResult {
  adjusted: boolean
  newBalance: number
  delta: number
}

export interface PricingOptions {
  /** Serve GET /.well-known/toll-booth without issuing an invoice. */
  discovery?: boolean
  /** Serve a public OpenAPI 3.1 document at /openapi.json with operation prices from this booth. */
  openApi?: { openapi: string; paths: Record<string, unknown>; [field: string]: unknown }
  /** Journal each debit and serve authenticated, read-only receipts. */
  receipts?: boolean
  /** Compute a quote from the configured tier and non-payment headers. */
  resolvePrice?: (input: {
    path: string; method: string; tier?: string; price: PriceInfo; headers: Headers
  }) => PriceInfo | number | Promise<PriceInfo | number>
  /** Meter trusted upstream results for credit payments. Undefined keeps the estimate. */
  measureCost?: (input: ResponseMetrics & {
    path: string; tier?: string; estimate: number; currency: import('./payment-rail.js').Currency
  }) => number | undefined
}

export interface ResponseMetrics {
  headers: Headers
  status: number
  elapsedMs: number
  bytes?: number
}

export interface TollBoothCoreConfig extends PricingOptions {
  /** Lightning backend. Optional when Cashu-only mode is used. */
  backend?: LightningBackend
  storage: StorageBackend
  pricing: Record<string, PricingEntry>
  upstream: string
  defaultInvoiceAmount?: number
  strictPricing?: boolean
  rootKey: string
  freeTier?: { requestsPerDay: number } | { creditsPerDay: number }
  creditTiers?: CreditTier[]
  /**
   * Pending-invoice rate limit per client IP. When set, the engine will
   * return 429 instead of issuing a fresh 402 + invoice once the same
   * IP has this many unsettled invoices on file. Also applied by
   * handleCreateInvoice for explicit POST /create-invoice calls.
   */
  invoiceRateLimit?: { maxPendingPerIp: number }
  rails?: PaymentRail[]
  /** As on `Booth`, for the default L402 rail. If you pass `rails`, set it on `createL402Rail()`. */
  creditBothPayments?: boolean
  normalisedPricing?: Record<string, PriceInfo>
  /** Human-readable service name for invoice descriptions. Defaults to 'toll-booth'. */
  serviceName?: string
  /** Service description for 402 response bodies. */
  description?: string
  /** ISO 3166-1 alpha-2 country codes to block. Requests from these countries receive 403. */
  blockedCountries?: readonly string[]
  /** HTTP header containing the country code. Set by reverse proxy/CDN. Default: 'CF-IPCountry'. */
  countryHeader?: string
  onPayment?: (event: PaymentEvent) => void
  onRequest?: (event: RequestEvent) => void
  onAdjustment?: (event: { rail: string; currency: import('./payment-rail.js').Currency; endpoint: string; delta: number }) => void
  onChallenge?: (event: ChallengeEvent) => void
}

export interface CreateInvoiceRequest {
  amountSats?: number
  caveats?: string[]
  /** Injected by adapter; not client-settable. Used for invoice rate limiting. */
  clientIp?: string
}

export interface CreateInvoiceResult {
  success: boolean
  error?: string
  /** HTTP status code hint for the adapter. Defaults to 400 on error. */
  status?: number
  tiers?: CreditTier[]
  data?: {
    bolt11: string
    paymentHash: string
    paymentUrl: string
    amountSats: number
    creditSats: number
    macaroon: string
    qrSvg: string
  }
}

export interface InvoiceStatusResult {
  found: boolean
  paid: boolean
  /** The Lightning lookup failed, so `paid: false` may be wrong. */
  checkFailed?: boolean
  /** A Cashu token was submitted and may still settle this unpaid invoice. */
  cashuPending?: boolean
  preimage?: string
  tokenSuffix?: string
  invoice?: StoredInvoice
}

export interface CashuRedeemRequest {
  token: string
  paymentHash: string
  statusToken: string
}

export type CashuRedeemResult =
  | { success: true; credited: number; tokenSuffix: string }
  | { success: false; state: 'pending'; retryAfterMs: number }
  | { success: false; error: string; status: 400 | 500 }
