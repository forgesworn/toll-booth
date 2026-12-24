// src/core/toll-booth.ts
import { report } from './diagnostics.js'
import { createJournal, receiptHeaders, type PaymentOperations } from './receipts.js'
import type { ResponseMetrics } from './types.js'
import { observe } from './observe.js'
import { randomBytes } from 'node:crypto'
import { FreeTier, CreditFreeTier, type IFreeTier } from '../free-tier.js'
import { isBlockedCountry } from '../geo-fence.js'
import { createL402Rail } from './l402-rail.js'
import { assertSecondCredit } from './cashu-redeem.js'
import { normalisePricing, normalisePricingTable, normalisePath, isTieredPricing } from './payment-rail.js'
import { canonicalisePath } from './request-path.js'
import type { Currency, PriceInfo, PricingEntry, TieredPricing } from './payment-rail.js'
import { deriveIpHashKey, hashIp } from './types.js'
import { assertValidRootKey } from '../macaroon.js'
import { cataloguePath, openApiPath, receiptPath, priceCatalogue, validPrice, withPaymentMetadata } from './discovery.js'
import { isTollHeader, stripProxyRequestHeaders } from '../adapters/proxy-headers.js'
import type { TollBoothRequest, TollBoothResult, TollBoothCoreConfig, ReconcileResult } from './types.js'

type ProxyResult = Extract<TollBoothResult, { action: 'proxy' }>

interface Completion {
  /** Finalise a successful upstream response before sending result.headers to the payer. */
  complete(result: ProxyResult, metrics: ResponseMetrics): void
}

export interface TollBoothEngine extends Partial<Completion> {
  handle(req: TollBoothRequest): Promise<TollBoothResult>
  /**
   * Settle a proxied credit-mode request against the cost the upstream
   * reported. Pass the `reconcileId` from the proxy result: without it the
   * call only succeeds when exactly one estimate is outstanding for the
   * payment hash. Each estimate is reconciled at most once.
   */
  reconcile(paymentHash: string, actualCost: number, reconcileId?: string): ReconcileResult
  freeTier: IFreeTier | null
  upstream: string
}

/** RFC 9110 field-name token. */
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

/** Valid tier name: lowercase alphanumeric, hyphens, underscores; 1-32 chars. */
const TIER_NAME_RE = /^[a-z0-9_-]{1,32}$/


/** Normalise a single tier value (number or PriceInfo) to PriceInfo. */
function normaliseTierValue(value: number | PriceInfo): PriceInfo {
  return typeof value === 'number' ? { sats: value } : value
}

/** Build a normalised tiers map from a TieredPricing entry. */
function normaliseTiersMap(entry: TieredPricing): Record<string, PriceInfo> {
  const result: Record<string, PriceInfo> = {}
  for (const [key, value] of Object.entries(entry)) {
    result[key] = normaliseTierValue(value)
  }
  return result
}

/**
 * Lookup key for a pricing route: canonical path, trailing slash stripped,
 * lower-cased. Matching is case-insensitive so that case-insensitive
 * upstreams (Express, ASP.NET, IIS) cannot be reached for free through a
 * differently-cased path; the request itself is forwarded with its case.
 */
function pricingKey(route: string): string {
  return normalisePath(canonicalisePath(route) ?? route).toLowerCase()
}

export function upstreamCost(headers: Headers, estimate?: number): number | undefined {
  const raw = headers.get('x-toll-cost')
  if (raw === null || !/^\d+$/.test(raw)) return
  const cost = Number(raw)
  if (Number.isSafeInteger(cost) && (estimate === undefined || cost <= estimate * 10)) return cost
}

