import { describe, expect, it, vi } from 'vitest'
import { decodePaymentRequest } from '@cashu/cashu-ts'
import { createXCashuRail } from './xcashu-rail.js'
import { createX402Rail, x402Facilitator } from './x402-rail.js'
import { createIETFPaymentRail } from './ietf-payment.js'
import { memoryStorage } from '../storage/memory.js'
import { simulatedInvoice, paymentSimulator } from '../backends/simulator.js'

const receiverAddress = '0x' + '1'.repeat(40)
const sender = '0x' + '2'.repeat(40)
const txHash = '0x' + 'a'.repeat(64)
const verify = vi.fn(async () => ({ valid: true, amount: 2, txHash, sender }))
const x402 = { receiverAddress, network: 'base-sepolia', facilitator: { verify }, storage: memoryStorage() }
const price = { usd: 2, sats: 10 }
const req = { method: 'GET', path: '/data', ip: '127.0.0.1' }
const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64')
const decode = (s: string) => JSON.parse(Buffer.from(s, 'base64').toString())

describe('interoperability', () => {
  it('offers a NUT-18 request readable by cashu-ts', async () => {
    const mints = ['https://mint.test']
    const offer = await createXCashuRail({ mints, onProofsReceived: () => {} }).challenge('/data', price)
    const request = decodePaymentRequest(offer.headers['X-Cashu'])
    expect(request.amount?.toNumber()).toBe(10)
    expect(request.mints).toEqual(mints)
    expect(request.unit).toBe('sat')
  })

  it('quotes exact USDC, passes full signed data to the verifier, rejects replay and returns a settlement response', async () => {
    const rail = createX402Rail(x402)
    const challenge = await rail.challenge('/data', price)
    const [accepted] = decode(challenge.headers['Payment-Required']).accepts
    expect(accepted).toMatchObject({ amount: '20000', network: 'eip155:84532', extra: { name: 'USDC', version: '2' } })
    const authorization = { from: sender, to: receiverAddress, value: '20000', nonce: '0x' + 'f'.repeat(64),
      validAfter: '0', validBefore: String(Math.floor(Date.now() / 1000) + 60) }
    const wire = { x402Version: 2, accepted, payload: { authorization, signature: '0x' + 'b'.repeat(130) } }
    const send = (data: unknown) => rail.verify({ ...req, headers: { 'payment-signature': encode(data) } }, price)
    for (const bad of [{ value: '2' }, { value: '20001' }, { to: sender }, { validBefore: '1' }]) {
      expect((await send({ ...wire, payload: { ...wire.payload, authorization: { ...authorization, ...bad } } })).authenticated).toBe(false)
    }
    expect(verify).not.toHaveBeenCalled()
    const [result, concurrent] = await Promise.all([send(wire), send(wire)])
    expect(concurrent.authenticated).toBe(false)
    expect(result.authenticated).toBe(true)
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({ amount: 2, wire }), accepted)
    expect(decode(result.responseHeaders!['Payment-Response'])).toMatchObject({
      success: true, transaction: txHash, amount: '20000', network: accepted.network, payer: sender,
    })
    expect((await send(wire)).authenticated).toBe(false)
    const restarted = createX402Rail(x402)
    expect((await restarted.verify({ ...req, headers: { 'payment-signature': encode(wire) } }, price)).authenticated).toBe(false)
    expect(verify).toHaveBeenCalledOnce()
  })

  it('binds the separate header and refuses the same proof in Authorization', async () => {
    const backend = paymentSimulator()
    const rail = createIETFPaymentRail({ realm: 'api.test', hmacSecret: 'ab'.repeat(32),
      header: 'Payment-Authorization', storage: memoryStorage(), backend })
    const fragment = await rail.challenge('/data', price)
    const challenge = Object.fromEntries([...fragment.headers['WWW-Authenticate'].matchAll(/(\w+)="([^"]+)"/g)].map(m => [m[1], m[2]]))
    expect(challenge.header).toBe('Payment-Authorization')
    const preimage = backend.settle(decode(challenge.request).methodDetails.paymentHash)
    const auth = 'Payment ' + Buffer.from(JSON.stringify({ challenge, payload: { preimage } })).toString('base64url')
    const send = (headers: Record<string, string>) => rail.verify({ ...req, headers }, price)
    expect((await send({ authorization: auth })).authenticated).toBe(false)
    expect((await send({ authorization: 'Bearer test', 'payment-authorization': auth })).authenticated).toBe(true)
    delete challenge.header
    const missing = 'Payment ' + Buffer.from(JSON.stringify({ challenge, payload: { preimage } })).toString('base64url')
    expect((await send({ 'payment-authorization': missing })).authenticated).toBe(false)
  })
})

