// The lnurlcash rail and the melt helper against real mints, not mocks:
// current moneyer (LUD-25 as revised for unified taproot notes) and moneyer
// 0.3.1, which predates it, as an older mint still in service does. The
// older one looks notes up only by `?k1=`, reads only `h` on its callback
// and certifies with `sig` = hex over the note's h. Nothing is mocked but
// the Lightning node behind each mint.

import { describe, it, expect, afterEach, vi } from 'vitest'
import { createMoneyer, createFakeBackend, fakeBolt11 } from '@forgesworn/moneyer'
import {
  createMoneyer as createLegacyMoneyer,
  createFakeBackend as createLegacyFakeBackend,
} from 'moneyer-legacy'
import { buildNoteUrl, fetchPayRequest, hashK1, noteCertificateKind, requestInvoice } from '@lnurlcash/kit'
import { decodeBolt11 } from 'farrier-kit/bolt11'
import { randomBytes } from 'node:crypto'
import { createTollBooth } from './toll-booth.js'
import { cataloguePath, receiptPath } from './discovery.js'
import { createLnurlcashRail } from './lnurlcash-rail.js'
import { meltNoteToLightning } from './melt-note-to-lightning.js'
import { lookupNote } from './lnurlcash-compat.js'
import { memoryStorage } from '../storage/memory.js'
import type { ReceivedNote } from '../types.js'

type Generation = 'current' | 'legacy'

interface TestMint {
  generation: Generation
  url: string
  host: string
  close: () => Promise<void>
  control: {
    settleInvoice(paymentHashHex: string): void
    invoiceByHash(paymentHashHex: string): { preimageHex: string } | undefined
    /** What the mint's node sent to pay an invoice (current mint only). */
    sentAmountMsat?(paymentHashHex: string): number | null | undefined
  }
}

let mint: TestMint | null = null

afterEach(async () => {
  await mint?.close()
  mint = null
})

async function startMint(generation: Generation): Promise<TestMint> {
  const config = {
    host: '127.0.0.1',
    port: 0,
    username: 'mint',
    description: 'an LNURLcash note',
    minSendableMsat: 1000,
    maxSendableMsat: 100_000_000,
    minMintMsat: 1000,
    mintFee: null,
    signingKey: randomBytes(32).toString('hex'),
    dbPath: ':memory:',
    backend: { kind: 'fake' as const },
    verify: true,
    maxK1s: 21,
    sunset: false,
  }
  if (generation === 'current') {
    const backend = createFakeBackend()
    const m = await createMoneyer(config, { backend, confirmDelaysMs: [0, 10] })
    mint = { generation, url: m.url, host: new URL(m.url).host, close: () => m.close(), control: backend.control }
  } else {
    const backend = createLegacyFakeBackend()
    const m = await createLegacyMoneyer(config, { backend, confirmDelaysMs: [0, 10] })
    mint = { generation, url: m.url, host: new URL(m.url).host, close: () => m.close(), control: backend.control }
  }
  return mint
}

/**
 * Buy a note the way a wallet of the mint's generation does: a current mint
 * strikes the note the quote names, so the wallet picks its own secret; an
 * older one makes the invoice's preimage the secret.
 */
async function buyNote(m: TestMint, amountMsat: number): Promise<{ url: string; k1: string }> {
  const pay = await fetchPayRequest(`${m.url}/.well-known/lnurlp/mint`)
  if (m.generation === 'current') {
    const k1 = randomBytes(32).toString('hex')
    const invoice = await requestInvoice(pay.callback, amountMsat, hashK1(k1))
    m.control.settleInvoice(decodeBolt11(invoice.pr)!.paymentHashHex)
    return { url: buildNoteUrl(`${m.url}/w`, k1), k1 }
  }
  const invoice = await requestInvoice(pay.callback, amountMsat)
  const paymentHash = decodeBolt11(invoice.pr)!.paymentHashHex
  m.control.settleInvoice(paymentHash)
  const k1 = m.control.invoiceByHash(paymentHash)!.preimageHex
  return { url: buildNoteUrl(`${m.url}/w`, k1), k1 }
}

const operatorInvoice = async (amountSats: number): Promise<string> => {
  const preimage = randomBytes(32).toString('hex')
  return fakeBolt11({ amountMsat: amountSats * 1000, paymentHashHex: hashK1(preimage) })
}

