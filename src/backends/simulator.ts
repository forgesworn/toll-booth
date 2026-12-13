import { createHash, randomBytes } from 'node:crypto'
import type { LightningBackend } from '../types.js'

/** Local tests only. Simulated invoices cannot be paid on the Lightning network. */
export function paymentSimulator(): LightningBackend & {
  settle(hash: string): string
  fail(offline: boolean): void
} {
  const invoices = new Map<string, { preimage: string; paid: boolean }>()
  let offline = false
  function online() {
    if (offline) throw new Error('Simulated backend offline')
  }
  return {
    fail(value) { offline = value },
    async createInvoice(amount) {
      online()
      if (!Number.isSafeInteger(amount) || amount < 1) throw new Error('Invalid simulated amount')
      const preimage = randomBytes(32)
      const paymentHash = createHash('sha256').update(preimage).digest('hex')
      invoices.set(paymentHash, { preimage: preimage.toString('hex'), paid: false })
      return { bolt11: `simulated-${amount}-${paymentHash}`, paymentHash }
    },
    async checkInvoice(hash) {
      online()
      const invoice = invoices.get(hash)
      return invoice?.paid ? { paid: true, preimage: invoice.preimage } : { paid: false }
    },
    settle(hash) {
      online()
      const invoice = invoices.get(hash)
      if (!invoice) throw new Error('Unknown simulated invoice')
      invoice.paid = true
      return invoice.preimage
    },
  }
}
