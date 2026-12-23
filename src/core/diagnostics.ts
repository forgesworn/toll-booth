/** Fixed messages only. Keep provider text, identifiers and values out of the console. */
const diagnostics = {
  invoice: ['error', 'Invoice creation failed'],
  invoiceCheck: ['error', 'Lightning invoice lookup failed. A paid invoice may show as unpaid until the backend recovers.'],
  invoiceProof: ['error', 'Lightning backend reports a paid invoice without a valid preimage. The payer has no token until it supplies one.'],
  payment: ['error', 'Payment handling failed'],
  upstream: ['error', 'Unexpected error in middleware'],
  cashuRedeem: ['error', 'Cashu redemption failed'],
  cashuMismatch: ['warn', 'Cashu redeem amount mismatch'],
  paidTwice: ['warn', 'An invoice redeemed with Cashu is also paid over Lightning. Unless redeemCashu pays that invoice itself, the payer has paid twice. Check whether both payments were credited.'],
  secondCredit: ['error', 'Could not credit a Cashu token for an invoice also paid over Lightning. The token is spent, so reconcile the payment.'],
  cashuRecovery: ['warn', 'Cashu recovery failed'],
  cashuOverpayment: ['warn', 'Cashu recovery rejected an overpayment'],
  xcashuHandover: ['error', 'xcashu: onProofsReceived failed. The received proofs may be lost.'],
  xcashuCredit: ['error', 'xcashu: credit failed after swap. Check onProofsReceived and the ledger.'],
  noteHandover: ['error', 'lnurlcash: onNoteReceived failed. The replacement note may be lost.'],
  noteCredit: ['error', 'lnurlcash: credit failed after rotation. Check onNoteReceived and the ledger.'],
  noteRefused: ['debug', 'lnurlcash: note refused'],
  x402Credit: ['error', 'x402: settlement reported. Reconcile the local credit.'],
  observer: ['warn', 'Event observer failed'],
  measurement: ['warn', 'Upstream cost measurement failed'],
} as const

export function report(category: keyof typeof diagnostics): void {
  const [level, message] = diagnostics[category]
  console[level](`[toll-booth] ${message}`)
}
