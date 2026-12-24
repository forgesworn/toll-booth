import { report } from './diagnostics.js'
import { observe } from './observe.js'
import { randomBytes } from 'node:crypto'
import { reportIfPaidTwice } from './check-invoice.js'
import type { PendingClaim, StorageBackend } from '../storage/interface.js'
import type { LightningBackend } from '../types.js'
import type { CashuRedeemRequest, CashuRedeemResult } from './types.js'
import { PAYMENT_HASH_RE } from './types.js'

export const REDEEM_LEASE_MS = 30_000
const REDEEM_LEASE_RENEW_MS = Math.max(1_000, Math.floor(REDEEM_LEASE_MS / 2))

export interface CashuRedeemDeps {
  /** The backend that issued the invoices. With it, a warning is printed if an invoice was paid both ways. */
  backend?: LightningBackend
  /** As `creditBothPayments` on `Booth`. Set it only if `redeem` never pays the booth's own invoice. */
  creditBothPayments?: boolean
  onSettled?: (event: { paymentHash: string; credited: number }) => void
  redeem: (token: string, paymentHash: string) => Promise<number>
  storage: StorageBackend
}

/** Only call after verifying the invoice status token. Older startup recovery omitted the secret. */
export function invoiceSecret(storage: StorageBackend, paymentHash: string): string | undefined {
  const secret = storage.getSettlementSecret(paymentHash)
  if (secret !== undefined || !storage.repairInvoiceSecret) return secret
  storage.repairInvoiceSecret(paymentHash, randomBytes(32).toString('hex'))
  return storage.getSettlementSecret(paymentHash)
}

/** Without the method a second payment would be lost silently, so refuse the setting at startup. */
export function assertSecondCredit(creditBothPayments: boolean | undefined, storage: StorageBackend): void {
  if (creditBothPayments === true && !storage.settleSecondCredit) {
    throw new Error('creditBothPayments requires storage with settleSecondCredit()')
  }
}

/** Take over a claim whose last redemption attempt ended without a result. */
export function acquireClaim(
  { creditBothPayments, storage }: Omit<CashuRedeemDeps, 'redeem'>,
  paymentHash: string,
): PendingClaim | undefined {
  return creditBothPayments === true
    ? storage.tryAcquireRecoveryLease(paymentHash, REDEEM_LEASE_MS, true)
    : storage.tryAcquireRecoveryLease(paymentHash, REDEEM_LEASE_MS)
}

/**
 * Credit a token that `redeem` has accepted, once. The amount must have been checked already.
 * `added` is false if the invoice was settled in the meantime and nothing more may be credited.
 * `secret` is the new settlement secret, unless the invoice had been settled already.
 */
export function creditRedemption(
  deps: Omit<CashuRedeemDeps, 'redeem'>,
  claim: Pick<PendingClaim, 'paymentHash' | 'creditBothPayments'>,
  bolt11: string | undefined,
  credited: number,
): { added: boolean; secret?: string } {
  const { backend, storage } = deps
  const { paymentHash } = claim
  // Crediting both is safe only if no attempt to redeem this claim can have paid the invoice. The
  // setting alone does not say so: the claim may date from before the operator turned it on. Storage
  // checks its own copy of the claim too, as another attempt may have taken it over since.
  const both = deps.creditBothPayments === true && claim.creditBothPayments === true
  const secret = randomBytes(32).toString('hex')
  const settled = both
    ? storage.settleWithCredit(paymentHash, credited, secret, 'sat', 'lightning')
    : storage.settleWithCredit(paymentHash, credited, secret)
  let added = settled
  if (!settled && both && credited > 0) {
    // Either the payer used a Lightning preimage during the redemption, or another worker has
    // finished this same claim. Storage knows which, and allows a second credit only for the first.
    try {
      added = storage.settleSecondCredit?.(paymentHash, 'cashu', credited) ?? false
    } catch {
      report('secondCredit')
    }
  }
  if (added) observe(deps.onSettled, { paymentHash, credited })
  // The payer is waiting for the credential, and this only informs the operator
  if (backend && bolt11) void reportIfPaidTwice(backend, paymentHash)
  return { added, ...(settled && { secret }) }
}

