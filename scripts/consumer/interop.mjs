// Offline interop at the installed package boundary. The EVM SDK signs and verifies
// with a disposable key. All chain reads, writes and confirmations stay local.
import { randomBytes } from 'node:crypto'
import { decodeBolt11 } from '402-mcp/l402/bolt11'
import assert from 'node:assert/strict'
import { Booth, memoryStorage, paymentSimulator, x402Facilitator } from '@forgesworn/toll-booth'
import { Challenge, Credential, Receipt } from 'mppx'
import { listOperations, validate } from 'mppx/discovery'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { verifyTypedData } from 'viem'
import { ExactEvmScheme as Client } from '@x402/evm/exact/client'
import { ExactEvmScheme as Facilitator } from '@x402/evm/exact/facilitator'
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader, decodePaymentResponseHeader } from '@x402/core/http'
import { declareDiscoveryExtension, validateDiscoveryExtension } from '@x402/extensions/bazaar'
import { parseXCashuChallenge } from '402-mcp/xcashu/parse'
import { parseX402Challenge } from '402-mcp/x402/parse'
import { parseIETFPaymentChallenge } from '402-mcp/ietf-payment/parse'
import { buildIETFPaymentCredential } from '402-mcp/ietf-payment/credential'
import { handleDiscover } from '402-mcp/tools/discover'

const origin = 'https://api.example.org'
const receiverAddress = '0x' + '1'.repeat(40)
const transaction = '0x' + 'a'.repeat(64)
const account = privateKeyToAccount(generatePrivateKey())
let writes = 0
const facilitator = new Facilitator({
  getAddresses: () => [receiverAddress],
  getCode: async ({ address }) => address.toLowerCase() === account.address.toLowerCase() ? '0x' : '0x6000',
  verifyTypedData,
  readContract: async () => true,
  writeContract: async ({ functionName, args }) => {
    assert.equal(functionName, 'transferWithAuthorization')
    assert.equal(args[0].toLowerCase(), account.address.toLowerCase())
    assert.equal(args[1], receiverAddress)
    assert.equal(BigInt(args[2]), 20000n)
    writes++
    return transaction
  },
  waitForTransactionReceipt: async () => ({ status: 'success' }),
})

