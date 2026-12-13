// src/stats.ts
import type { Currency } from './core/payment-rail.js'
import type { PaymentEvent, RequestEvent, ChallengeEvent } from './types.js'

export interface UsageTotal {
  rail: string
  currency: Currency
  payments: number
  credited: number
  requests: number
  consumed: number
  refunded: number
}

/** Operator-owned aggregate counters. No paths, credentials or client identifiers. */
export interface UsageStore {
  add(delta: UsageTotal): void
  totals(): UsageTotal[]
}

function empty(rail: string, currency: Currency): UsageTotal {
  return { rail, currency, payments: 0, credited: 0, requests: 0, consumed: 0, refunded: 0 }
}

/** Maximum number of distinct endpoint paths tracked in stats. */
const MAX_TRACKED_ENDPOINTS = 1000

/**
 * Aggregate statistics snapshot from a toll-booth instance.
 *
 * The legacy counters are process-local. Only usage totals support persistence.
 */
export interface BoothStats {
  /** ISO 8601 timestamp when the booth started. */
  upSince: string

  requests: {
    /** Total requests handled (authenticated + free tier). */
    total: number
    /** Requests authenticated with a valid L402 token. */
    authenticated: number
    /** Requests served under the free tier allowance. */
    freeTier: number
    /** 402 challenges issued (invoices created). */
    challenged: number
  }

  revenue: {
    /** Lightning invoices settled via L402 preimage. */
    invoicesPaid: number
    /** Payments made via Cashu token redemption. */
    cashuRedemptions: number
    /** Total satoshis credited to balances. */
    totalCredited: number
    /** Total satoshis consumed by requests. */
    totalConsumed: number
  }

  /** Paid usage in sats or US cents, including prior runs when persistence is enabled. */
  usage: UsageTotal[]

  /** Per-endpoint breakdown of usage. */
  endpoints: Record<string, { requests: number; satsConsumed: number }>
}

/**
 * Lightweight in-memory statistics collector for toll-booth.
 *
 * Aggregates request, payment, and challenge events into counters
 * with no personally identifiable information. Resets on process restart.
 */
export class StatsCollector {
  private readonly upSince: string
  private requests = { total: 0, authenticated: 0, freeTier: 0, challenged: 0 }
  private revenue = {
    invoicesPaid: 0,
    cashuRedemptions: 0,
    totalCredited: 0,
    totalConsumed: 0,
  }
  private endpoints = new Map<string, { requests: number; satsConsumed: number }>()

  private readonly usage = new Map<string, UsageTotal>()

  constructor(private readonly store?: UsageStore) {
    this.upSince = new Date().toISOString()
  }

  private add(delta: UsageTotal): void {
    if (this.store) return this.store.add(delta)
    const key = delta.currency + ':' + delta.rail
    const total = this.usage.get(key) ?? empty(delta.rail, delta.currency)
    for (const field of ['payments', 'credited', 'requests', 'consumed', 'refunded'] as const) {
      total[field] += delta[field]
    }
    this.usage.set(key, total)
  }

  /** Record a proxied request (authenticated or free tier). */
  recordRequest(event: RequestEvent): void {
    this.requests.total++
    if (event.authenticated) {
      this.requests.authenticated++
    } else {
      this.requests.freeTier++
    }

    const currency = event.currency ?? 'sat'
    const amount = event.authenticated ? (event.amount ?? event.satsDeducted) : 0
    const sats = currency === 'sat' ? amount : 0
    // Truncate endpoint path to prevent unbounded key growth from crafted URLs
    const endpoint = event.endpoint.length > 256 ? event.endpoint.slice(0, 256) : event.endpoint
    const existing = this.endpoints.get(endpoint)
    if (existing) {
      existing.requests++
      existing.satsConsumed += sats
    } else if (this.endpoints.size < MAX_TRACKED_ENDPOINTS) {
      this.endpoints.set(endpoint, { requests: 1, satsConsumed: sats })
    }

    this.revenue.totalConsumed += sats
    if (event.authenticated) {
      this.add({ ...empty(event.rail ?? 'l402', currency), requests: 1, consumed: amount })
    }
  }

  recordAdjustment(rail: string, currency: Currency, endpoint: string, delta: number): void {
    if (currency === 'sat') {
      this.revenue.totalConsumed += delta
      const totals = this.endpoints.get(endpoint.slice(0, 256))
      if (totals) totals.satsConsumed += delta
    }
    this.add({ ...empty(rail, currency), consumed: delta })
  }

  recordRefund(rail: string, amountSats: number): void {
    this.add({ ...empty(rail, 'sat'), refunded: amountSats })
  }

  /** Count a new settlement once in its own payment unit. */
  recordPayment(event: PaymentEvent): void {
    const rail = event.rail ?? 'l402'
    const currency = event.currency ?? 'sat'
    const credited = event.amount ?? event.amountSats
    if (rail === 'cashu') this.revenue.cashuRedemptions++
    if (currency === 'sat') {
      if (['l402', 'ietf-payment', 'ietf-session'].includes(rail)) this.revenue.invoicesPaid++
      this.revenue.totalCredited += credited
    }
    this.add({ ...empty(rail, currency), payments: 1, credited })
  }

  /** Record a 402 challenge issued. */
  recordChallenge(_event: ChallengeEvent): void {
    this.requests.challenged++
  }

  /** Record a successful Cashu token redemption. */
  recordCashuRedemption(amountSats: number): void {
    this.revenue.cashuRedemptions++
    this.revenue.totalCredited += amountSats
    this.add({ ...empty('cashu', 'sat'), payments: 1, credited: amountSats })
  }

  /** Return a frozen snapshot of current statistics. */
  snapshot(): BoothStats {
    const endpoints: Record<string, { requests: number; satsConsumed: number }> = {}
    for (const [path, counters] of this.endpoints) {
      endpoints[path] = { ...counters }
    }

    return {
      upSince: this.upSince,
      usage: this.store?.totals() ?? Array.from(this.usage.values(), total => ({ ...total })),
      requests: { ...this.requests },
      revenue: { ...this.revenue },
      endpoints,
    }
  }
}
