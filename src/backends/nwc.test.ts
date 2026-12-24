import { beforeEach, describe, expect, it } from 'vitest'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { nip44 } from 'nostr-tools'
import type {
  NwcEvent,
  NwcFilter,
  NwcPublishResult,
  NwcSubscription,
  NwcTransport,
} from '@forgesworn/nwc-kit'
import { nwcBackend } from './nwc.js'

const CLIENT_SECRET = '11'.repeat(32)
const SETTLED_INVOICE = 'lnbc10n1pj48ugqpp5urnh55r5z2cjpahduc0ky22mrfajluva8hxg7ujnu5txx3cv3z8qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqgp0xzz'
const PAYMENT_HASH = 'e0e77a507412b120f6ede61f62295b1a7b2ff19d3dcc8f7253e51663470c888e'

class MerchantWalletTransport implements NwcTransport {
  readonly walletSecret = generateSecretKey()
  readonly walletPubkey = getPublicKey(this.walletSecret)
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = []
  queryCount = 0
  payPreimage = 'aa'.repeat(32)
  lookupState: string | undefined = 'settled'
  lookupSettledAt: number | null | undefined
  lookupPreimage: string | undefined = 'aa'.repeat(32)
  lookupHash: string | undefined = PAYMENT_HASH
  lookupInvoice: string | undefined
  invoice = SETTLED_INVOICE
  invoiceHash = PAYMENT_HASH
  lookupError: { code: string; message: string } | null = null
  injectAttacker = false
  #handler: ((event: NwcEvent) => void) | undefined

  get uri(): string {
    return `nostr+walletconnect://${this.walletPubkey}?relay=${encodeURIComponent('wss://wallet.example')}&secret=${CLIENT_SECRET}`
  }

  async query(): Promise<NwcEvent[]> {
    this.queryCount++
    return [finalizeEvent({
      kind: 13_194,
      created_at: 1_700_000_000,
      tags: [['encryption', 'nip44_v2']],
      content: 'make_invoice lookup_invoice pay_invoice',
    }, this.walletSecret) as NwcEvent]
  }