const isLive = async (url: string): Promise<boolean> => {
  try {
    await lookupNote(url, { timeoutMs: 5_000 })
    return true
  } catch {
    return false
  }
}

describe.each(['current', 'legacy'] as const)('lnurlcash against a real %s mint', (generation) => {
  it('quotes, rotates once and reconciles a metered LNURLcash request without exposing either note', async () => {
    const m = await startMint(generation)
    const bought = await buyNote(m, 21_000)
    const storage = memoryStorage()
    const received: ReceivedNote[] = []
    const rail = createLnurlcashRail({ mints: [m.host], onNoteReceived: n => { received.push(n) } }, storage)
    const engine = createTollBooth({
      storage, rootKey: randomBytes(32).toString('hex'), upstream: 'https://fixture.invalid',
      discovery: true, receipts: true, strictPricing: true, rails: [rail],
      pricing: { '/infer': { default: 2, large: 7 } }, resolvePrice: ({ price }) => price.sats! * 2,
      measureCost: ({ headers }) => Number(headers.get('x-tokens')),
    })
    const req = { method: 'GET', path: '/infer', tier: 'large', headers: {}, ip: '127.0.0.1' }
    const catalogue = await engine.handle({ ...req, path: cataloguePath })
    expect(catalogue).toMatchObject({ body: { methods: [{ type: 'lnurlcash', mints: [m.host] }] } })
    expect(await engine.handle(req)).toMatchObject({ body: { lnurlcash: { amount: '14' } } })
    const paid = { ...req, headers: { 'x-lnurlcash': bought.url } }
    const result = await engine.handle(paid)
    if (result.action !== 'proxy') throw new Error('Expected paid request')
    expect(result.creditBalance).toBe(7)
    const lookup = { ...req, path: receiptPath, headers: { authorization: 'Receipt ' + result.headers['X-Receipt-Token'] } }
    expect(await engine.handle(lookup)).toMatchObject({ body: { status: 'pending', balance: 7, rail: 'lnurlcash' } })
    engine.complete(result, { headers: new Headers({ 'x-tokens': '9' }), status: 200, elapsedMs: 1 })
    const read = await engine.handle(lookup)
    expect(read).toMatchObject({ body: { status: 'final', charged: 9, balance: 12, currency: 'sat' } })
    expect(result.headers['X-Credit-Balance']).toBe('12')
    expect(engine.pendingPayments()).toEqual([])
    expect(engine.resolvePayment(result.receiptId!, 0)).toBeUndefined()
    expect(await engine.handle(paid)).toMatchObject({ status: 402 })
    expect(received).toHaveLength(1)
    expect(await isLive(received[0].url)).toBe(true)
    const json = JSON.stringify([catalogue, read, result.headers, storage.receipts!.get(result.receiptId!)])
    for (const note of [bought, received[0]]) expect(json).not.toContain(note.k1)
  })

  for (const requireSignature of [false, true]) {
    it(`settles a freshly bought note and melts the replacement (requireSignature: ${requireSignature})`, async () => {
      const m = await startMint(generation)
      const bought = await buyNote(m, 21_000)

      // The payer's note, with whatever certificate the mint gives for it,
      // under the name that mint generation uses.
      const info = await lookupNote(bought.url, { timeoutMs: 5_000 })
      const presented = new URL(bought.url)
      if (info.certificate) presented.searchParams.set(generation === 'current' ? 'c' : 'sig', info.certificate)
      let held: ReceivedNote | undefined
      const rail = createLnurlcashRail(
        { mints: [m.host], requireSignature, onNoteReceived: (n) => { held = n } },
        memoryStorage(),
      )
      const result = await rail.verify(
        { method: 'GET', path: '/api', headers: { 'x-lnurlcash': presented.toString() }, ip: '127.0.0.1' },
        { sats: 10 },
      )

      // moneyer 0.3.1 certifies a note on rotate, never on lookup, so a note
      // bought from it carries no certificate until someone rotates it.
      expect(Boolean(info.certificate)).toBe(generation === 'current')
      if (requireSignature && !info.certificate) {
        // An uncertified note is refused when certificates are required,
        // and left untouched at the mint. The test below covers one this
        // older mint did certify.
        expect(result.authenticated).toBe(false)
        expect(await isLive(bought.url)).toBe(true)
        return
      }

      expect(result.authenticated).toBe(true)
      expect(await isLive(bought.url)).toBe(false)
      expect(held).toBeDefined()
      const written = new URL(held!.url)
      if (generation === 'current') {
        expect(written.searchParams.get('c')).toMatch(/^cs/)
        expect(written.searchParams.get('sig')).toBeNull()
      } else {
        expect(written.searchParams.get('sig')).toMatch(/^[0-9a-f]{130}$/)
        expect(written.searchParams.get('amount')).toBe('21000')
      }

      const melted = await meltNoteToLightning({ noteUrl: held!.url, createInvoice: operatorInvoice })
      expect(melted).toMatchObject({ accepted: true, amountSats: 21 })
    })
  }

  it('melts a note in the shape toll-booth 6.2.6 stored it', async () => {
    const m = await startMint(generation)
    const bought = await buyNote(m, 21_000)
    // 6.2.6 wrote k1, amount and the rotate's `sig`, and kept anything else
    // the presented URL carried. A stale certificate stands in for both.
    const stored = new URL(bought.url)
    stored.searchParams.set('amount', '21000')
    stored.searchParams.set('sig', 'ab'.repeat(65))
    stored.searchParams.set('c', 'cs210n1stale')

    const melted = await meltNoteToLightning({ noteUrl: stored.toString(), createInvoice: operatorInvoice })

    expect(melted).toMatchObject({ accepted: true, amountSats: 21 })
  })
})

