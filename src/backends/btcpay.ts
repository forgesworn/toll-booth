import { verifyInvoiceCommitment, verifyPreimage } from 'farrier-kit'
import { backendUrl, headerCredential, requireCredential } from './config.js'
import type { LightningBackend, Invoice, InvoiceStatus } from '../types.js'
import { PAYMENT_HASH_RE } from '../core/types.js'

// BOLT11 prefix for each network BTCPay can run on
const NETWORKS = { mainnet: 'bc', testnet: 'tb', signet: 'tbs', regtest: 'bcrt' } as const

export interface BTCPayConfig {
  /** Final BTCPay Server URL (e.g. https://btcpay.example.com). Redirects are not followed. */
  url: string
  /** ID of the store whose Lightning node receives payments */
  storeId: string
  /**
   * Greenfield API key for the store. Needs `btcpay.store.cancreatelightninginvoice`
   * and `btcpay.store.canviewlightninginvoice`. The backend is receive-only: it
   * has no `sendPayment`, so the key needs no permission to spend.
   */
  apiKey: string
  /**
   * Bitcoin network the store's node runs on (default: 'mainnet'). An invoice
   * for any other network is rejected. The IETF Payment rail does not support
   * testnet invoices.
   */
  network?: keyof typeof NETWORKS
  /**
   * Invoice expiry in seconds (default: 3600, at most one year). Keep it shorter than the Booth's
   * `invoiceMaxAgeMs`, or an invoice can still be paid after its record is pruned.
   */
  expirySecs?: number
  /**
   * Add route hints for the node's private channels to each invoice (default:
   * false). Set this if the node has no public channels, or payers cannot reach it.
   */
  privateRouteHints?: boolean
  /** Request timeout in ms (default: 30000) */
  timeout?: number
}

/**
 * Parse a response body without letting the parser error through: Node's
 * `JSON.parse` message can quote the body, and loggers may print `cause` too.
 */
async function readJson<T>(res: Response, operation: string): Promise<T> {
  const text = await res.text()
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error(`BTCPay ${operation} returned invalid JSON (HTTP ${res.status})`)
  }
}

/**
 * Lightning backend adapter for BTCPay Server.
 *
 * Uses the store Lightning endpoints of the Greenfield API
 * (`/api/v1/stores/{storeId}/lightning/BTC/...`) with `token` authentication.
 * These talk to whichever Lightning node the store is connected to. BTCPay must
 * return the preimage of a paid invoice, which its LNDhub connection does not.
 *
 * Store invoices (`/api/v1/stores/{storeId}/invoices`) are not used: they are
 * looked up by BTCPay's own invoice ID, not by payment hash.
 *
 * @see https://docs.btcpayserver.org/API/Greenfield/v1/#tag/Lightning-(Store)
 */
