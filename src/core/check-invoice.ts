import { report } from './diagnostics.js'
import { isValidLightningPreimage } from './preimage.js'
import type { LightningBackend } from '../types.js'

const LOG_INTERVAL_MS = 60_000
const lastLogged = { invoiceCheck: new WeakMap<LightningBackend, number>(), invoiceProof: new WeakMap<LightningBackend, number>() }

/** Payment pages poll every few seconds, so log each problem at most once a minute per backend. */
export function logBackendProblem(problem: keyof typeof lastLogged, backend: LightningBackend): void {
  const now = Date.now()
  if (now - (lastLogged[problem].get(backend) ?? -Infinity) < LOG_INTERVAL_MS) return
  lastLogged[problem].set(backend, now)
  report(problem)
}

/** Look up an invoice the booth issued. Throws unless the backend gives a clear answer. */
export async function checkIssuedInvoice(
  backend: LightningBackend,
  paymentHash: string,
): Promise<{ paid: boolean; preimage?: string }> {
  const status = await backend.checkInvoice(paymentHash)
  // The booth issued this invoice, so a backend that does not know it, or gives
  // no clear answer, has not shown that it is unpaid
  if (typeof status.paid !== 'boolean' || (!status.paid && status.notFound === true)) throw new Error('No payment status')
  // Some backends return a blank or placeholder preimage. It makes no usable token, and
  // must not hide the secret of a local settlement.
  const usable = status.paid && isValidLightningPreimage(status.preimage, paymentHash)
  return { paid: status.paid, preimage: usable ? status.preimage : undefined }
}

/**
 * Call after a Cashu redemption. If the invoice is paid as well, tell the operator: either the
 * payer has paid twice, or `redeemCashu` paid the invoice itself. Never throws.
 */
export async function reportIfPaidTwice(backend: LightningBackend, paymentHash: string): Promise<void> {
  try {
    if ((await checkIssuedInvoice(backend, paymentHash)).paid) report('paidTwice')
  } catch {
    logBackendProblem('invoiceCheck', backend)
  }
}