describe('the certificate an older mint gives on rotate', () => {
  it('is verified under the pre-taproot rule when signatures are required', async () => {
    const m = await startMint('legacy')
    // First booth takes the note and receives a rotated note carrying the
    // older mint's hex `sig`. A second booth requiring signatures then takes
    // that note as payment: the old certificate must not be why it fails.
    const bought = await buyNote(m, 21_000)
    let held: ReceivedNote | undefined
    const first = createLnurlcashRail({ mints: [m.host], onNoteReceived: (n) => { held = n } }, memoryStorage())
    const req = (note: string) => ({ method: 'GET', path: '/api', headers: { 'x-lnurlcash': note }, ip: '127.0.0.1' })
    expect((await first.verify(req(bought.url), { sats: 10 })).authenticated).toBe(true)
    expect(new URL(held!.url).searchParams.get('sig')).toMatch(/^[0-9a-f]{130}$/)

    const strict = createLnurlcashRail({ mints: [m.host], requireSignature: true, onNoteReceived: () => {} }, memoryStorage())
    expect((await strict.verify(req(held!.url), { sats: 10 })).authenticated).toBe(true)
  })
})

describe('the certificate a current mint gives', () => {
  it('is bound to the domain the note URL names, on lookup and on rotate', async () => {
    const m = await startMint('current')
    const bought = await buyNote(m, 21_000)
    const info = await lookupNote(bought.url, { timeoutMs: 5_000 })
    expect(noteCertificateKind(bought.k1, bought.url, 21_000, info.certificate!, info.mintPubkey!)).toBe('current')

    const presented = new URL(bought.url)
    presented.searchParams.set('c', info.certificate!)
    let held: ReceivedNote | undefined
    const strict = createLnurlcashRail(
      { mints: [m.host], requireSignature: true, onNoteReceived: (n) => { held = n } },
      memoryStorage(),
    )
    const req = { method: 'GET', path: '/api', headers: { 'x-lnurlcash': presented.toString() }, ip: '127.0.0.1' }
    expect((await strict.verify(req, { sats: 10 })).authenticated).toBe(true)
    const c = new URL(held!.url).searchParams.get('c')!
    expect(noteCertificateKind(held!.k1, held!.url, 21_000, c, info.mintPubkey!)).toBe('current')
  })
})

