import { NwcClient, NwcError, inspectNwcConnection } from '@forgesworn/nwc-kit'
import type { NwcTransport } from '@forgesworn/nwc-kit'
import { tryDecodeBolt11, verifyInvoiceCommitment, verifyPreimage } from 'farrier-kit'
import type { LightningBackend, Invoice, InvoiceStatus } from '../types.js'

export interface NwcConfig {
  /** Merchant-owned NWC connection URI. Treat it as a bearer credential. */
  nwcUrl: string
  /** Request and response timeout in ms (default: 60000). */
  timeout?: number
  /** Custom transport for controlled runtimes and deterministic tests. */
  transport?: NwcTransport
}

/**
 * Merchant Lightning backend over Nostr Wallet Connect (NIP-47).
 *
 * This is a backend connector, not a payment rail and not a payer-wallet
 * endpoint. The configured URI belongs to the merchant and never crosses an
 * HTTP request boundary. NIP-44 v2 capability discovery and authenticated
 * responses are enforced by @forgesworn/nwc-kit; BOLT-11 commitments and
 * settlement preimages are independently checked with farrier-kit.
 */
export function nwcBackend(config: NwcConfig): LightningBackend {
  const { nwcUrl, timeout, transport } = config

  // Validate at startup without retaining or exposing secret material.
  inspectNwcConnection(nwcUrl)

  let client: NwcClient | undefined
  function getClient(): NwcClient {
    client ??= new NwcClient(nwcUrl, {
      ...(timeout !== undefined ? { requestTimeoutMs: timeout, infoTimeoutMs: timeout } : {}),
      ...(transport ? { transport } : {}),
    })
    return client
  }

  return {
    async healthCheck() {
      await getClient().getInfo()
      return true
    },
    async createInvoice(amountSats: number, memo?: string): Promise<Invoice> {
      if (
        !Number.isSafeInteger(amountSats) ||
        amountSats <= 0 ||
        amountSats > Math.floor(Number.MAX_SAFE_INTEGER / 1000)
      ) {
        throw new Error('NWC createInvoice amount must be a positive safe integer')
      }
      const transaction = await getClient().makeInvoice({
        amount: amountSats * 1000,
        ...(memo !== undefined ? { description: memo } : {}),
      })
      if (!transaction.invoice || !transaction.payment_hash) {
        throw new Error('NWC response missing invoice or payment_hash')
      }
      const commitment = verifyInvoiceCommitment({
        bolt11: transaction.invoice,
        paymentHash: transaction.payment_hash,
        expectedMsats: BigInt(amountSats) * 1000n,
      })
      if (!commitment.ok) {
        throw new Error(`NWC returned an invoice that violates the requested commitment: ${commitment.reason}`)
      }
      return { bolt11: transaction.invoice, paymentHash: transaction.payment_hash }
    },

    async checkInvoice(paymentHash: string): Promise<InvoiceStatus> {
      if (!/^[0-9a-f]{64}$/i.test(paymentHash)) return { paid: false }
      let transaction
      try {
        transaction = await getClient().lookupInvoice({ payment_hash: paymentHash })
      } catch (err) {
        if (err instanceof NwcError && err.walletCode === 'NOT_FOUND') return { paid: false, notFound: true }
        throw err
      }
      // `state` is optional in NIP-47. Without it, only `settled_at` shows payment:
      // the wallet that issued the invoice knows the preimage before it is paid.
      const settled = transaction.state ? transaction.state === 'settled' : !!transaction.settled_at
      if (settled && transaction.preimage && verifyPreimage(transaction.preimage, paymentHash)) {
        return { paid: true, preimage: transaction.preimage }
      }
      // The preimage is optional too. Without a valid one, the hash and the invoice must each be
      // for this invoice if given, and an invoice we cannot read could be any. If the answer has
      // neither, only an explicit unpaid state counts: an empty answer does not.
      const named = [
        transaction.payment_hash,
        transaction.invoice && (tryDecodeBolt11(transaction.invoice)?.paymentHashHex ?? 'unreadable'),
      ].filter(Boolean)
      if (named.length ? named.some(hash => hash !== paymentHash.toLowerCase()) : settled || !transaction.state) {
        throw new Error('NWC wallet answer does not show that it is for this invoice')
      }
      // "Not settled", but with a settlement time, does not show that it is unpaid
      if (!settled && transaction.settled_at) throw new Error('NWC wallet answer contradicts itself')
      return { paid: settled }
    },

    async sendPayment(bolt11: string): Promise<{ preimage: string }> {
      const decoded = tryDecodeBolt11(bolt11)
      if (!decoded) throw new Error('NWC sendPayment: invalid BOLT-11 invoice')
      const result = await getClient().payInvoice({ invoice: bolt11 })
      if (!verifyPreimage(result.preimage, decoded.paymentHashHex)) {
        throw new Error('NWC sendPayment: wallet returned a non-settling preimage')
      }
      return { preimage: result.preimage }
    },
  }
}
