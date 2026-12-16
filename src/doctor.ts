import { accessSync, constants, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Booth, type BoothOptions } from './booth.js'
import { checkBackend } from './backends/failover.js'
import { isTieredPricing, normalisePricing } from './core/payment-rail.js'
import { memoryStorage } from './storage/memory.js'
import { sqliteStorage } from './storage/sqlite.js'
import { openSqlite } from './storage/sqlite-runtime.js'

export interface Check {
  name: string
  ok: boolean
}

/** Test configuration in an isolated store. Never start claim recovery against the operator's ledger. */
export async function doctor(config: BoothOptions): Promise<Check[]> {
  const results: Check[] = []
  async function check(name: string, test: () => boolean | Promise<boolean>) {
    try { results.push({ name, ok: await test() }) } catch { results.push({ name, ok: false }) }
  }
  await check('configuration', () => {
    if (config.storage && config.dbPath) return false
    if (config.receipts && config.storage && !config.storage.receipts) return false
    if (!['web-standard', 'express'].includes(config.adapter)) return false
    if (!['http:', 'https:'].includes(new URL(config.upstream).protocol)) return false
    if (!config.rootKey || (config.persistStats && config.storage && !config.storage.usageStore)) return false
    // Storage capabilities are checked separately. Never open SQLite just
    // to validate an operator's custom store or run recovery on that store.
    const booth = new Booth({ ...config, storage: memoryStorage(), dbPath: undefined, persistStats: false })
    booth.close()
    return true
  })
  await check('pricing', () => {
    const valid = (n: number) => Number.isSafeInteger(n) && n > 0
    if (!valid(config.defaultInvoiceAmount ?? 1000)) return false
    if (!config.strictPricing && !Object.keys(config.pricing).length) return false
    const sats = !!(config.backend || config.redeemCashu || config.lnurlcash?.mints.length ||
      (config.xcashu?.mints.length && config.xcashu.unit !== 'usd'))
    const usd = !!(config.x402 || (config.xcashu?.mints.length && config.xcashu.unit === 'usd'))
    if (config.strictPricing && !sats) return false
    return Object.entries(config.pricing).every(([path, entry]) => {
      if (!path.startsWith('/') || /[?#]/.test(path)) return false
      const tiers = isTieredPricing(entry) ? entry : { default: entry }
      return Object.entries(tiers).every(([name, value]) => {
        const price = normalisePricing(value)
        return /^[a-z0-9_-]{1,32}$/.test(name) &&
          (price.sats === undefined || valid(price.sats)) && (price.usd === undefined || valid(price.usd)) &&
          ((sats && price.sats !== undefined) || (usd && price.usd !== undefined))
      })
    })
  })
  await check('storage', () => {
    if (config.storage) return Number.isFinite(config.storage.balance('0'.repeat(64)))
    // Exercise the SQLite driver on an isolated database even for a new path.
    sqliteStorage().close()
    if (config.dbPath === ':memory:') return true
    const path = resolve(config.dbPath ?? 'toll-booth.db')
    accessSync(dirname(path), constants.W_OK)
    if (!existsSync(path)) return true
    accessSync(path, constants.R_OK | constants.W_OK)
    const db = openSqlite(path, { readonly: true, fileMustExist: true })
    try { return db.pragma('quick_check', { simple: true }) === 'ok' } finally { db.close() }
  })
  if (config.backend) await check('lightning', () => checkBackend(config.backend!))
  if (config.lnurlcash) {
    await check('lnurlcash mints', () => config.lnurlcash!.mints.length > 0 &&
      config.lnurlcash!.mints.every(mint => !!new URL(mint.includes('://') ? mint : 'https://' + mint).hostname))
  }
  return results
}

export async function runDoctor(file: string | undefined): Promise<void> {
  if (!file) {
    console.error('Usage: toll-booth doctor ./booth.config.mjs')
    process.exitCode = 1
    return
  }
  try {
    const { default: config } = await import(pathToFileURL(resolve(file)).href)
    const checks = await doctor(config)
    for (const check of checks) console.log(check.ok ? 'PASS' : 'FAIL', check.name)
    if (!checks.every(check => check.ok)) process.exitCode = 1
  } catch {
    console.error('FAIL loading the specified configuration')
    process.exitCode = 1
  }
}