describe('melting a note that is not a whole number of sats at a current mint', () => {
  /** Stands in for the operator's node, recording which callback was asked. */
  function node(amountlessMsat?: number) {
    const asked: string[] = []
    const hashes: string[] = []
    const invoice = (amountMsat?: number): string => {
      const paymentHashHex = hashK1(randomBytes(32).toString('hex'))
      hashes.push(paymentHashHex)
      return fakeBolt11({ ...(amountMsat !== undefined && { amountMsat }), paymentHashHex })
    }
    return {
      asked,
      hashes,
      createInvoice: async (amountSats: number) => {
        asked.push(`createInvoice(${amountSats})`)
        return invoice(amountSats * 1000)
      },
      createAmountlessInvoice: async () => {
        asked.push('createAmountlessInvoice()')
        return invoice(amountlessMsat)
      },
    }
  }

  it('melts into an amountless invoice, and the mint pays the exact msat', async () => {
    const m = await startMint('current')
    const bought = await buyNote(m, 21_500)
    const operator = node()

    const melted = await meltNoteToLightning({
      noteUrl: bought.url,
      createInvoice: operator.createInvoice,
      createAmountlessInvoice: operator.createAmountlessInvoice,
    })

    expect(melted).toMatchObject({ accepted: true, amountSats: 21, amountMsat: 21_500 })
    expect(operator.asked).toEqual(['createAmountlessInvoice()'])
    await vi.waitFor(() => expect(m.control.sentAmountMsat!(operator.hashes[0])).toBe(21_500))
  })

  it('without the amountless callback is refused, says why, and leaves the note outstanding', async () => {
    const m = await startMint('current')
    const bought = await buyNote(m, 21_500)
    const operator = node()

    const melted = await meltNoteToLightning({ noteUrl: bought.url, createInvoice: operator.createInvoice })

    expect(melted.accepted).toBe(false)
    if (!melted.accepted) {
      expect(melted.error).toContain('exactly 21500 msat')
      expect(melted.error).toContain('not a whole number of sats')
      expect(melted.error).toContain('createAmountlessInvoice')
    }
    expect(operator.asked).toEqual(['createInvoice(21)'])
    expect(await isLive(bought.url)).toBe(true)
  })

  it('reports any other failed floor melt as the mint gave it, without the whole-sat hint', async () => {
    const m = await startMint('current')
    const bought = await buyNote(m, 21_500)
    const sweeper = node()
    const operator = node()

    // Between the lookup and the floor melt, another sweep spends the note.
    const melted = await meltNoteToLightning({
      noteUrl: bought.url,
      createInvoice: async (amountSats) => {
        const raced = await meltNoteToLightning({
          noteUrl: bought.url,
          createInvoice: sweeper.createInvoice,
          createAmountlessInvoice: sweeper.createAmountlessInvoice,
        })
        expect(raced.accepted).toBe(true)
        return operator.createInvoice(amountSats)
      },
    })

    expect(melted.accepted).toBe(false)
    if (!melted.accepted) {
      expect(melted.error).toMatch(/^Melt refused: /)
      expect(melted.error).not.toMatch(/must be for exactly/i)
      expect(melted.error).not.toContain('not a whole number of sats')
      expect(melted.error).not.toContain('createAmountlessInvoice')
    }
    expect(operator.asked).toEqual(['createInvoice(21)'])
    expect(m.control.sentAmountMsat!(operator.hashes[0])).toBeUndefined()
  })

  it('still melts a whole-sat note into an invoice from createInvoice', async () => {
    const m = await startMint('current')
    const bought = await buyNote(m, 21_000)
    const operator = node()

    const melted = await meltNoteToLightning({
      noteUrl: bought.url,
      createInvoice: operator.createInvoice,
      createAmountlessInvoice: operator.createAmountlessInvoice,
    })

    expect(melted).toEqual(expect.objectContaining({ accepted: true, amountSats: 21 }))
    expect(melted).not.toHaveProperty('amountMsat')
    expect(operator.asked).toEqual(['createInvoice(21)'])
  })

  it('refuses locally an invoice from the amountless callback that states another amount', async () => {
    const m = await startMint('current')
    const bought = await buyNote(m, 21_500)
    const operator = node(21_000)

    const melted = await meltNoteToLightning({
      noteUrl: bought.url,
      createInvoice: operator.createInvoice,
      createAmountlessInvoice: operator.createAmountlessInvoice,
    })

    expect(melted).toEqual({
      accepted: false,
      error: "createAmountlessInvoice returned an invoice for 21000 msat; it must state no amount, or exactly the note's 21500 msat",
    })
    expect(m.control.sentAmountMsat!(operator.hashes[0])).toBeUndefined()
    expect(await isLive(bought.url)).toBe(true)
  })
})