export function btcpayBackend(config: BTCPayConfig): LightningBackend {
  const serverUrl = backendUrl('btcpayBackend', config.url)
  requireCredential('btcpayBackend', 'storeId', config.storeId)
  // encodeURIComponent keeps dots, and fetch would resolve these to another API path
  const storeId = config.storeId.trim()
  if (storeId === '.' || storeId === '..') throw new Error('btcpayBackend: storeId is not a store ID')
  const apiKey = headerCredential('btcpayBackend', 'apiKey', config.apiKey)
  const expirySecs = config.expirySecs ?? 3600
  // A larger value is probably in milliseconds, and would only fail once a payer asks for an invoice
  if (!Number.isSafeInteger(expirySecs) || expirySecs <= 0 || expirySecs > 31_536_000) {
    throw new Error('btcpayBackend: expirySecs must be a positive integer of at most 31536000 (one year)')
  }
  // Timers cannot wait longer than this, and would fire at once
  const timeoutMs = config.timeout ?? 30_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new Error('btcpayBackend: timeout must be a positive integer of at most 2147483647 ms')
  }
  const privateRouteHints = config.privateRouteHints ?? false
  if (typeof privateRouteHints !== 'boolean') {
    throw new Error('btcpayBackend: privateRouteHints must be true or false')
  }
  const networkName = config.network ?? 'mainnet'
  if (!Object.hasOwn(NETWORKS, networkName)) {
    throw new Error(`btcpayBackend: network must be one of ${Object.keys(NETWORKS).join(', ')}`)
  }
  const network = NETWORKS[networkName]
  const baseUrl = `${serverUrl}/api/v1/stores/${encodeURIComponent(storeId)}/lightning/BTC`
  const authHeader = `token ${apiKey}`
  const headers: Record<string, string> = {
    'Authorization': authHeader,
    'Content-Type': 'application/json',
  }

  return {
    async createInvoice(amountSats: number, memo?: string): Promise<Invoice> {
      if (!Number.isSafeInteger(amountSats) || amountSats <= 0) {
        throw new Error('BTCPay createInvoice amount must be a positive safe integer')
      }
      const amountMsats = BigInt(amountSats) * 1000n
      const res = await fetch(`${baseUrl}/invoices`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          // Greenfield amounts are millisatoshis as a decimal string
          amount: String(amountMsats),
          description: memo ?? 'toll-booth payment',
          expiry: expirySecs,
          privateRouteHints,
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      })

      if (!res.ok) {
        // An unread body keeps its connection open
        await res.body?.cancel().catch(() => {})
        throw new Error(`BTCPay createInvoice failed (HTTP ${res.status})`)
      }

      const data = await readJson<{ status?: unknown; BOLT11?: unknown; paymentHash?: unknown } | null>(res, 'createInvoice')
      if (typeof data?.paymentHash !== 'string' || !PAYMENT_HASH_RE.test(data.paymentHash)) {
        throw new Error('BTCPay createInvoice returned no valid payment hash')
      }
      // The invoice goes into a response header, and decoding it would ignore whitespace
      if (typeof data.BOLT11 !== 'string' || !/^[a-z0-9]+$/i.test(data.BOLT11)) {
        throw new Error('BTCPay createInvoice returned no valid invoice')
      }
      if (data.status !== 'Unpaid') throw new Error('BTCPay createInvoice returned an invoice that is not awaiting payment')
      const commitment = verifyInvoiceCommitment({
        bolt11: data.BOLT11,
        paymentHash: data.paymentHash,
        expectedMsats: amountMsats,
        network,
      })
      if (!commitment.ok) {
        throw new Error(`BTCPay returned an invoice that violates the requested commitment: ${commitment.reason}`)
      }
      return { bolt11: data.BOLT11, paymentHash: data.paymentHash }
    },

    async checkInvoice(paymentHash: string): Promise<InvoiceStatus> {
      if (!PAYMENT_HASH_RE.test(paymentHash)) throw new Error('Invalid payment hash')
      const res = await fetch(`${baseUrl}/invoices/${paymentHash}`, {
        headers: { 'Authorization': authHeader },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      })

      // BTCPay also answers 404 when the store has no Lightning node
      // (`lightning-not-configured`); only this code means the invoice is unknown.
      // For a store on Phoenixd, BTCPay gives the same answer to any Phoenixd
      // error, which cannot be told apart here.
      if (!res.ok) {
        if (res.status === 404) {
          const error = await readJson<{ code?: unknown } | null>(res, 'checkInvoice').catch(() => null)
          if (error?.code === 'invoice-not-found') return { paid: false, notFound: true }
        } else {
          await res.body?.cancel().catch(() => {})
        }
        throw new Error(`BTCPay checkInvoice failed (HTTP ${res.status})`)
      }

      const data = await readJson<{ status?: string; paymentHash?: string | null; preimage?: string | null } | null>(res, 'checkInvoice')
      if (data?.paymentHash !== paymentHash) {
        throw new Error('BTCPay checkInvoice returned a different invoice')
      }
      if (data.status === 'Unpaid' || data.status === 'Expired') return { paid: false }
      if (data.status !== 'Paid') throw new Error('BTCPay checkInvoice returned an unknown invoice status')
      // Only a preimage that hashes to the payment hash earns a token. Without one,
      // the booth tells the operator instead of showing the payer an unpaid invoice.
      if (!data.preimage || !verifyPreimage(data.preimage, paymentHash)) return { paid: true }
      return { paid: true, preimage: data.preimage }
    },
  }
}