let calls = 0
const fetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), 'https://upstream.invalid/data')
  assert.equal(init.headers.get('payment-authorization'), null)
  assert.equal(init.headers.get('payment-signature'), null)
  assert.equal(init.headers.get('authorization'), expectedAuth)
  calls++
  return new Response('ok')
}
let expectedAuth = null
try {
  for (const header of [undefined, 'Payment-Authorization']) {
    const backend = paymentSimulator()
    const booth = new Booth({
      adapter: 'web-standard', rootKey: randomBytes(32).toString('hex'), storage: memoryStorage(), backend, discovery: true, strictPricing: true,
      upstream: 'https://upstream.invalid', pricing: { '/data': { sats: 10, usd: 2 } },
      openApi: { openapi: '3.1.0', info: { title: 'Forecast', version: '1' }, servers: [{ url: origin }],
        paths: { '/data': { get: { operationId: 'getData', responses: { 200: { description: 'OK' } } } } } },
      ietfPayment: { realm: 'api.example.org', description: 'Weather data', header, forwardBearer: !!header },
      xcashu: { mints: ['https://mint.test'], onProofsReceived: () => {} }, lnurlcash: { mints: ['mint.test'], onNoteReceived: () => {} },
      x402: {
        receiverAddress, network: 'base-sepolia', publicOrigin: origin, facilitator: x402Facilitator(facilitator),
        bazaar: (path, method) => method === 'GET' && path === '/data'
          ? declareDiscoveryExtension({ input: {}, inputSchema: { properties: {} }, output: { example: { ok: true } } }).bazaar
          : undefined,
      },
    })
    const request = (headers = {}) => booth.middleware(new Request(origin + '/data', { headers }))
    try {
      const docs = await booth.middleware(new Request(origin + '/openapi.json'))
      const spec = await docs.json()
      assert.deepEqual(validate(spec).filter(e => e.severity === 'error'), [])
      assert.equal(listOperations(spec)[0].offers[0].amount, '10')
      const discover = await handleDiscover({ url: origin + '/openapi.json', openApi: true }, { fetchFn: async () => Response.json(spec) })
      assert.equal(JSON.parse(discover.content[0].text).operations[0].offers[0].currency, 'sat')
      const res = await request()
      assert.equal(res.status, 402)
      assert.match(res.headers.get('cache-control'), /no-store/)
      assert.equal(parseXCashuChallenge(res.headers.get('X-Cashu')).amount, 10)
      assert.equal(parseX402Challenge({}, res.headers).amountSmallestUnit, 20000n)
      const mixed = await handleDiscover({ url: origin + '/data' }, {
        fetchFn: async () => res.clone(), cache: { set() {} },
        decodeBolt11,
      })
      const offers = JSON.parse(mixed.content[0].text).offers
      assert.deepEqual(offers.map(item => item.method).sort(), ['l402', 'lightning', 'lnurlcash', 'x402', 'xcashu'])
      assert.equal(offers.find(item => item.method === 'x402').bazaar, true)
      const challenge = Challenge.fromResponse(res)
      const mcp = parseIETFPaymentChallenge(res.headers.get('www-authenticate'))
      assert.ok(!mcp.invalid && mcp.amountSats === 10)
      assert.equal(Challenge.credentialHeader(challenge).toLowerCase(), (header ?? 'authorization').toLowerCase())
      const preimage = backend.settle(challenge.request.methodDetails.paymentHash)
      const proof = Credential.serialize(Credential.from({ challenge, payload: { preimage } }))
      expectedAuth = header ? 'Bearer api-key' : null
      const auth = { ...(header && { Authorization: expectedAuth }), [header ?? 'Authorization']: proof }
      const paid = await request(auth)
      assert.equal(paid.status, 200)
      const receipt = Receipt.fromResponse(paid)
      assert.equal(receipt.reference, mcp.paymentHash)
      assert.equal(receipt.status, 'success')
      assert.equal((await request(auth)).status, 402)
      const next = parseIETFPaymentChallenge((await request()).headers.get('www-authenticate'))
      const mcpAuth = 'Payment ' + buildIETFPaymentCredential(next, backend.settle(next.paymentHash))
      assert.equal((await request({ ...auth, [header ?? 'Authorization']: mcpAuth })).status, 200)
      expectedAuth = null
      const terms = decodePaymentRequiredHeader(res.headers.get('Payment-Required'))
      const check = validateDiscoveryExtension(terms.extensions.bazaar)
      assert.ok(check.valid, JSON.stringify(check))
      const [accepted] = terms.accepts
      assert.equal(accepted.amount, '20000')
      const signed = await new Client(account).createPaymentPayload(2, accepted)
      const sign = payload => ({ 'Payment-Signature': encodePaymentSignatureHeader({
        ...signed, accepted, resource: terms.resource, payload,
      }) })
      const invalid = sign({ ...signed.payload, signature: '0x' + 'f'.repeat(130) })
      assert.equal((await request(invalid)).status, 402)
      const payment = sign(signed.payload)
      const settled = await request(payment)
      assert.equal(settled.status, 200)
      const result = decodePaymentResponseHeader(settled.headers.get('Payment-Response'))
      assert.equal(result.transaction, transaction)
      assert.equal(result.amount, '20000')
      assert.equal((await request(payment)).status, 402)
    } finally { booth.close() }
  }
  assert.equal(calls, 6)
  assert.equal(writes, 2)
  console.log('MPP, 402-mcp, Cashu, Bazaar and x402 v2 passed with local Lightning and simulated chain I/O')
} finally { globalThis.fetch = fetch }
