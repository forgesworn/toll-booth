/** Internal normalised payment (flat structure passed to facilitator). */
export interface X402Payment {
  /** Full v2 proof including the authorisation window. Absent for legacy X-Payment. */
  wire?: X402PaymentWire
  signature: string
  sender: string
  amount: number        // cents
  network: string       // CAIP-2 for v2, configured value for legacy payments
  nonce: string
  /** Asset contract the payer claims to have used (v2 `accepted` block). */
  asset?: string
  /** Recipient the payer claims to have paid (v2 `accepted` block). */
  payTo?: string
}

export interface X402VerifyResult {
  valid: boolean
  txHash: string
  amount: number        // settled amount (cents)
  sender: string
}

export interface X402Facilitator {
  /**
   * Verify AND settle a payment before reporting success. Return cents.
   * The v2 requirements and payload.wire use atomic units, payload.amount uses cents.
   * Legacy X-Payment uses cents throughout. `requirements` carries the full advertised
   * payment requirements (amount, network, asset, payTo) so the facilitator
   * can validate the signed authorisation against them — a validly signed
   * underpayment or a payment on the wrong network/asset/recipient must
   * not verify.
   */
  verify(payload: X402Payment, requirements: X402PaymentRequirements): Promise<X402VerifyResult>
}

export interface X402RailConfig {
  receiverAddress: string
  network: string
  asset?: string
  /** Required for custom USD tokens, including their EIP-712 domain. */
  token?: { decimals: number; name: string; version: string }
  /** Public origin used to build absolute resource URLs. Required for Bazaar. */
  publicOrigin?: string
  /** Opt in per route and method with the output of declareDiscoveryExtension().bazaar. */
  bazaar?: (path: string, method: string) => { info: { input: object }; schema: object } | undefined
  facilitator: X402Facilitator
  /** Reconcile reported settlement if local processing throws. Check the ledger before retrying. */
  onCreditFailure?: (event: { txHash: string }) => void | Promise<void>
  creditMode?: boolean  // default: true
  facilitatorUrl?: string
  /** Max seconds before payment authorisation expires. Default 3600. */
  maxTimeoutSeconds?: number
  /** Storage backend — required for credit mode to persist balances. Injected by Booth. */
  storage?: import('../storage/interface.js').StorageBackend
}

/** Default USDC contract addresses by network */
export const DEFAULT_USDC_ASSETS: Record<string, string> = {
  'base': '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  'base-sepolia': '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  'polygon': '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
}

// ── x402 v2 wire format types ──────────────────────────────────────

export const X402_VERSION = 2

export interface X402PaymentRequirements {
  scheme: string
  network: string
  amount: string          // string for precision
  asset: string
  payTo: string
  maxTimeoutSeconds: number
  extra: Record<string, unknown>
}

export interface X402Resource {
  url: string
  description?: string
  mimeType?: string
}

/** PAYMENT-REQUIRED header (base64-encoded JSON). */
export interface X402ChallengeWire {
  x402Version: number
  accepts: X402PaymentRequirements[]
  resource?: X402Resource
  extensions?: Record<string, unknown>
}

/** PAYMENT-SIGNATURE header (base64-encoded JSON). */
export interface X402PaymentWire {
  x402Version: number
  resource?: X402Resource
  extensions?: Record<string, unknown>
  accepted?: X402PaymentRequirements
  payload: {
    signature: string
    authorization: {
      from: string
      to: string
      value: string
      validAfter: string
      validBefore: string
      nonce: string
    }
  }
}

type EvmRequirements = X402PaymentRequirements & { network: `eip155:${string}` }
type EvmPayment = X402PaymentWire & { accepted: EvmRequirements }

/** Structural subset of the x402 SDK's facilitator client. */
export interface X402SettlementClient {
  verify(payment: EvmPayment, requirements: EvmRequirements): Promise<{ isValid: boolean; payer?: string }>
  settle(payment: EvmPayment, requirements: EvmRequirements): Promise<{
    success: boolean; payer?: string; transaction: string; network: string; amount?: string
  }>
}