  subscribe(
    _relays: readonly string[],
    _filter: NwcFilter,
    handlers: { onevent(event: NwcEvent): void },
  ): NwcSubscription {
    this.#handler = handlers.onevent
    return { close: () => { this.#handler = undefined } }
  }

  async publish(relays: readonly string[], request: NwcEvent): Promise<NwcPublishResult[]> {
    const conversationKey = nip44.v2.utils.getConversationKey(this.walletSecret, request.pubkey)
    const payload = JSON.parse(nip44.v2.decrypt(request.content, conversationKey)) as {
      method: string
      params: Record<string, unknown>
    }
    this.requests.push(payload)

    const result = payload.method === 'make_invoice'
      ? { invoice: this.invoice, payment_hash: this.invoiceHash, amount: 1000 }
      : payload.method === 'lookup_invoice'
        ? { state: this.lookupState, settled_at: this.lookupSettledAt, payment_hash: this.lookupHash, invoice: this.lookupInvoice, preimage: this.lookupPreimage }
        : { preimage: this.payPreimage }
    const error = payload.method === 'lookup_invoice' ? this.lookupError : null
    const responsePayload = JSON.stringify({ result_type: payload.method, error, result: error ? null : result })

    if (this.injectAttacker) {
      const attacker = generateSecretKey()
      const forged = finalizeEvent({
        kind: 23_195,
        created_at: request.created_at + 1,
        tags: [['p', request.pubkey], ['e', request.id]],
        content: nip44.v2.encrypt(responsePayload, nip44.v2.utils.getConversationKey(attacker, request.pubkey)),
      }, attacker) as NwcEvent
      this.#handler?.(forged)
    }

    const response = finalizeEvent({
      kind: 23_195,
      created_at: request.created_at + 1,
      tags: [['p', request.pubkey], ['e', request.id]],
      content: nip44.v2.encrypt(responsePayload, conversationKey),
    }, this.walletSecret) as NwcEvent
    queueMicrotask(() => this.#handler?.(response))
    return relays.map((relay) => ({ relay, accepted: true }))
  }

  close(): void {
    this.#handler = undefined
  }
}

describe('nwcBackend', () => {
  let wallet: MerchantWalletTransport

  beforeEach(() => {
    wallet = new MerchantWalletTransport()
  })

  it('validates the merchant connection eagerly without exposing its secret', () => {
    expect(() => nwcBackend({ nwcUrl: '' })).toThrow()
    expect(() => nwcBackend({ nwcUrl: 'https://not-nwc.example' })).toThrow()
    expect(() => nwcBackend({ nwcUrl: wallet.uri, transport: wallet })).not.toThrow()
  })

  it('creates only an invoice committed to the requested amount and hash', async () => {
    const backend = nwcBackend({ nwcUrl: wallet.uri, transport: wallet })
    await expect(backend.createInvoice(1, 'test memo')).resolves.toEqual({
      bolt11: SETTLED_INVOICE,
      paymentHash: PAYMENT_HASH,
    })
    expect(wallet.requests[0]).toEqual({
      method: 'make_invoice',
      params: { amount: 1000, description: 'test memo' },
    })

    wallet.invoiceHash = 'ff'.repeat(32)
    await expect(backend.createInvoice(1)).rejects.toThrow('violates the requested commitment')
    await expect(backend.createInvoice(Math.floor(Number.MAX_SAFE_INTEGER / 1000) + 1)).rejects.toThrow('positive safe integer')
  })

  it('reports a settled invoice, with the preimage only if it is valid', async () => {
    const backend = nwcBackend({ nwcUrl: wallet.uri, transport: wallet })
    await expect(backend.checkInvoice(PAYMENT_HASH)).resolves.toEqual({ paid: true, preimage: 'aa'.repeat(32) })

    // NIP-47 lets the wallet leave the preimage out
    for (const preimage of ['ff'.repeat(32), undefined]) {
      wallet.lookupPreimage = preimage
      wallet.lookupHash = PAYMENT_HASH
      await expect(backend.checkInvoice(PAYMENT_HASH.toUpperCase())).resolves.toEqual({ paid: true })
      for (const other of ['ee'.repeat(32), undefined]) {
        wallet.lookupHash = other
        await expect(backend.checkInvoice(PAYMENT_HASH)).rejects.toThrow('does not show that it is for this invoice')
      }
    }

    wallet.lookupState = 'pending'
    await expect(backend.checkInvoice(PAYMENT_HASH)).resolves.toEqual({ paid: false })
    await expect(backend.checkInvoice('not-a-hash')).resolves.toEqual({ paid: false })
  })

  it('uses settled_at, never the preimage alone, when the wallet omits state', async () => {
    const backend = nwcBackend({ nwcUrl: wallet.uri, transport: wallet })
    wallet.lookupState = undefined
    for (const unpaid of [undefined, null, 0]) {
      wallet.lookupSettledAt = unpaid
      await expect(backend.checkInvoice(PAYMENT_HASH)).resolves.toEqual({ paid: false })
    }
    wallet.lookupSettledAt = 1_700_000_100
    await expect(backend.checkInvoice(PAYMENT_HASH)).resolves.toEqual({ paid: true, preimage: 'aa'.repeat(32) })
  })

  it('does not call an invoice unpaid when the wallet gives a settlement time but another state', async () => {
    const backend = nwcBackend({ nwcUrl: wallet.uri, transport: wallet })
    for (const state of ['pending', 'expired', 'failed']) {
      wallet.lookupState = state
      wallet.lookupSettledAt = 1_700_000_100
      await expect(backend.checkInvoice(PAYMENT_HASH)).rejects.toThrow('contradicts itself')
      wallet.lookupSettledAt = null
      await expect(backend.checkInvoice(PAYMENT_HASH)).resolves.toEqual({ paid: false })
    }
  })

  it('never takes an empty answer, or one about another invoice, as unpaid', async () => {
    const backend = nwcBackend({ nwcUrl: wallet.uri, transport: wallet })
    const answer = (state?: string, hash?: string, invoice?: string, preimage?: string) => {
      Object.assign(wallet, { lookupState: state, lookupHash: hash, lookupInvoice: invoice, lookupPreimage: preimage })
    }
    const OTHER_HASH = 'ee'.repeat(32)
    const refused = 'does not show that it is for this invoice'

    answer()
    await expect(backend.checkInvoice(PAYMENT_HASH)).rejects.toThrow(refused)
    answer('pending', OTHER_HASH)
    await expect(backend.checkInvoice(PAYMENT_HASH)).rejects.toThrow(refused)
    // One that cannot be read could be any invoice
    for (const unreadable of [`lightning:${SETTLED_INVOICE}`, SETTLED_INVOICE.slice(0, -20)]) {
      answer('pending', undefined, unreadable)
      await expect(backend.checkInvoice(PAYMENT_HASH)).rejects.toThrow(refused)
    }
    answer('pending', undefined, SETTLED_INVOICE)
    await expect(backend.checkInvoice(OTHER_HASH)).rejects.toThrow(refused)

    // Some wallets name the invoice without its hash, and some leave both out
    await expect(backend.checkInvoice(PAYMENT_HASH.toUpperCase())).resolves.toEqual({ paid: false })
    answer(undefined, undefined, SETTLED_INVOICE)
    await expect(backend.checkInvoice(PAYMENT_HASH)).resolves.toEqual({ paid: false })
    answer('pending')
    await expect(backend.checkInvoice(PAYMENT_HASH)).resolves.toEqual({ paid: false })
    answer('settled', undefined, SETTLED_INVOICE)
    await expect(backend.checkInvoice(PAYMENT_HASH)).resolves.toEqual({ paid: true })

    // A valid preimage is proof whatever else the answer says
    answer('settled', OTHER_HASH, undefined, 'aa'.repeat(32))
    await expect(backend.checkInvoice(PAYMENT_HASH)).resolves.toEqual({ paid: true, preimage: 'aa'.repeat(32) })
  })

  it('refuses an answer whose payment hash and invoice do not both match', async () => {
    const backend = nwcBackend({ nwcUrl: wallet.uri, transport: wallet })
    const OTHER_HASH = 'ee'.repeat(32)
    const refused = 'does not show that it is for this invoice'
    wallet.lookupPreimage = undefined
    for (const [state, paid] of [['pending', false], ['settled', true]] as const) {
      wallet.lookupState = state
      wallet.lookupHash = PAYMENT_HASH
      for (const unreadable of [`lightning:${SETTLED_INVOICE}`, SETTLED_INVOICE.slice(0, -20)]) {
        wallet.lookupInvoice = unreadable
        await expect(backend.checkInvoice(PAYMENT_HASH)).rejects.toThrow(refused)
      }
      for (const same of [SETTLED_INVOICE, SETTLED_INVOICE.toUpperCase()]) {
        wallet.lookupInvoice = same
        await expect(backend.checkInvoice(PAYMENT_HASH)).resolves.toEqual({ paid })
      }
      // Each names the invoice asked about while the other names a different one
      wallet.lookupHash = OTHER_HASH
      await expect(backend.checkInvoice(OTHER_HASH)).rejects.toThrow(refused)
      await expect(backend.checkInvoice(PAYMENT_HASH)).rejects.toThrow(refused)
    }
  })

  it('reports an unknown invoice, and throws for any other error', async () => {
    const backend = nwcBackend({ nwcUrl: wallet.uri, transport: wallet })
    wallet.lookupError = { code: 'NOT_FOUND', message: 'no such invoice' }
    await expect(backend.checkInvoice(PAYMENT_HASH)).resolves.toEqual({ paid: false, notFound: true })

    wallet.lookupError = { code: 'INTERNAL', message: 'node offline' }
    await expect(backend.checkInvoice(PAYMENT_HASH)).rejects.toMatchObject({ walletCode: 'INTERNAL' })
  })

  it('sends a payment only when the returned preimage settles its BOLT-11 invoice', async () => {
    const backend = nwcBackend({ nwcUrl: wallet.uri, transport: wallet })
    await expect(backend.sendPayment?.(SETTLED_INVOICE)).resolves.toEqual({ preimage: 'aa'.repeat(32) })

    wallet.payPreimage = 'ff'.repeat(32)
    await expect(backend.sendPayment?.(SETTLED_INVOICE)).rejects.toThrow('non-settling preimage')
    await expect(backend.sendPayment?.('lnbc1invalid')).rejects.toThrow('invalid BOLT-11')
  })

  it('ignores a forged relay response and accepts the authenticated wallet response', async () => {
    wallet.injectAttacker = true
    const backend = nwcBackend({ nwcUrl: wallet.uri, transport: wallet })
    await expect(backend.sendPayment?.(SETTLED_INVOICE)).resolves.toEqual({ preimage: 'aa'.repeat(32) })
  })

  it('initialises lazily and reuses discovered wallet capabilities', async () => {
    const backend = nwcBackend({ nwcUrl: wallet.uri, transport: wallet, timeout: 5000 })
    expect(wallet.queryCount).toBe(0)
    await backend.createInvoice(1)
    await backend.checkInvoice(PAYMENT_HASH)
    expect(wallet.queryCount).toBe(1)
  })
})
