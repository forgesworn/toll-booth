// src/core/ietf-payment.ts
//
// IETF Payment authentication rail (draft-httpauth-payment-01).
// Implements the Lightning charge intent alongside existing L402/x402/xcashu rails.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { tryDecodeBolt11 } from 'farrier-kit/bolt11'
import { assertValidRootKey } from '../macaroon.js'
import type { StorageBackend } from '../storage/interface.js'
import type { LightningBackend } from '../types.js'
import type { TollBoothRequest } from './types.js'
import type { PaymentRail, PriceInfo, ChallengeFragment, RailVerifyResult } from './payment-rail.js'

// --- Types matching IETF draft-httpauth-payment-01 ---

export interface IETFChallengeParams {
  header?: 'Payment-Authorization'
  realm: string
  method: string
  intent: string
  request: string  // base64url-encoded JCS JSON
  expires?: string // RFC 3339
  digest?: string  // RFC 9530 content digest
  description?: string
  opaque?: string  // base64url-encoded JCS JSON
}

export interface IETFCredential {
  challenge: IETFChallengeParams & { id: string }
  source?: string  // payer identifier (DID recommended)
  payload: Record<string, unknown>  // method-specific proof
}

export interface IETFReceipt {
  status: 'success'
  method: string
  timestamp: string
  reference: string
  challengeId?: string
}

/** Lightning-specific charge request (embedded in challenge `request` param). */
export interface LightningChargeRequest {
  amount: string
  currency: string
  /** Route this charge is valid for. Bound into the HMAC challenge ID. */
  resource: string
  methodDetails: {
    invoice: string
    paymentHash: string
    network: string
  }
}

/** Lightning-specific charge payload (embedded in credential `payload`). */
export interface LightningChargePayload {
  preimage: string
}

// --- HMAC-SHA256 challenge binding ---

/**
 * Compute a stateless challenge ID via HMAC-SHA256.
 *
 * Uses the 7-slot positional scheme from the IETF draft:
 *   realm | method | intent | request | expires | digest | opaque
 *
 * Only an explicit Payment-Authorization adds an eighth slot.
 * Optional fields use empty string when absent, preventing
 * ambiguity between different parameter combinations.
 */
export function computeChallengeId(
  secret: string,
  params: IETFChallengeParams,
): string {
  const input = [
    params.realm,
    params.method,
    params.intent,
    params.request,
    params.expires ?? '',
    params.digest ?? '',
    params.opaque ?? '',
    ...(params.header !== undefined ? [params.header] : []),
  ].join('|')

  const hmac = createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(input)
    .digest()

  return hmac.toString('base64url')
}

/**
 * Verify a challenge ID using timing-safe comparison.
 */
export function verifyChallengeId(
  secret: string,
  id: string,
  params: IETFChallengeParams,
): boolean {
  const expected = computeChallengeId(secret, params)
  const idBuf = Buffer.from(id)
  const expectedBuf = Buffer.from(expected)
  if (idBuf.length !== expectedBuf.length) return false
  return timingSafeEqual(idBuf, expectedBuf)
}

// --- Encoding helpers ---

/**
 * Encode an object as base64url JSON with sorted keys (minimal JCS).
 *
 * JCS = JSON Canonicalisation Scheme (RFC 8785). Recursively sorts
 * keys at every level for deterministic output.
 */
/** The canonical bytes themselves, for anything that needs to hash them. */
export function canonicalJSON(obj: Record<string, unknown>): string {
  return JSON.stringify(sortKeys(obj))
}

export function encodeJCS(obj: Record<string, unknown>): string {
  return Buffer.from(canonicalJSON(obj)).toString('base64url')
}

function sortKeys(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(sortKeys)
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    sorted[key] = sortKeys((value as Record<string, unknown>)[key])
  }
  return sorted
}

// --- Payment-Receipt header ---

export interface ReceiptOptions {
  method: string
  reference: string
  challengeId?: string
}

export function buildReceiptHeader(opts: ReceiptOptions): string {
  const receipt: IETFReceipt = {
    status: 'success',
    method: opts.method,
    timestamp: new Date().toISOString(),
    reference: opts.reference,
    ...(opts.challengeId && { challengeId: opts.challengeId }),
  }
  return Buffer.from(JSON.stringify(receipt)).toString('base64url')
}

