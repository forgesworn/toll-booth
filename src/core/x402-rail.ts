import { createHash, randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { TollBoothRequest } from './types.js'
import type { PaymentRail, PriceInfo, ChallengeFragment, RailVerifyResult } from './payment-rail.js'
import type { X402RailConfig, X402Payment, X402PaymentWire, X402ChallengeWire, X402PaymentRequirements } from './x402-types.js'
import { DEFAULT_USDC_ASSETS, X402_VERSION } from './x402-types.js'

const CHAINS: Record<string, string> = { base: 'eip155:8453', 'base-sepolia': 'eip155:84532', polygon: 'eip155:137' }
const FAIL: RailVerifyResult = { authenticated: false, paymentId: '', mode: 'per-request', currency: 'usd' }
const HASH = /^0x[0-9a-f]{64}$/i
const ADDRESS = /^0x[0-9a-f]{40}$/i
const SECONDS = /^(0|[1-9][0-9]{0,12})$/
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64')

function tokenConfig(config: X402RailConfig) {
  const network = Object.hasOwn(CHAINS, config.network) ? CHAINS[config.network] : config.network
  const alias = Object.keys(CHAINS).find(key => CHAINS[key] === network)
  const usdc = alias && DEFAULT_USDC_ASSETS[alias]
  const asset = config.asset ?? usdc
  if (!/^eip155:[1-9][0-9]*$/.test(network) || !asset || !ADDRESS.test(asset) || /^0x0+$/i.test(asset)) {
    throw new Error('x402 requires an EVM network and a USD token contract')
  }
  const native = asset.toLowerCase() === usdc?.toLowerCase()
  const token = native ? { decimals: 6, name: alias === 'base-sepolia' ? 'USDC' : 'USD Coin', version: '2' } : config.token
  if (!token?.name || !token.version || !Number.isInteger(token.decimals) || token.decimals < 2 || token.decimals > 36) {
    throw new Error('Provide decimals and the EIP-712 domain for a custom x402 USD token')
  }
  return { network, asset, scale: 10n ** BigInt(token.decimals - 2), name: token.name, version: token.version }
}

/** Local checks bind both the echoed offer and signed transfer to the configured price. */
function parseV2(encoded: string, offer: X402ChallengeWire, cents: number): X402Payment | undefined {
  if (encoded.length > 32768 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return
  const wire = JSON.parse(Buffer.from(encoded, 'base64').toString()) as X402PaymentWire
  const req = offer.accepts[0]
  if (wire?.x402Version !== X402_VERSION || !isDeepStrictEqual(wire.accepted, req)) return
  if (wire.resource && wire.resource.url !== offer.resource?.url) return
  const auth = wire.payload?.authorization
  const now = Math.floor(Date.now() / 1000)
  if (!auth || typeof auth.from !== 'string' || !ADDRESS.test(auth.from)
    || typeof auth.to !== 'string' || auth.to.toLowerCase() !== req.payTo.toLowerCase()
    || auth.value !== req.amount || typeof auth.nonce !== 'string' || !HASH.test(auth.nonce)
    || typeof auth.validAfter !== 'string' || !SECONDS.test(auth.validAfter) || Number(auth.validAfter) >= now
    || typeof auth.validBefore !== 'string' || !SECONDS.test(auth.validBefore) || Number(auth.validBefore) <= now
    || Number(auth.validBefore) > now + req.maxTimeoutSeconds + 5
    || typeof wire.payload.signature !== 'string' || !/^0x(?:[0-9a-f]{2})+$/i.test(wire.payload.signature)) return
  // Only forward operator-declared discovery metadata to the facilitator.
  const proof: X402PaymentWire = { x402Version: 2, accepted: req, payload: wire.payload,
    ...(wire.resource && { resource: offer.resource }), ...(offer.extensions && { extensions: offer.extensions }) }
  return { signature: wire.payload.signature, sender: auth.from, amount: cents, network: req.network,
    nonce: auth.nonce, asset: req.asset, payTo: req.payTo, wire: proof }
}

function parseLegacy(raw: string | undefined, req: X402PaymentRequirements): X402Payment | undefined {
  if (!raw || raw.length > 4096) return
  const p = JSON.parse(raw) as X402Payment
  if (!p || typeof p.signature !== 'string' || !p.signature || typeof p.sender !== 'string' || !p.sender
    || !Number.isSafeInteger(p.amount) || p.amount < Number(req.amount) || p.network !== req.network
    || typeof p.nonce !== 'string' || !p.nonce || (p.payTo !== undefined && p.payTo !== req.payTo)
    || (p.asset !== undefined && p.asset !== req.asset) || Object.hasOwn(p, 'wire')) return
  return p
}

export function createX402Rail(config: X402RailConfig): PaymentRail {
  const { receiverAddress, facilitator, creditMode = true, facilitatorUrl, maxTimeoutSeconds = 3600, storage } = config
  const { network, asset, scale, name, version } = tokenConfig(config)
  if (!ADDRESS.test(receiverAddress) || /^0x0+$/i.test(receiverAddress)) throw new Error('Invalid x402 receiver address')
  const pending = new Set<string>()
  const publicUrl = config.publicOrigin && new URL(config.publicOrigin)
  if (publicUrl && (publicUrl.username || publicUrl.password || publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash)) {
    throw new Error('Expected an x402 public origin without credentials, path, query or fragment')
  }
  const origin = publicUrl && publicUrl.origin
  if (config.bazaar && !origin) throw new Error('x402 Bazaar requires publicOrigin')
  if (origin && !/^https?:\/\//.test(origin)) throw new Error('Invalid x402 public origin')
  if (!Number.isSafeInteger(maxTimeoutSeconds) || maxTimeoutSeconds < 1) throw new Error('Invalid x402 timeout')

  function offer(route: string, cents: number, method: string): X402ChallengeWire {
    const discovery = config.bazaar?.(route, method)
    const bazaar = discovery && {
      schema: discovery.schema, info: { ...discovery.info, input: { ...discovery.info.input, method } },
    }
    return {
      x402Version: X402_VERSION,
      resource: { url: (origin || '') + route },
      accepts: [{ scheme: 'exact', network, amount: String(BigInt(cents) * scale), asset, payTo: receiverAddress,
        maxTimeoutSeconds, extra: { name, version, ...(facilitatorUrl && { facilitatorUrl }) } }],
      ...(bazaar && { extensions: { bazaar } }),
    }
  }

  return {
    type: 'x402',
    creditSupported: true,
    canChallenge: price => price.usd !== undefined,
    detect: req => req.headers['payment-signature'] !== undefined || req.headers['x-payment'] !== undefined,

    async challenge(route: string, price: PriceInfo, method = 'GET'): Promise<ChallengeFragment> {
      const terms = offer(route, price.usd!, method)
      return {
        headers: { 'Payment-Required': encode(terms) },
        body: { x402: { version: X402_VERSION, receiver: receiverAddress, network: config.network,
          asset, amount_usd: price.usd, ...(facilitatorUrl && { facilitator: facilitatorUrl }) } },
      }
    },

    async verify(req: TollBoothRequest, price?: PriceInfo): Promise<RailVerifyResult> {
      const cents = price?.usd
      if (!cents || !Number.isSafeInteger(cents) || cents < 1) return FAIL
      let lock: string | undefined
      // Set once the facilitator reports success, which it does only after settling.
      let settledTx: string | undefined
      try {
        const encoded = req.headers['payment-signature']
        const terms = offer(req.path, cents, req.method)
        const requirements = encoded !== undefined ? terms.accepts[0] : {
          ...terms.accepts[0], network: config.network, amount: String(cents),
          extra: facilitatorUrl ? { facilitatorUrl } : {},
        }
        const payment = encoded !== undefined ? parseV2(encoded, terms, cents) : parseLegacy(req.headers['x-payment'], requirements)
        if (!payment) return FAIL
        if (payment.wire) {
          // EIP-3009 nonces are scoped to the token and authoriser, independently of the signature bytes.
          const id = createHash('sha256').update(['x402', network, asset, payment.sender, payment.nonce].join('|').toLowerCase()).digest('hex')
          if (pending.has(id) || storage?.isSettled(id)) return FAIL
          pending.add(id)
          lock = id
        }
        const result = await facilitator.verify(payment, requirements)
        if (result.valid !== true || typeof result.txHash !== 'string' || !/^[A-Za-z0-9:_.-]{8,256}$/.test(result.txHash)
          || !Number.isSafeInteger(result.amount) || result.amount < cents) return FAIL
        settledTx = result.txHash
        const tx = payment.wire ? result.txHash.toLowerCase() : result.txHash
        if (payment.wire && (result.amount !== cents || !HASH.test(tx)
          || result.sender.toLowerCase() !== payment.sender.toLowerCase() || storage?.isSettled(tx)
          || (storage && lock && !storage.settle(lock)))) return FAIL

        // Only legacy authorisations support spending an existing balance over several requests.
        let credited = !creditMode
        if (creditMode && storage && !storage.isSettled(tx)) {
          credited = storage.settleWithCredit(tx, result.amount, randomBytes(32).toString('hex'), 'usd')
        }
        if (payment.wire && creditMode && storage && !credited) return FAIL
        return {
          authenticated: true, paymentId: tx, mode: creditMode ? 'credit' : 'per-request', currency: 'usd',
          creditBalance: creditMode ? storage?.balance(tx, 'usd') ?? result.amount : undefined,
          settlement: credited ? { id: tx, amount: result.amount } : null,
          amountPaid: result.amount,
          ...(payment.wire && { responseHeaders: { 'Payment-Response': encode({
            success: true, transaction: tx, network, payer: result.sender, amount: requirements.amount,
          }), 'Cache-Control': 'private, no-store' } }),
        }
      } catch (error) {
        // A failure after settlement leaves a payment on-chain that this booth
        // did not credit. Log the hash (public, validated above) and rethrow:
        // a server error, not a fresh offer that would invite the client to pay again.
        if (settledTx) {
          const name = error instanceof Error ? error.constructor.name : typeof error
          console.error(`[toll-booth] x402: transaction ${settledTx} settled but could not be credited (${name})`)
          throw error
        }
        return FAIL
      } finally {
        if (lock) pending.delete(lock)
      }
    },
  }
}

/** Bridge an operator-selected x402 SDK client. No implicit facilitator or network requests. */
export function x402Facilitator(client: import('./x402-types.js').X402SettlementClient): import('./x402-types.js').X402Facilitator {
  return {
    async verify(payment, requirements) {
      const failed = { valid: false, txHash: '', amount: 0, sender: '' }
      if (!payment.wire || !requirements.network.startsWith('eip155:')) return failed
      const accepted = requirements as X402PaymentRequirements & { network: `eip155:${string}` }
      const wire = { ...payment.wire, accepted }
      const sender = payment.sender.toLowerCase()
      const verified = await client.verify(wire, accepted)
      if (verified.isValid !== true || (verified.payer !== undefined && verified.payer.toLowerCase() !== sender)) return failed
      const settled = await client.settle(wire, accepted)
      // The exact scheme fixes the transfer amount. Some facilitators omit this optional field.
      if (settled.success !== true || settled.network !== accepted.network || !HASH.test(settled.transaction)
        || (settled.payer !== undefined && settled.payer.toLowerCase() !== sender)
        || (settled.amount !== undefined && settled.amount !== accepted.amount)) return failed
      return { valid: true, txHash: settled.transaction, sender, amount: payment.amount }
    },
  }
}
