import { randomBytes } from 'node:crypto'
import type { LightningBackend } from '../types.js'
import { PAYMENT_HASH_RE } from '../core/types.js'

export interface InvoiceRoutes {
  get(hash: string): string | undefined
  set(hash: string, name: string): void
}

/** Read-only connectivity check. Some wallets need a dedicated probe for unknown invoices. */
export async function checkBackend(backend: LightningBackend): Promise<boolean> {
  try {
    if (backend.healthCheck) return await backend.healthCheck()
    const status = await backend.checkInvoice(randomBytes(32).toString('hex'))
    return typeof status.paid === 'boolean'
  } catch { return false }
}

/**
 * Issue invoices in priority order. A failed creation may leave an unpaid
 * invoice behind, but only the invoice returned to the payer is payable here.
 * Never broadcast a status lookup or retry an outbound payment across wallets.
 */
export function failoverBackend(
  wallets: Record<string, LightningBackend>,
  routes: InvoiceRoutes,
  options: { cooldownMs?: number; refundBackend?: string } = {},
): LightningBackend & { health(): Promise<Record<string, boolean>> } {
  const entries = Object.entries(wallets)
  if (!entries.length || entries.some(([name]) => !/^[a-zA-Z0-9_-]{1,64}$/.test(name))) {
    throw new Error('Provide at least one named Lightning backend')
  }
  const byName = new Map(entries)
  const retryAt = new Map<string, number>()
  const cooldown = options.cooldownMs ?? 30_000
  if (!Number.isSafeInteger(cooldown) || cooldown < 0) throw new Error('Invalid backend cooldown')
  const refund = options.refundBackend ? byName.get(options.refundBackend) : undefined
  if (options.refundBackend !== undefined && !refund?.sendPayment) throw new Error('Refund backend must support sendPayment')

  async function health() {
    return Object.fromEntries(await Promise.all(entries.map(async ([name, wallet]) =>
      [name, await checkBackend(wallet)] as const)))
  }
  return {
    health,
    async healthCheck() { return Object.values(await health()).some(Boolean) },
    async createInvoice(amount, memo) {
      if (!Number.isSafeInteger(amount) || amount < 1) throw new Error('Invalid invoice amount')
      for (const [name, wallet] of entries) {
        if ((retryAt.get(name) ?? 0) > Date.now()) continue
        let invoice
        try {
          invoice = await wallet.createInvoice(amount, memo)
          if (!invoice.bolt11 || !PAYMENT_HASH_RE.test(invoice.paymentHash)) throw new Error('Invalid invoice')
        } catch {
          retryAt.set(name, Date.now() + cooldown)
          continue
        }
        // If ownership cannot be saved, do not issue another invoice.
        routes.set(invoice.paymentHash, name)
        return invoice
      }
      throw new Error('No Lightning backend available')
    },
    async checkInvoice(hash) {
      if (!PAYMENT_HASH_RE.test(hash)) throw new Error('Invalid payment hash')
      const wallet = byName.get(routes.get(hash) ?? '')
      if (!wallet) throw new Error('Unknown invoice owner')
      return wallet.checkInvoice(hash)
    },
    ...(refund && { sendPayment: (invoice: string) => refund.sendPayment!(invoice) }),
  }
}