export function validatePaymentConfig(config: { realm: string; header?: string; description?: string }) {
  if (!config.realm || /[|"\x00-\x1f\x7f\\]/.test(config.realm) || /[\x00-\x1f\x7f]/.test(config.description ?? '')) {
    throw new Error('Invalid Payment realm or description')
  }
  if (config.header !== undefined && config.header !== 'Payment-Authorization') throw new Error('Invalid Payment credential header')
}

export function paymentCredential(req: TollBoothRequest, header?: 'Payment-Authorization') {
  const primary = req.headers.authorization ?? req.headers.Authorization ?? ''
  const separate = req.headers['payment-authorization'] ?? req.headers['Payment-Authorization'] ?? ''
  const value = header ? separate : primary
  if ((header && /^Payment\s/i.test(primary)) || (!header && separate)) return ''
  return /^Payment +[A-Za-z0-9_-]+$/i.test(value) ? value : ''
}

export function paymentChallengeHeader(id: string, params: IETFChallengeParams) {
  const parts = Object.entries({ id, ...params }).filter(([, value]) => value !== undefined)
    .map(([key, value]) => key + '="' + String(value).replace(/["\\]/g, '\\$&') + '"')
  return 'Payment ' + parts.join(', ')
}

export function checkedInvoice(invoice: { bolt11: string; paymentHash: string }, amount: number, ttl: number) {
  const decoded = tryDecodeBolt11(invoice.bolt11)
  if (!decoded || decoded.paymentHashHex !== invoice.paymentHash || decoded.amountMsats !== BigInt(amount) * 1000n) {
    throw new Error('Lightning invoice does not match the payment hash or amount')
  }
  const networks: Partial<Record<typeof decoded.network, string>> = { bc: 'mainnet', bcrt: 'regtest', tbs: 'signet' }
  const network = networks[decoded.network]
  if (!network) throw new Error('Unsupported Lightning invoice network')
  const deadline = (decoded.timestamp + decoded.expirySeconds) * 1000
  if (deadline <= Date.now()) throw new Error('Lightning invoice expired')
  return { network, expires: new Date(Math.min(deadline, Date.now() + ttl * 1000)).toISOString() }
}

// --- Rail config ---

export interface IETFPaymentRailConfig {
  header?: 'Payment-Authorization'
  /** 64-char hex secret for HMAC challenge binding. */
  hmacSecret: string
  /** Protection space (e.g. 'api.example.com'). */
  realm: string
  /** Lightning backend for invoice creation/verification. */
  backend: LightningBackend
  /** Storage backend for settlement tracking. */
  storage: StorageBackend
  /** Challenge expiry in seconds. Default: 900 (15 minutes). */
  challengeExpirySecs?: number
  /** Human-readable service description for challenges. */
  description?: string
  /** Human-readable service name for invoice memos. */
  serviceName?: string
}

const DEFAULT_EXPIRY_SECS = 900

// --- Rail factory ---

const SESSION_ACTIONS = new Set(['bearer', 'open', 'topup', 'close'])

/** True when a `Payment` credential carries an IETF session action. */
function isSessionCredential(auth: string): boolean {
  try {
    const decoded = JSON.parse(Buffer.from(auth.replace(/^Payment\s+/i, ''), 'base64url').toString())
    return SESSION_ACTIONS.has(decoded?.payload?.action)
  } catch {
    return false
  }
}

export function createIETFPaymentRail(config: IETFPaymentRailConfig): PaymentRail {
  assertValidRootKey(config.hmacSecret, 'hmacSecret')
  validatePaymentConfig(config)
  const { hmacSecret, realm, backend, storage, description, header } = config
  const challenges = storage.paymentChallenges
  if (!challenges) throw new Error('Lightning charges require storage.paymentChallenges')
  const expirySecs = config.challengeExpirySecs ?? DEFAULT_EXPIRY_SECS
  if (!Number.isSafeInteger(expirySecs) || expirySecs < 1) throw new Error('Invalid Payment challenge expiry')
  const label = config.serviceName ?? 'toll-booth'

  return {
    type: 'ietf-payment',
    creditSupported: false,

    canChallenge(price: PriceInfo): boolean {
      return price.sats !== undefined
    },

    detect(req: TollBoothRequest): boolean {
      const auth = paymentCredential(req, header)
      if (!/^Payment\s/i.test(auth)) return false
      // Leave session credentials (bearer, open, top-up, close) to the
      // session rail, so it need not be registered ahead of this one.
      return !isSessionCredential(auth)
    },

    async challenge(route: string, price: PriceInfo): Promise<ChallengeFragment> {
      const amountSats = price.sats!
      const invoice = await backend.createInvoice(amountSats, `${label}: ${route}`)

      const { network, expires } = checkedInvoice(invoice, amountSats, expirySecs)
      const chargeRequest: LightningChargeRequest = {
        amount: String(amountSats),
        currency: 'sat',
        resource: route,
        methodDetails: {
          invoice: invoice.bolt11,
          paymentHash: invoice.paymentHash,
          network,
        },
      }

      const requestEncoded = encodeJCS(chargeRequest as unknown as Record<string, unknown>)

      const challengeParams: IETFChallengeParams = {
        realm,
        method: 'lightning',
        intent: 'charge',
        request: requestEncoded,
        expires,
        ...(config.header && { header: config.header }),
        ...(description && { description }),
      }

      const id = computeChallengeId(hmacSecret, challengeParams)

      challenges.put(id, invoice.paymentHash, Date.parse(expires))
      return {
        headers: {
          'WWW-Authenticate': paymentChallengeHeader(id, challengeParams),
        },
        body: {
          ietf_payment: {
            ...(header && { header }),
            scheme: 'Payment',
            description: 'Lightning charge (Payment HTTP authentication draft)',
            method: 'lightning',
            intent: 'charge',
            payment_hash: invoice.paymentHash,
            amount_sats: amountSats,
          },
        },
      }
    },

    verify(req: TollBoothRequest): RailVerifyResult {
      const auth = paymentCredential(req, header)
      const token = auth.replace(/^Payment\s+/i, '')

      // Decode base64url credential
      let credential: IETFCredential
      try {
        credential = JSON.parse(Buffer.from(token, 'base64url').toString())
      } catch {
        return { authenticated: false, paymentId: '', mode: 'per-request', currency: 'sat' }
      }

      const challenge = credential?.challenge
      if (!auth || typeof challenge?.id !== 'string' || challenge.realm !== realm || challenge.header !== header
        || challenge.description !== (description || undefined)
        || challenge.method !== 'lightning' || challenge.intent !== 'charge' || typeof challenge.request !== 'string'
        || typeof challenge.expires !== 'string' || challenge.digest !== undefined || challenge.opaque !== undefined) {
        return { authenticated: false, paymentId: '', mode: 'per-request', currency: 'sat' }
      }

      // Authenticate the challenge before looking up the invoice.
      const params: IETFChallengeParams = {
        header: challenge.header,
        realm: challenge.realm,
        method: challenge.method,
        intent: challenge.intent,
        request: challenge.request,
        expires: challenge.expires,
        digest: challenge.digest,
        description: challenge.description,
        opaque: challenge.opaque,
      }
      if (!verifyChallengeId(hmacSecret, challenge.id, params)) {
        return { authenticated: false, paymentId: '', mode: 'per-request', currency: 'sat' }
      }

      // Check expiry
      if (challenge.expires) {
        const expiresAt = new Date(challenge.expires).getTime()
        if (isNaN(expiresAt) || Date.now() >= expiresAt) {
          return { authenticated: false, paymentId: '', mode: 'per-request', currency: 'sat' }
        }
      }

      // Decode charge request to extract payment hash
      let chargeRequest: LightningChargeRequest
      try {
        chargeRequest = JSON.parse(Buffer.from(challenge.request, 'base64url').toString())
      } catch {
        return { authenticated: false, paymentId: '', mode: 'per-request', currency: 'sat' }
      }

      // Route binding: the credential is only valid for the route it was
      // issued for. The resource is HMAC-bound at challenge time, so a
      // credential paid on a cheap route cannot be replayed on a dearer one.
      if (!chargeRequest.resource || chargeRequest.resource !== req.path) {
        return { authenticated: false, paymentId: '', mode: 'per-request', currency: 'sat' }
      }

      const paymentHash = chargeRequest.methodDetails?.paymentHash
      if (!paymentHash || chargeRequest.currency !== 'sat' || challenges.get(challenge.id) !== paymentHash) {
        return { authenticated: false, paymentId: '', mode: 'per-request', currency: 'sat' }
      }

      // Validate preimage: SHA256(preimage) must equal paymentHash
      const payload = credential.payload as unknown as LightningChargePayload
      if (typeof payload?.preimage !== 'string' || !/^[0-9a-f]{64}$/.test(payload.preimage)) {
        return { authenticated: false, paymentId: paymentHash, mode: 'per-request', currency: 'sat' }
      }

      const computed = createHash('sha256')
        .update(Buffer.from(payload.preimage, 'hex'))
        .digest()
      const expected = Buffer.from(paymentHash, 'hex')
      if (!timingSafeEqual(computed, expected)) {
        return { authenticated: false, paymentId: paymentHash, mode: 'per-request', currency: 'sat' }
      }

      // Amount paid (HMAC-bound in the charge request). The engine enforces
      // this against the route price before settling.
      const amountPaid = Number(chargeRequest.amount)
      if (!Number.isSafeInteger(amountPaid) || amountPaid < 0) {
        return { authenticated: false, paymentId: paymentHash, mode: 'per-request', currency: 'sat' }
      }

      return {
        authenticated: true,
        paymentId: paymentHash,
        mode: 'per-request',
        currency: 'sat',
        amountPaid,
        challengeId: challenge.id,
      }
    },
  }
}
