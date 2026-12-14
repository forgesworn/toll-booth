import { randomBytes } from 'node:crypto'
import { PaymentRequest, Wallet, getTokenMetadata, sumProofs } from '@cashu/cashu-ts'
import type { TollBoothRequest } from './types.js'
import type { PaymentRail, PriceInfo, ChallengeFragment, RailVerifyResult, Currency } from './payment-rail.js'
import type { XCashuConfig } from '../types.js'
import type { StorageBackend } from '../storage/interface.js'

const FAIL: RailVerifyResult = { authenticated: false, paymentId: '', mode: 'credit', currency: 'sat' }

/** Name the failure without its message, which may quote the proofs. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error
}

export function createXCashuRail(config: XCashuConfig, storage?: StorageBackend): PaymentRail {
  // After the swap the proofs exist only in memory. Without the callback every
  // payment would be discarded once the request ends.
  if (typeof config.onProofsReceived !== 'function') {
    throw new Error('xcashu requires onProofsReceived to keep the received proofs')
  }
  const onProofsReceived = config.onProofsReceived
  const unit: Currency = config.unit ?? 'sat'
  const mintUrls = config.mints
  const quote = (price: PriceInfo) => unit === 'usd' ? price.usd : price.sats

  // Lazily initialised wallets per mint (loadMint is async, done on first use)
  const wallets = new Map<string, Wallet>()
  const walletReady = new Map<string, Promise<Wallet>>()

  async function getWallet(mintUrl: string): Promise<Wallet> {
    const existing = walletReady.get(mintUrl)
    if (existing) return existing

    const promise = (async () => {
      const wallet = new Wallet(mintUrl, { unit })
      await wallet.loadMint()
      wallets.set(mintUrl, wallet)
      return wallet
    })()
    walletReady.set(mintUrl, promise)
    return promise
  }

  return {
    type: 'xcashu',
    creditSupported: true,

    canChallenge(price: PriceInfo): boolean {
      return quote(price) !== undefined
    },

    detect(req: TollBoothRequest): boolean {
      const header = req.headers['x-cashu']
      return typeof header === 'string' && header.startsWith('cashuB')
    },

    async challenge(_route: string, price: PriceInfo): Promise<ChallengeFragment> {
      const amount = quote(price)!
      const encoded = config.legacyJson
        ? 'creqA' + Buffer.from(JSON.stringify({ a: amount, u: unit, m: mintUrls })).toString('base64url')
        : new PaymentRequest(undefined, undefined, amount, unit, mintUrls).toEncodedCreqA()
      return {
        headers: { 'X-Cashu': encoded },
        body: {
          xcashu: { amount, unit, mints: mintUrls },
        },
      }
    },

    async verify(req: TollBoothRequest, price?: PriceInfo): Promise<RailVerifyResult> {
      // Receiving proofs swaps them at the mint. Check the denomination before that irreversible step.
      if (price && quote(price) === undefined) return FAIL
      const header = req.headers['x-cashu']
      if (typeof header !== 'string' || !header.startsWith('cashuB')) {
        return FAIL
      }

      let decoded
      try {
        decoded = getTokenMetadata(header)
        if (price && decoded.amount.toNumber() < quote(price)!) return FAIL
      } catch {
        return FAIL
      }

      // Validate mint is accepted
      const tokenMint = decoded.mint
      if (!tokenMint || !mintUrls.includes(tokenMint)) {
        return FAIL
      }

      // Validate unit matches
      if (decoded.unit && decoded.unit !== unit) {
        return FAIL
      }

      // Get or initialise wallet for this mint
      let wallet: Wallet
      try {
        wallet = await getWallet(tokenMint)
      } catch {
        return FAIL
      }

      // Swap proofs at the mint to verify and claim them
      let receivedProofs
      try {
        receivedProofs = await wallet.receive(header)
      } catch {
        // Mint unreachable, proofs already spent, or other error
        return FAIL
      }

      const creditedAmount = sumProofs(receivedProofs).toNumber()
      if (creditedAmount <= 0) {
        return FAIL
      }

      // Hand the proofs over first (fire-and-forget): they are the only copy of
      // the payment. A failure never blocks the request, but the operator must see it.
      const lost = (error: unknown) => console.error(
        `[toll-booth] xcashu: onProofsReceived failed for ${creditedAmount} ${unit} from ${tokenMint}; `
        + `the received proofs may be lost (${errorName(error)})`)
      try {
        const cbResult = onProofsReceived(receivedProofs, tokenMint, creditedAmount)
        if (cbResult && typeof (cbResult as Promise<void>).catch === 'function') {
          (cbResult as Promise<void>).catch(lost)
        }
      } catch (error) {
        lost(error)
      }

      // Generate payment ID and settlement secret
      const paymentId = randomBytes(32).toString('hex')
      const settlementSecret = randomBytes(32).toString('hex')

      // Settle credit if storage available. The payer's token is spent by now,
      // so a failed write is logged and rethrown: a server error, not a fresh
      // offer that would invite the client to pay again.
      try {
        if (storage && !storage.isSettled(paymentId)) {
          storage.settleWithCredit(paymentId, creditedAmount, settlementSecret, unit)
        }
      } catch (error) {
        const proofs = config.onProofsReceived ? 'the proofs went to onProofsReceived' : 'no onProofsReceived is set, so the proofs are lost'
        console.error(`[toll-booth] xcashu: received ${creditedAmount} ${unit} from ${tokenMint} but could not credit it; `
          + `${proofs} (${errorName(error)})`)
        throw error
      }

      return {
        authenticated: true,
        paymentId,
        mode: 'credit',
        currency: unit,
        creditBalance: creditedAmount,
      }
    },
  }
}