export function createTollBooth(config: TollBoothCoreConfig): TollBoothEngine & PaymentOperations & Completion {
  assertValidRootKey(config.rootKey)

  // Validate tiered pricing entries: each must have a 'default' key
  for (const [route, entry] of Object.entries(config.pricing ?? {})) {
    if (typeof entry === 'object' && !('sats' in entry) && !('usd' in entry)) {
      // Looks like a tier map; verify it has 'default'
      if (!('default' in entry)) {
        throw new Error(`Tiered pricing for "${route}" must include a "default" key.`)
      }
    }
  }

  const defaultAmount = config.defaultInvoiceAmount ?? 1000
  const ipHashKey = deriveIpHashKey(config.rootKey)
  const upstream = config.upstream.replace(/\/$/, '')
  let freeTier: IFreeTier | null = null
  if (config.freeTier) {
    const ft = config.freeTier
    freeTier = 'requestsPerDay' in ft
      ? new FreeTier(ft.requestsPerDay)
      : new CreditFreeTier(ft.creditsPerDay)
  }
  const storage = config.storage
  assertSecondCredit(config.creditBothPayments, storage)
  const journal = config.receipts ? createJournal(config) : undefined

  // Booth always provides explicit rails. This fallback exists for direct
  // createTollBooth() users who don't pass rails (backward compat).
  const rails = config.rails ?? [
    createL402Rail({
      rootKey: config.rootKey,
      storage,
      defaultAmount,
      backend: config.backend,
      serviceName: config.serviceName,
      creditBothPayments: config.creditBothPayments,
    }),
  ]
  if (config.openApi && !config.openApi.openapi.startsWith('3.1.')) throw new Error('Expected OpenAPI 3.1')
  const openApi = config.openApi && withPaymentMetadata(config.openApi, config.pricing, {
    lightning: rails.some(rail => rail.type === 'ietf-payment'),
    dynamic: !!(config.resolvePrice || config.measureCost),
  })
  // Normalise pricing keys so path variants (trailing/duplicate slashes,
  // dot segments, encoded unreserved characters, letter case) resolve to the
  // configured route. Keys that collide after normalisation are ambiguous
  // configuration and rejected at startup.
  const pricingByPath: Record<string, PricingEntry> = {}
  const pricingKeySources = new Map<string, string>()
  for (const [route, entry] of Object.entries(config.pricing ?? {})) {
    const key = pricingKey(route)
    if ((openApi && key === openApiPath) || (config.discovery && key === cataloguePath) || (config.receipts && key === receiptPath)) {
      throw new Error('Route reserved for payment metadata: ' + route)
    }
    const existing = pricingKeySources.get(key)
    if (existing !== undefined) {
      throw new Error(`Pricing routes "${existing}" and "${route}" collide after path normalisation — configure only one.`)
    }
    pricingKeySources.set(key, route)
    pricingByPath[key] = entry
  }

  const rawNormalised = config.normalisedPricing ?? normalisePricingTable(pricingByPath)
  const normalisedPricing: Record<string, PriceInfo> = {}
  for (const [route, price] of Object.entries(rawNormalised)) {
    normalisedPricing[pricingKey(route)] = price
  }

  // One-time startup warning: with strictPricing off (the default), requests
  // to paths not present in the pricing table are proxied upstream for free.
  if (Object.keys(pricingByPath).length > 0 && !config.strictPricing) {
    console.warn('[toll-booth] pricing is configured but strictPricing is disabled — requests to unpriced paths are proxied for free. Set strictPricing: true to charge the default amount on unmatched paths.')
  }

  // Outstanding estimates for reconciliation, one per proxied credit-mode
  // request and keyed by a per-request id. Keying them by payment hash let
  // concurrent requests on one credential overwrite each other's estimate,
  // so one request could be refunded against another's (higher) price.
  const MAX_ESTIMATED_COSTS = 10_000
  const MAX_AGE_MS = 60_000
  const estimatedCosts = new Map<string, { paymentHash: string; cost: number; ts: number; currency: Currency; rail: string; endpoint: string }>()

  // Payment ids already reported through onPayment, bounded so that it
  // cannot grow without limit; the oldest id is forgotten first.
  const MAX_SEEN_PAYMENTS = 10_000
  const seenPayments = new Set<string>()

  /** Reports a payment to onPayment, once per payment id. */
  function reportPayment(paymentHash: string, amount: number, currency: Currency, rail: string): void {
    if (seenPayments.has(paymentHash)) return
    if (seenPayments.size >= MAX_SEEN_PAYMENTS) {
      seenPayments.delete(seenPayments.values().next().value as string)
    }
    seenPayments.add(paymentHash)
    observe(config.onPayment, {
      timestamp: new Date().toISOString(), paymentHash, rail, amount,
      amountSats: currency === 'sat' ? amount : 0, currency,
    })
  }

  function recordEstimate(paymentHash: string, cost: number, currency: Currency, rail: string, endpoint: string): string {
    if (estimatedCosts.size >= MAX_ESTIMATED_COSTS) {
      const now = Date.now()
      for (const [key, entry] of estimatedCosts) {
        if (now - entry.ts > MAX_AGE_MS) estimatedCosts.delete(key)
      }
      // Still full: drop the oldest entries (Map keeps insertion order).
      for (const key of estimatedCosts.keys()) {
        if (estimatedCosts.size < MAX_ESTIMATED_COSTS) break
        estimatedCosts.delete(key)
      }
    }
    const id = randomBytes(16).toString('hex')
    estimatedCosts.set(id, { paymentHash, cost, ts: Date.now(), currency, rail, endpoint })
    return id
  }

  /** Find the estimate to reconcile. Without a reconcile id, only an unambiguous match counts. */
  function findEstimate(paymentHash: string, reconcileId?: string): string | undefined {
    if (reconcileId !== undefined) {
      const entry = estimatedCosts.get(reconcileId)
      return entry?.paymentHash === paymentHash ? reconcileId : undefined
    }
    let found: string | undefined
    for (const [key, entry] of estimatedCosts) {
      if (entry.paymentHash !== paymentHash) continue
      if (found !== undefined) return undefined
      found = key
    }
    return found
  }

  return {
    freeTier,
    upstream,

    async handle(req: TollBoothRequest): Promise<TollBoothResult> {
      const start = Date.now()
      // Canonicalise the path once so pricing lookups, challenge issuance
      // and credential verification (including macaroon route caveats) all
      // see the same path. The bundled adapters already pass a canonical
      // path and forward exactly that path upstream; this repeats the work
      // for custom adapters that call the engine directly.
      const canonical = canonicalisePath(req.path)
      if (canonical === null) {
        return { action: 'challenge', status: 400, headers: {}, body: { error: 'Invalid request path' } }
      }
      const path = normalisePath(canonical)
      const priceKey = path.toLowerCase()
      const normReq = path === req.path ? req : { ...req, path }

      // Geo-fence: block requests from sanctioned/restricted countries
      if (config.blockedCountries?.length) {
        const header = config.countryHeader ?? 'CF-IPCountry'
        if (isBlockedCountry(req.headers, header, config.blockedCountries)) {
          return { action: 'blocked', status: 403, body: { error: 'Forbidden' } }
        }
      }

      if (((openApi && priceKey === openApiPath) || (config.discovery && priceKey === cataloguePath) || (journal && priceKey === receiptPath)) &&
          req.method !== 'GET' && req.method !== 'HEAD') {
        return { action: 'challenge', status: 400, headers: {}, body: { error: 'Read-only endpoint' } }
      }
      if (openApi && priceKey === openApiPath) {
        return { action: 'respond', status: 200, headers: {}, body: openApi }
      }
      if (config.discovery && priceKey === cataloguePath) {
        return { action: 'respond', status: 200, headers: {}, body: priceCatalogue(config, rails) }
      }
      if (journal && priceKey === receiptPath) {
        return journal.lookup(req.headers.authorization ?? req.headers.Authorization ?? '')
      }
      const pricedEntry = pricingByPath[priceKey]

      // Inner helper: issue a multi-rail 402 challenge for this route
      async function issueChallenge(normalisedPrice = normalisedPricing[priceKey] ?? { sats: defaultAmount }): Promise<TollBoothResult> {
        // Rate-limit pre-check: avoid calling backend.createInvoice for IPs
        // already over the cap. Otherwise the LSP/Phoenixd mints an invoice
        // we immediately throw away.
        if (req.method !== 'HEAD' && config.invoiceRateLimit?.maxPendingPerIp) {
          const pending = storage.pendingInvoiceCount(hashIp(req.ip, ipHashKey))
          if (pending >= config.invoiceRateLimit.maxPendingPerIp) {
            return {
              action: 'challenge',
              status: 429,
              // Retry-After 1 hour: matches the default invoiceMaxAgeMs auto-prune cycle,
              // after which old pending invoices are cleared and the counter resets.
              headers: { 'Retry-After': '3600' },
              body: { error: 'Invoice creation rate limit exceeded' },
            }
          }
        }

        const challengeHeaders: Record<string, string> = { 'Cache-Control': 'no-store' }
        const challengeBody: Record<string, unknown> = {}

        // HEAD requests return a lightweight price probe without creating
        // invoices or storing state. Useful for lnget --dry-run and indexers.
        if (req.method === 'HEAD') {
          if (normalisedPrice.sats !== undefined) {
            challengeHeaders['X-L402-Price-Sats'] = String(normalisedPrice.sats)
          }
          if (normalisedPrice.usd !== undefined) {
            challengeHeaders['X-L402-Price-Usd'] = String(normalisedPrice.usd)
          }
          challengeHeaders['WWW-Authenticate'] = 'L402 price-only'
          challengeBody.message = 'Payment required.'
          return { action: 'challenge', status: 402, headers: challengeHeaders, body: challengeBody }
        }

        for (const rail of rails) {
          if (rail.canChallenge && !rail.canChallenge(normalisedPrice)) continue
          const fragment = await rail.challenge(path, normalisedPrice, req.method)
          // Multi-value merge: concatenate WWW-Authenticate values (RFC 9110 §11.6.1)
          for (const [key, value] of Object.entries(fragment.headers)) {
            if (key === 'WWW-Authenticate' && challengeHeaders[key]) {
              challengeHeaders[key] += ', ' + value
            } else {
              challengeHeaders[key] = value
            }
          }
          Object.assign(challengeBody, fragment.body)
        }

        challengeBody.message = 'Payment required.'

        if (config.resolvePrice) challengeBody.price = normalisedPrice

        // Include normalised tiers map for tiered routes
        if (pricedEntry !== undefined && isTieredPricing(pricedEntry)) {
          const tiers = normaliseTiersMap(pricedEntry)
          if (config.resolvePrice && resolvedTier) tiers[resolvedTier] = normalisedPrice
          challengeBody.tiers = tiers
        }

        // Include credit purchase tiers so clients can offer volume discounts
        if (config.creditTiers && config.creditTiers.length > 0) {
          challengeBody.credit_tiers = config.creditTiers
        }

        // Agent-friendly service metadata (only when serviceName is configured).
        if (config.serviceName) {
          challengeBody.booth = {
            name: config.serviceName,
            ...(config.description && { description: config.description }),
          }

          // Build auth hints based on active rails
          const activeTypes = rails.filter(r => !r.canChallenge || r.canChallenge(normalisedPrice)).map(r => r.type)
          const hints: string[] = []
          if (activeTypes.includes('l402')) {
            hints.push('L402: Pay the invoice, then send \u2014 Authorization: L402 <macaroon>:<preimage>')
          }
          if (activeTypes.includes('ietf-payment')) {
            const charge = challengeBody.ietf_payment as { header?: string } | undefined
            hints.push('IETF Payment: Pay the invoice, then send \u2014 ' + (charge?.header ?? 'Authorization') + ': Payment <base64url credential>')
          }
          if (activeTypes.includes('x402')) {
            hints.push('x402: Sign the payment, then send \u2014 PAYMENT-SIGNATURE header')
          }
          if (activeTypes.includes('xcashu')) {
            hints.push('Cashu: Send token via \u2014 X-Cashu header')
          }
          if (activeTypes.includes('lnurlcash')) {
            hints.push('Present a LUD-25 bearer note URL in X-LNURLcash')
          }
          if (activeTypes.includes('ietf-session')) {
            hints.push('IETF Session: Deposit for streaming \u2014 Authorization: Payment <base64url session credential>')
          }
          challengeBody.auth_hint = hints.length === 1 ? hints[0] : hints
        }

        // Store invoice data from L402 rail if present
        const l402Data = challengeBody.l402 as Record<string, unknown> | undefined
        if (l402Data?.payment_hash) {
          const paymentHash = l402Data.payment_hash as string
          const ipHash = hashIp(req.ip, ipHashKey)
          const statusToken = randomBytes(32).toString('hex')
          storage.storeInvoice(
            paymentHash,
            (l402Data.invoice as string) ?? '',
            defaultAmount,
            l402Data.macaroon as string,
            statusToken,
            ipHash,
          )
          l402Data.payment_url = `/invoice-status/${paymentHash}?token=${statusToken}`
          l402Data.status_token = statusToken
        }

        observe(config.onChallenge, {
          timestamp: new Date().toISOString(),
          endpoint: path,
          amountSats: defaultAmount,

        })

        return { action: 'challenge', status: 402, headers: challengeHeaders, body: challengeBody }
      }

      // Unpriced routes: pass through unless strictPricing is enabled
      if (pricedEntry === undefined && !config.strictPricing) {
        return { action: 'pass', upstream, headers: {} }
      }

      // Tier-aware pricing resolution
      let priceInfo: PriceInfo
      let resolvedTier: string | undefined

      if (pricedEntry !== undefined && isTieredPricing(pricedEntry)) {
        const tierKey = req.tier ?? 'default'

        // Validate tier name format
        if (!TIER_NAME_RE.test(tierKey) || !Object.hasOwn(pricedEntry, tierKey)) {
          if (config.resolvePrice) {
            return { action: 'challenge', status: 400, headers: {}, body: { error: 'Unknown pricing tier' } }
          }
          return issueChallenge()
        }

        priceInfo = normaliseTierValue(pricedEntry[tierKey])
        resolvedTier = tierKey
      } else if (pricedEntry !== undefined) {
        priceInfo = normalisePricing(pricedEntry)
      } else {
        priceInfo = { sats: defaultAmount }
      }

      if (config.resolvePrice) {
        try {
          const headers = new Headers()
          for (const [key, value] of Object.entries(req.headers)) {
            if (value !== undefined) headers.set(key, value)
          }
          const safe = stripProxyRequestHeaders(headers)
          safe.delete('cookie')
          const quote = await config.resolvePrice({
            path, method: req.method, tier: resolvedTier, price: { ...priceInfo }, headers: safe,
          })
          if (!validPrice(quote)) throw new Error('Invalid price')
          priceInfo = normalisePricing(quote)
        } catch {
          return { action: 'challenge', status: 400, headers: {}, body: { error: 'Unable to quote request' } }
        }
      }

      // With discovery enabled a probe is always read-only, even with an allowance or credentials.
      if (config.discovery && req.method === 'HEAD') return issueChallenge(priceInfo)

      // Try each rail
      for (const rail of rails) {
        if (rail.detect(normReq)) {
          const result = await Promise.resolve(rail.verify(normReq, priceInfo))

          // Every debit, settlement and replay check is keyed on paymentId.
          // An authenticated result without one would skip them all and
          // let the credential be reused forever, so refuse it.
          if (result.authenticated && (typeof result.paymentId !== 'string' || result.paymentId === '')) {
            break  // fall through to challenge
          }

          if (result.authenticated) {
            // The rail has already stored this credit, so report it even if this request is then
            // refused, for example because it costs more. A per-request payment is not used up
            // until the debit below, so a refused one must not be reported.
            const settlement = result.settlement
            if (settlement && result.mode !== 'per-request') {
              reportPayment(settlement.id, settlement.amount, result.currency, rail.type)
            }

            if (result.mode === 'session' && result.sessionClosed) {
              return { action: 'respond', status: 200,
                headers: { ...result.responseHeaders, 'Cache-Control': 'private, no-store' },
                body: { closed: true } }
            }

            // Pick cost in the rail's currency. If the route has no price in
            // the authenticating rail's currency, reject with a fresh
            // challenge — never default to zero, which would proxy the
            // request for free and allow indefinite credential replay.
            const cost = result.currency === 'usd'
              ? priceInfo.usd
              : priceInfo.sats
            if (cost === undefined) {
              break  // fall through to challenge
            }

            // Per-request replay protection: reject if already settled
            if (result.mode === 'per-request') {
              // Underpayment check: the amount bound into the credential
              // must cover the route price (e.g. IETF charge credentials).
              if (result.amountPaid !== undefined && result.amountPaid < cost) {
                break  // fall through to challenge
              }
              if (storage.isSettled(result.paymentId)) {
                break  // fall through to challenge
              }
            }

            let sessionBalance: number | undefined
            const debit = (): boolean => {
              if (result.mode === 'per-request') return storage.settle(result.paymentId)
              if (cost <= 0) return true
              if (result.mode === 'credit') return storage.debit(result.paymentId, cost, result.currency).success
              try {
                sessionBalance = storage.deductSession(result.paymentId, cost).newBalance
                return true
              } catch {
                return false
              }
            }

            const receipt = journal?.begin({
              paymentHash: result.paymentId, endpoint: pricingKeySources.get(priceKey) ?? '*',
              mode: result.mode, rail: rail.type, currency: result.currency, estimate: cost,
            }, debit)
            if (journal ? receipt === undefined : !debit()) break

            const remaining = result.mode === 'session'
              ? (sessionBalance ?? result.creditBalance)
              : result.mode === 'credit'
                ? storage.balance(result.paymentId, result.currency)
                : undefined

            // Per-request payments, and rails that do not say what they settled
            if (settlement === undefined || (settlement && result.mode === 'per-request')) {
              reportPayment(
                settlement?.id ?? result.paymentId,
                settlement?.amount ?? result.amountPaid ?? ((remaining ?? 0) + cost),
                result.currency, rail.type,
              )
            }

            // Only a credit balance can be reconciled: per-request payments
            // are settled outright and session balances live apart from the
            // credits table, so adjusting credits for them would mint a
            // balance nobody paid for.
            const reconcileId = result.mode === 'credit'
              ? (receipt?.id ?? recordEstimate(result.paymentId, cost, result.currency, rail.type, path))
              : undefined

            // Build response headers
            const headers: Record<string, string> = {}
            if (remaining !== undefined) {
              headers['X-Credit-Balance'] = String(remaining)
            }
            if (resolvedTier !== undefined) {
              headers['X-Toll-Tier'] = resolvedTier
            }
            if (result.customCaveats) {
              for (const [key, value] of Object.entries(result.customCaveats)) {
                if (/^[a-zA-Z0-9_]+$/.test(key)) {
                  headers[`X-Toll-Caveat-${key.charAt(0).toUpperCase() + key.slice(1)}`] = value.replace(/[\r\n]/g, '')
                }
              }
            }

            // Client-facing headers from the rail (e.g. an IETF session
            // token). Reserved toll header names are refused so a rail
            // cannot spoof the engine's balance or caveat headers.
            if (result.responseHeaders) {
              for (const [key, value] of Object.entries(result.responseHeaders)) {
                if (!HEADER_NAME_RE.test(key) || isTollHeader(key) || typeof value !== 'string') continue
                headers[key] = value.replace(/[\r\n]/g, '')
              }
            }

            // IETF Payment auth: inject Payment-Receipt header (draft-httpauth-payment-01)
            if (rail.type === 'ietf-payment' && result.paymentId) {
              const { buildReceiptHeader } = await import('./ietf-payment.js')
              headers['Payment-Receipt'] = buildReceiptHeader({
                method: 'lightning',
                reference: result.paymentId,
                challengeId: result.challengeId,
              })
              headers['Cache-Control'] = 'private'
            }

            // Session auth: add session-specific headers
            if (result.mode === 'session') {
              if (remaining !== undefined) {
                headers['X-Session-Balance'] = String(remaining)
              }
              headers['Cache-Control'] = 'private, no-store'
            }

            if (receipt) Object.assign(headers, receipt.headers)

            observe(config.onRequest, {
              timestamp: new Date().toISOString(),
              endpoint: path,
              rail: rail.type, amount: cost,
              satsDeducted: result.currency === 'sat' ? cost : 0,
              remainingBalance: remaining ?? 0,
              latencyMs: Date.now() - start,
              authenticated: true,
    
              currency: result.currency,
              tier: resolvedTier,
            })

            return {
              action: 'proxy',
              upstream,
              headers,
              paymentHash: result.paymentId,
              estimatedCost: cost,
              creditBalance: remaining,
              tier: resolvedTier,
              ...(reconcileId !== undefined && { reconcileId }),
              ...(receipt && { receiptId: receipt.id }),
            }
          }

          // Rail detected credentials but verification failed — fall through to challenge
          break
        }
      }

      // No rail authenticated — check free tier
      if (freeTier) {
        const routeCost = priceInfo.sats ?? defaultAmount

        // NOTE: Credit-based free tier does not reconcile. The route cost
        // is debited upfront. If actual usage is lower, the difference is
        // not refunded to the daily budget. This is intentional — the free
        // tier is a quota, not a wallet.
        const check = freeTier.check(hashIp(req.ip, ipHashKey), routeCost)

        if (check.allowed) {
          observe(config.onRequest, {
            timestamp: new Date().toISOString(),
            endpoint: path,
            satsDeducted: freeTier instanceof CreditFreeTier ? routeCost : 0,
            remainingBalance: 0,
            latencyMs: Date.now() - start,
            authenticated: false,
  
          })
          return {
            action: 'proxy',
            upstream,
            headers: { 'X-Free-Remaining': String(check.remaining) },
            freeRemaining: check.remaining,
          }
        }
      }

      return issueChallenge(priceInfo)
    },

    pendingPayments: () => journal?.pendingPayments() ?? [],
    resolvePayment: (id, actualCost) => journal?.resolve(id, actualCost)?.receipt,

    complete(result, metrics) {
      if (!result.paymentHash || result.estimatedCost === undefined) return
      const id = result.receiptId
      const stored = id && journal ? journal.get(id) : undefined
      const estimate = result.estimatedCost
      const entry = stored ?? (result.reconcileId ? estimatedCosts.get(result.reconcileId) : undefined)
      let actual: number | undefined
      if (config.measureCost && entry && result.reconcileId && stored?.status !== 'final') {
        try {
          actual = config.measureCost({
            ...metrics, estimate, path: entry.endpoint, tier: result.tier, currency: entry.currency,
          })
        } catch {
          // Keep the original debit. A failed meter must not trigger a retry of paid work.
          report('measurement')
          return
        }
      } else if (!stored || stored.mode === 'credit') {
        actual = upstreamCost(metrics.headers, estimate)
      }
      if (stored && id && journal) {
        const final = stored.status === 'final' ? journal.read(id)
          : journal.resolve(id, actual ?? estimate)?.receipt ?? journal.read(id)
        if (final) {
          Object.assign(result.headers, receiptHeaders(final))
          if (final.balance !== undefined) result.headers['X-Credit-Balance'] = String(final.balance)
        }
      } else if (actual !== undefined) {
        const adjustment = this.reconcile(result.paymentHash, actual, result.reconcileId)
        if (adjustment.adjusted) result.headers['X-Credit-Balance'] = String(adjustment.newBalance)
      }
    },

    reconcile(paymentHash: string, actualCost: number, reconcileId?: string): ReconcileResult {
      if (journal) {
        const matches = reconcileId === undefined
          ? journal.pendingPayments().filter(r => r.paymentHash === paymentHash && r.mode === 'credit')
          : [journal.get(reconcileId)]
        const entry = matches.length === 1 ? matches[0] : undefined
        const adjustment = entry?.paymentHash === paymentHash && entry.mode === 'credit'
          ? journal.resolve(entry.id, actualCost) : undefined
        const delta = adjustment?.delta ?? 0
        return { adjusted: delta !== 0, newBalance: storage.balance(paymentHash, entry?.currency), delta }
      }
      const key = findEstimate(paymentHash, reconcileId)
      const entry = key === undefined ? undefined : estimatedCosts.get(key)
      if (key === undefined || entry === undefined) {
        return { adjusted: false, newBalance: storage.balance(paymentHash), delta: 0 }
      }
      if (!Number.isSafeInteger(actualCost) || actualCost < 0 || actualCost > entry.cost * 10) {
        return { adjusted: false, newBalance: storage.balance(paymentHash, entry.currency), delta: 0 }
      }
      // Each estimate is reconciled at most once.
      estimatedCosts.delete(key)
      const delta = entry.cost - actualCost
      if (delta === 0) {
        return { adjusted: false, newBalance: storage.balance(paymentHash, entry.currency), delta: 0 }
      }
      const before = storage.balance(paymentHash, entry.currency)
      const newBalance = storage.adjustCredits(paymentHash, delta, entry.currency)
      observe(config.onAdjustment, {
        rail: entry.rail, currency: entry.currency, endpoint: entry.endpoint, delta: before - newBalance,
      })
      return { adjusted: true, newBalance, delta }
    },
  }
}
