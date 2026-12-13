import { canonicalisePath } from './request-path.js'
import type { TollBoothCoreConfig } from './types.js'
import { isTieredPricing, normalisePricing } from './payment-rail.js'
import type { PaymentRail, PriceInfo, PricingEntry, PricingTable } from './payment-rail.js'

export const openApiPath = '/openapi.json'
export const cataloguePath = '/.well-known/toll-booth'
export const receiptPath = cataloguePath + '/receipt'

export function validPrice(value: unknown): value is number | PriceInfo {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0
  if (!object(value)) return false
  const entries = Object.entries(value)
  return entries.length > 0 && entries.every(([key, n]) =>
    (key === 'sats' || key === 'usd') && typeof n === 'number' && Number.isSafeInteger(n) && n > 0)
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function tiers(entry: PricingEntry) {
  return isTieredPricing(entry) ? entry : { default: entry }
}

/** Build a public catalogue without asking any rail to issue a challenge. */
export function priceCatalogue(config: TollBoothCoreConfig, rails: PaymentRail[]) {
  function offer(entry: number | PriceInfo) {
    const { sats, usd } = normalisePricing(entry)
    const price = { ...(sats !== undefined && { sats }), ...(usd !== undefined && { usd }) }
    const methods = rails.filter(rail => !rail.canChallenge || rail.canChallenge(price)).map(rail => rail.type)
    return { price, methods }
  }
  const routes = Object.fromEntries(Object.entries(config.pricing).map(([path, entry]) => [
    path, Object.fromEntries(Object.entries(tiers(entry)).map(([name, value]) => [name, offer(value)])),
  ]))
  return {
    version: 1, serviceName: config.serviceName, routes,
    units: { sats: 'sat', usd: 'cent' },
    methods: rails.map(({ type, mintHosts }) => ({ type, ...(mintHosts && { mints: [...mintHosts] }) })),
    creditTiers: config.creditTiers?.map(({ amountSats, creditSats, amountUsd, creditUsd, label, yields }) =>
      ({ amountSats, creditSats, amountUsd, creditUsd, label, yields })) ?? [],
    fallback: config.strictPricing ? offer(config.defaultInvoiceAmount ?? 1000) : null,
    dynamic: !!(config.resolvePrice || config.measureCost),
    ...(config.receipts && { receiptPath }),
  }
}
export type PriceCatalogue = ReturnType<typeof priceCatalogue>

const methods = ['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'trace']
type Spec = { paths: Record<string, unknown> }

function check(path: string, entry: unknown): asserts entry is PricingEntry {
  if (!path.startsWith('/') || /[{}?#]/.test(path) || canonicalisePath(path) === null) throw new Error('Pricing requires a literal path: ' + path)
  if (validPrice(entry)) return
  if (object(entry) && Object.hasOwn(entry, 'default') && Object.entries(entry).every(([name, value]) =>
    /^[a-z0-9_-]{1,32}$/.test(name) && !['usd', 'sats'].includes(name) && validPrice(value))) return
  throw new Error('Invalid x-toll-price for ' + path)
}

function comparable(entry: PricingEntry) {
  return JSON.stringify(Object.entries(tiers(entry)).sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => {
    const { sats, usd } = normalisePricing(value)
    return [name, sats, usd]
  }))
}

/** Import path or operation extensions. This engine charges by path, across all methods. */
export function pricingFromOpenApi(spec: Spec): PricingTable {
  const table: PricingTable = {}
  for (const [path, item] of Object.entries(spec.paths)) {
    if (!object(item)) continue
    for (const op of [item, ...methods.map(method => item[method])]) {
      if (!object(op) || !Object.hasOwn(op, 'x-toll-price')) continue
      const price = op['x-toll-price']
      check(path, price)
      if (table[path] !== undefined && comparable(table[path]) !== comparable(price)) {
        throw new Error('Conflicting method prices for ' + path)
      }
      table[path] = price
    }
  }
  return table
}

/** Add path metadata and missing 402 responses to a copy of an existing OpenAPI document. */
export function withPaymentMetadata<T extends Spec>(spec: T, pricing: PricingTable,
  options: { lightning?: boolean; dynamic?: boolean } = {}) {
  const paths = { ...spec.paths }
  for (const [path, entry] of Object.entries(pricing)) {
    check(path, entry)
    const item = paths[path]
    if (!object(item)) throw new Error('Missing OpenAPI path: ' + path)
    const updated: Record<string, unknown> = { ...item, 'x-toll-price': entry }
    for (const method of methods) {
      const op = item[method]
      if (!object(op)) continue
      const { sats } = normalisePricing(tiers(entry).default)
      const charge = options.lightning && sats !== undefined && method !== 'head'
      const variable = options.dynamic || isTieredPricing(entry)
      // Keep other methods declared by the operator. Replace any outdated
      // Lightning charge when the caller explicitly supplies rail availability.
      const current = op['x-payment-info']
      const declared = object(current) ? (Array.isArray(current.offers) ? current.offers : [current]) : []
      const offers = declared.filter(offer => !object(offer) || offer.method !== 'lightning' || offer.intent !== 'charge')
      if (charge) offers.push({
        method: 'lightning', intent: 'charge', currency: 'sat',
        amount: variable ? null : String(sats),
        description: variable ? 'Request a current Lightning quote' : 'Lightning payment per request',
      })
      const operation = { ...op }
      if (options.lightning !== undefined) {
        if (offers.length) operation['x-payment-info'] = { offers }
        else delete operation['x-payment-info']
      }
      updated[method] = {
        ...operation,
        ...(Object.hasOwn(op, 'x-toll-price') && { 'x-toll-price': entry }),
        responses: { 402: { description: 'Payment required' }, ...(object(op.responses) ? op.responses : {}) },
      }
    }
    paths[path] = updated
  }
  return { ...spec, paths }
}