export async function handleCashuRedeem(
  deps: CashuRedeemDeps,
  request: CashuRedeemRequest,
): Promise<CashuRedeemResult> {
  try {
    const { token, paymentHash, statusToken } = request
    if (
      typeof token !== 'string' || !token || token.length > 16_384 ||
      !PAYMENT_HASH_RE.test(paymentHash) ||
      typeof statusToken !== 'string' || !statusToken || statusToken.length > 128
    ) {
      return { success: false, error: 'Invalid request: token, paymentHash, and statusToken required', status: 400 }
    }

    const unknownInvoice = { success: false, error: 'Unknown payment hash or invalid status token', status: 400 } as const
    const invoice = deps.storage.getInvoiceForStatus(paymentHash, statusToken)
    if (!invoice) return unknownInvoice

    // Fast path: already settled
    if (deps.storage.isSettled(paymentHash)) {
      return {
        success: true,
        credited: 0,
        tokenSuffix: invoiceSecret(deps.storage, paymentHash) ?? '',
      }
    }

    // Try to claim exclusively before the irreversible external redeem call. Nothing slow may come
    // before it: until there is a claim, other pages still invite the payer to pay the invoice.
    const claim = { paymentHash, creditBothPayments: deps.creditBothPayments === true && !!invoice.bolt11 }
    const claimed = claim.creditBothPayments
      ? deps.storage.claimForRedeem(paymentHash, token, REDEEM_LEASE_MS, true)
      : deps.storage.claimForRedeem(paymentHash, token, REDEEM_LEASE_MS)
    if (!claimed) {
      // Already settled — idempotent success
      if (deps.storage.isSettled(paymentHash)) {
        return {
          success: true,
          credited: 0,
          tokenSuffix: invoiceSecret(deps.storage, paymentHash) ?? '',
        }
      }

      // Retry an expired lease. This is only correct when the redeem
      // implementation is idempotent for the same paymentHash.
      const pendingClaim = acquireClaim(deps, paymentHash)
      if (pendingClaim) {
        try {
          const credited = await withLeaseKeepAlive(deps.storage, paymentHash, () =>
            deps.redeem(pendingClaim.token, paymentHash),
          )
          if (!Number.isSafeInteger(credited) || credited < 0) {
            return { success: false, error: 'Redeem callback returned negative or invalid amount', status: 500 }
          }
          if (invoice.amountSats !== undefined && credited > invoice.amountSats) {
            return { success: false, error: 'Redeemed amount exceeds invoice amount', status: 500 }
          }
          const { added, secret } = creditRedemption(deps, pendingClaim, invoice.bolt11, credited)
          return {
            success: true,
            credited: added ? credited : 0,
            tokenSuffix: secret ?? invoiceSecret(deps.storage, paymentHash) ?? '',
          }
        } catch {
          return { success: false, state: 'pending', retryAfterMs: 2000 }
        }
      }

      // No claim was made if another process pruned the invoice in the meantime
      if (!deps.storage.getInvoiceForStatus(paymentHash, statusToken)) return unknownInvoice
      return { success: false, state: 'pending', retryAfterMs: 2000 }
    }

    // We hold the exclusive claim — call the external mint
    try {
      const credited = await withLeaseKeepAlive(deps.storage, paymentHash, () =>
        deps.redeem(token, paymentHash),
      )
      if (!Number.isSafeInteger(credited) || credited < 0) {
        return { success: false, error: 'Redeem callback returned negative or invalid amount', status: 500 }
      }
      if (invoice.amountSats !== undefined && credited !== invoice.amountSats) {
        report('cashuMismatch')
        // Reject overpayment to prevent credit inflation via a malicious redeem callback.
        // The mint has taken the token, so this is not a refusal the payer can safely
        // follow with another payment.
        if (credited > invoice.amountSats) {
          return { success: false, error: 'Redeemed amount exceeds invoice amount', status: 500 }
        }
      }
      const { added, secret } = creditRedemption(deps, claim, invoice.bolt11, credited)
      return {
        success: true,
        credited: added ? credited : 0,
        tokenSuffix: secret ?? invoiceSecret(deps.storage, paymentHash) ?? '',
      }
    } catch {
      return { success: false, state: 'pending', retryAfterMs: 2000 }
    }
  } catch {
    report('cashuRedeem')
    return { success: false, error: 'Cashu redemption failed', status: 500 }
  }
}

async function withLeaseKeepAlive<T>(
  storage: StorageBackend,
  paymentHash: string,
  fn: () => Promise<T>,
): Promise<T> {
  const timer = setInterval(() => {
    storage.extendRecoveryLease(paymentHash, REDEEM_LEASE_MS)
  }, REDEEM_LEASE_RENEW_MS)

  try {
    return await fn()
  } finally {
    clearInterval(timer)
  }
}
