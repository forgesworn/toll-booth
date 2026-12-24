import { createHash, randomBytes } from 'node:crypto'
import { bech32 } from '@scure/base'
import type { LightningBackend } from '../types.js'

/** Checksummed BOLT11 test data with a zero signature. No routable payment. */
export function simulatedInvoice(amount: number, paymentHash: string, network = 'bcrt', timestamp = Math.floor(Date.now() / 1000)) {
  const words = Array.from({ length: 7 }, (_, i) => Math.floor(timestamp / 32 ** (6 - i)) % 32)
  const hash = bech32.toWords(Buffer.from(paymentHash, 'hex'))
  return bech32.encode('ln' + network + String(BigInt(amount) * 10n) + 'n', [
    ...words, 1, 1, 20, ...hash, ...Array<number>(104).fill(0),
  ], false)
}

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
      return { bolt11: simulatedInvoice(amount, paymentHash), paymentHash }
    },
    async checkInvoice(hash) {
      online()
      const invoice = invoices.get(hash)
      if (!invoice) return { paid: false, notFound: true }
      return invoice.paid ? { paid: true, preimage: invoice.preimage } : { paid: false }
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