it('supports the old JSON offer only by explicit request', async () => {
  const mints = ['https://mint.test']
  const offer = await createXCashuRail({ mints, legacyJson: true, onProofsReceived: () => {} }).challenge('/data', price)
  expect(decode(offer.headers['X-Cashu'].slice(5))).toEqual({ m: mints, a: 10, u: 'sat' })
})

it('requires successful verification and matching settlement before accepting a v2 payment', async () => {
  const network = 'eip155:84532'
  const success = { success: true, network, transaction: txHash, payer: sender }
  const client = {
    verify: vi.fn(async () => ({ isValid: true, payer: sender })),
    settle: vi.fn(async () => success),
  }
  const rail = createX402Rail({ ...x402, facilitator: x402Facilitator(client), storage: memoryStorage() })
  const challenge = await rail.challenge('/data', price)
  const [accepted] = decode(challenge.headers['Payment-Required']).accepts
  const authorization = { from: sender, to: receiverAddress, value: accepted.amount, nonce: txHash,
    validAfter: '0', validBefore: String(Math.floor(Date.now() / 1000) + 60) }
  const wire = { x402Version: 2, accepted, payload: { authorization, signature: '0x' + 'b'.repeat(130) } }
  const send = () => rail.verify({ ...req, headers: { 'payment-signature': encode(wire) } }, price)
  client.verify.mockResolvedValueOnce({ isValid: false, payer: sender })
  client.verify.mockResolvedValueOnce({ isValid: true, payer: receiverAddress })
  expect((await send()).authenticated).toBe(false)
  expect((await send()).authenticated).toBe(false)
  expect(client.settle).not.toHaveBeenCalled()
  for (const bad of [{ success: false }, { network: 'base' }, { transaction: '' }, { payer: receiverAddress }, { amount: '2' }]) {
    client.settle.mockResolvedValueOnce({ ...success, ...bad })
    expect((await send()).authenticated).toBe(false)
  }
  expect((await send()).authenticated).toBe(true)
  expect((await send()).authenticated).toBe(false)
  expect(client.settle).toHaveBeenCalledTimes(6)
})

it('checks invoice hash, amount, network and expiry before issuing a charge', async () => {
  const backend = paymentSimulator()
  const hash = 'a'.repeat(64)
  const rail = createIETFPaymentRail({ realm: 'api.test', hmacSecret: hash, storage: memoryStorage(), backend,
    challengeExpirySecs: 7200 })
  for (const bolt11 of [simulatedInvoice(9, hash), simulatedInvoice(10, 'b'.repeat(64)), simulatedInvoice(10, hash, 'tb'),
    simulatedInvoice(10, hash, 'bc', Math.floor(Date.now() / 1000) - 3601)]) {
    backend.createInvoice = async () => ({ paymentHash: hash, bolt11 })
    await expect(rail.challenge('/data', price)).rejects.toThrow(/invoice/)
  }
  const now = Math.floor(Date.now() / 1000)
  backend.createInvoice = async () => ({ paymentHash: hash, bolt11: simulatedInvoice(10, hash, 'bc', now) })
  const fragment = await rail.challenge('/data', price)
  expect(fragment.headers['WWW-Authenticate']).toContain(new Date((now + 3600) * 1000).toISOString())
})

it('rejects unusable receivers, public origins and custom tokens without a domain', () => {
  expect(() => createX402Rail({ ...x402, receiverAddress: '0x1234' })).toThrow(/receiver/)
  expect(() => createX402Rail({ ...x402, publicOrigin: 'https://example.org/private' })).toThrow(/origin/)
  expect(() => createX402Rail({ ...x402, asset: sender })).toThrow(/EIP-712/)
  expect(() => createX402Rail({ ...x402, bazaar: () => undefined })).toThrow(/publicOrigin/)
})
