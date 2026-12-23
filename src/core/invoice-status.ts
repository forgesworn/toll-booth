// src/core/invoice-status.ts
import { invoiceSecret } from './cashu-redeem.js'
import type { LightningBackend, CreditTier } from '../types.js'
import type { StorageBackend } from '../storage/interface.js'
import { report } from './diagnostics.js'
import { isValidLightningPreimage } from './preimage.js'
import { renderPaymentPage, renderErrorPage } from '../payment-page.js'
import type { InvoiceStatusResult } from './types.js'

export interface InvoiceStatusDeps {
  backend?: LightningBackend
  storage: StorageBackend
  tiers?: CreditTier[]
  cashuEnabled?: boolean
}

const LOG_INTERVAL_MS = 60_000
const lastLogged = { invoiceCheck: new WeakMap<LightningBackend, number>(), invoiceProof: new WeakMap<LightningBackend, number>() }

/** Payment pages poll every few seconds, so log each problem at most once a minute per backend. */
function log(problem: keyof typeof lastLogged, backend: LightningBackend): void {
  const now = Date.now()
  if (now - (lastLogged[problem].get(backend) ?? -Infinity) < LOG_INTERVAL_MS) return
  lastLogged[problem].set(backend, now)
  report(problem)
}

function hasPendingClaim({ storage, cashuEnabled }: InvoiceStatusDeps, paymentHash: string): boolean {
  try {
    return storage.hasPendingClaim?.(paymentHash) ??
      storage.pendingClaims().some(claim => claim.paymentHash === paymentHash)
  } catch (err) {
    // A custom storage backend may not support claims if it never needed them
    if (!cashuEnabled) return false
    throw err
  }
}

/**
 * Framework-agnostic invoice status check.
 * Returns structured data suitable for JSON responses.
 */
export async function handleInvoiceStatus(
  deps: InvoiceStatusDeps,
  paymentHash: string,
  statusToken?: string,
): Promise<InvoiceStatusResult> {
  const invoice = statusToken
    ? deps.storage.getInvoiceForStatus(paymentHash, statusToken)
    : undefined
  if (!invoice) {
    return { found: false, paid: false }
  }

  // A Cashu payment settles locally even if the Lightning invoice stays unpaid.
  // Prefer a Lightning preimage when available, including for older clients.
  let preimage: string | undefined
  let paid = false
  let checkFailed = false
  if (deps.backend) {
    try {
      const status = await deps.backend.checkInvoice(paymentHash)
      // The booth issued this invoice, so a backend that does not know it, or gives
      // no clear answer, has not shown that it is unpaid
      if (typeof status.paid !== 'boolean' || (!status.paid && status.notFound === true)) throw new Error('No payment status')
      paid = status.paid
      // Some backends return a blank or placeholder preimage. It makes no usable token, and
      // must not hide the secret of a local settlement.
      if (paid && isValidLightningPreimage(status.preimage, paymentHash)) preimage = status.preimage
    } catch {
      // Local settlement is still authoritative during a backend outage. An invoice issued
      // for Cashu alone has no BOLT11, so there is no Lightning payment to miss.
      if (invoice.bolt11) {
        checkFailed = true
        log('invoiceCheck', deps.backend)
      }
    }
  }
  // A settled payment gets its token even if claims cannot be read. Settling deletes the claim,
  // so look again after reading claims, or another process could settle it between the two reads
  // and leave neither to be seen.
  let settled = deps.storage.isSettled(paymentHash)
  const pending = !paid && !settled && hasPendingClaim(deps, paymentHash)
  if (!settled) settled = deps.storage.isSettled(paymentHash)
  // The hourly cleanup may have run while the backend answered. A removed invoice must
  // not be offered for payment, but a payment that did arrive still gets its token.
  if (!paid && !settled && !deps.storage.getInvoiceForStatus(paymentHash, statusToken!)) {
    return { found: false, paid: false }
  }
  if (deps.backend && paid && !preimage && !settled) log('invoiceProof', deps.backend)
  return {
    found: true, paid: paid || settled, invoice, preimage,
    tokenSuffix: preimage ?? (settled ? invoiceSecret(deps.storage, paymentHash) : undefined),
    ...(checkFailed && !settled && { checkFailed }),
    ...(!settled && pending && { cashuPending: true }),
  }
}

/**
 * Framework-agnostic invoice status rendered as HTML.
 * Returns the HTML string and appropriate HTTP status code.
 */
export async function renderInvoiceStatusHtml(
  deps: InvoiceStatusDeps,
  paymentHash: string,
  statusToken?: string,
): Promise<{ html: string; status: number }> {
  try {
    const { invoice, paid, preimage, tokenSuffix, checkFailed, cashuPending } = await handleInvoiceStatus(deps, paymentHash, statusToken)
    if (!invoice) {
      return {
        html: renderErrorPage({
          paymentHash,
          message: 'This invoice was not found. It may have expired or the payment hash is incorrect.',
        }),
        status: 404,
      }
    }

    const html = await renderPaymentPage({
      invoice, paid, preimage, tokenSuffix, checkFailed, cashuPending,
      tiers: deps.tiers ?? [],
      cashuEnabled: deps.cashuEnabled ?? false,
    })
    return { html, status: 200 }
  } catch {
    return {
      html: renderErrorPage({
        paymentHash,
        message: 'Failed to check invoice status. Please try again.',
      }),
      status: 502,
    }
  }
}
