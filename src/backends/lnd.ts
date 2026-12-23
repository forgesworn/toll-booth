import { backendUrl } from './config.js'
import type { LightningBackend, Invoice, InvoiceStatus } from '../types.js'
import { PAYMENT_HASH_RE } from '../core/types.js'
import { readFileSync } from 'node:fs'

export interface LndConfig {
  /** LND REST API URL (e.g. https://localhost:8080) */
  url: string
  /** Admin macaroon as hex string */
  macaroon?: string
  /** Path to admin.macaroon file (alternative to hex) */
  macaroonPath?: string
  /** Request timeout in ms (default: 30000) */
  timeout?: number
}

function readMacaroon({ macaroon, macaroonPath }: LndConfig): string {
  if (macaroon) {
    if (typeof macaroon !== 'string' || !/^(?:[a-f0-9]{2})+$/i.test(macaroon)) {
      throw new Error('lndBackend: macaroon must be hex-encoded bytes')
    }
    return macaroon
  }
  if (typeof macaroonPath !== 'string' || !macaroonPath.trim()) {
    throw new Error('lndBackend: macaroon or macaroonPath is required')
  }
  try {
    const bytes = readFileSync(macaroonPath)
    if (bytes.length) return bytes.toString('hex')
  } catch {
    // File system errors include the operator's path.
  }
  throw new Error('lndBackend: macaroonPath must point to a readable, non-empty file')
}

/**
 * Lightning backend adapter for LND's REST API.
 *
 * Authenticates via the `Grpc-Metadata-macaroon` header using a hex-encoded
 * admin macaroon. The macaroon can be provided directly or read from a file.
 *
 * @see https://lightning.engineering/api-docs/api/lnd/
 */
export function lndBackend(config: LndConfig): LightningBackend {
  const baseUrl = backendUrl('lndBackend', config.url)
  const timeoutMs = config.timeout ?? 30_000

  const macaroonHex = readMacaroon(config)

  return {
    async healthCheck() {
      const res = await fetch(`${baseUrl}/v1/getinfo`, {
        headers: { 'Grpc-Metadata-macaroon': macaroonHex },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      })
      await res.body?.cancel()
      return res.ok
    },
    async createInvoice(amountSats: number, memo?: string): Promise<Invoice> {
      const res = await fetch(`${baseUrl}/v1/invoices`, {
        method: 'POST',
        headers: {
          'Grpc-Metadata-macaroon': macaroonHex,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ value: String(amountSats), memo: memo ?? '' }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      })

      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(`LND createinvoice failed (${res.status}): ${text.slice(0, 200)}`)
      }

      const data = await res.json() as { r_hash: string; payment_request: string }
      const paymentHash = Buffer.from(data.r_hash, 'base64').toString('hex')

      return { bolt11: data.payment_request, paymentHash }
    },

    async checkInvoice(paymentHash: string): Promise<InvoiceStatus> {
      if (!PAYMENT_HASH_RE.test(paymentHash)) throw new Error('Invalid payment hash')
      const res = await fetch(`${baseUrl}/v1/invoice/${paymentHash}`, {
        headers: { 'Grpc-Metadata-macaroon': macaroonHex },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      })

      if (res.status === 404) return { paid: false, notFound: true }

      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(`LND checkInvoice failed (${res.status}): ${text.slice(0, 200)}`)
      }

      const data = await res.json() as { settled: boolean; r_preimage?: string }

      return {
        paid: data.settled,
        preimage: data.settled && data.r_preimage
          ? Buffer.from(data.r_preimage, 'base64').toString('hex')
          : undefined,
      }
    },

    async sendPayment(bolt11: string): Promise<{ preimage: string }> {
      const res = await fetch(`${baseUrl}/v2/router/send`, {
        method: 'POST',
        headers: {
          'Grpc-Metadata-macaroon': macaroonHex,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ payment_request: bolt11, timeout_seconds: 30 }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      })

      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(`LND sendPayment failed (${res.status}): ${text.slice(0, 200)}`)
      }

      // v2/router/send returns newline-delimited JSON (streaming).
      // Each line is a payment status update; we want the final one.
      const text = await res.text()
      const lines = text.trim().split('\n').filter(Boolean)

      for (let i = lines.length - 1; i >= 0; i--) {
        let entry: { result?: { status?: string; payment_preimage?: string } }
        try {
          entry = JSON.parse(lines[i])
        } catch {
          continue // skip malformed JSON lines (network truncation)
        }
        if (entry.result?.status === 'SUCCEEDED' && entry.result.payment_preimage) {
          // Router v2 returns a hex string. The v1 invoice API uses base64 bytes.
          const preimage = entry.result.payment_preimage
          if (typeof preimage !== 'string' || !/^[0-9a-f]{64}$/i.test(preimage)) {
            throw new Error('LND sendPayment: invalid payment preimage')
          }
          return { preimage: preimage.toLowerCase() }
        }
        if (entry.result?.status === 'FAILED') {
          throw new Error('LND sendPayment: payment failed')
        }
      }

      throw new Error('LND sendPayment: no successful payment result in response')
    },
  }
}
