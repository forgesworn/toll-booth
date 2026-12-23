import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import SwaggerParser from '@apidevtools/swagger-parser'
import Ajv from 'ajv/dist/2020.js'
import { Booth, memoryStorage, paymentSimulator } from '@forgesworn/toll-booth'

const api = await SwaggerParser.validate('openapi.yaml', { resolve: { external: false } })
const validator = new Ajv()
function check(schema, value) {
  assert.ok(schema, 'Missing schema')
  assert.ok(validator.validate(schema, value), validator.errorsText())
}

const create = api.paths['/create-invoice'].post
const status = api.paths['/invoice-status/{paymentHash}'].get
const redeem = api.paths['/cashu-redeem'].post
const resource = api.paths['/api/resource'].get
const origin = 'http://example.invalid'
function post(operation, path, body) {
  check(operation.requestBody.content['application/json'].schema, body)
  return new Request(origin + path, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })
}

async function read(operation, response, expectedStatus) {
  assert.equal(response.status, expectedStatus)
  const type = response.headers.get('content-type').split(';')[0]
  const value = type === 'application/json' ? await response.json() : await response.text()
  check(operation.responses[expectedStatus].content[type].schema, value)
  return value
}

const backend = paymentSimulator()
const upstream = createServer((_req, res) => res.end('ok'))
upstream.listen(0, '127.0.0.1')
let booth
try {
  await once(upstream, 'listening')
  booth = new Booth({
    backend, storage: memoryStorage(), adapter: 'web-standard',
    rootKey: randomBytes(32).toString('hex'), strictPricing: true,
    upstream: `http://127.0.0.1:${upstream.address().port}`,
    pricing: { '/api/resource': 1 }, defaultInvoiceAmount: 1,
    redeemCashu: async token => {
      if (token === 'pending') throw new Error('Simulated mint outage')
      return 1
    },
  })

  const invoice = await read(create, await booth.createInvoiceHandler(post(create, '/create-invoice', { amountSats: 1 })), 200)
  const payment = new URL(invoice.payment_url, origin)
  const poll = request => booth.invoiceStatusHandler(request)
  assert.equal((await read(status, await poll(new Request(payment)), 200)).paid, false)
  await read(status, await poll(new Request(origin + payment.pathname)), 404)
  await read(status, await poll(new Request(payment, { headers: { Accept: 'text/html' } })), 200)
  backend.fail(true)
  const failed = await read(status, await poll(new Request(payment)), 200)
  assert.ok(failed.paid === false && failed.check_failed === true)
  backend.fail(false)
  const preimage = backend.settle(invoice.payment_hash)
  const paid = await read(status, await poll(new Request(payment)), 200)
  assert.equal(paid.paid, true)
  assert.ok(paid.preimage === preimage && paid.token_suffix === preimage)

  const url = origin + '/api/resource'
  const offer = async () => {
    const response = await booth.middleware(new Request(url))
    assert.ok(response.headers.get('www-authenticate')?.startsWith('L402 '))
    return (await read(resource, response, 402)).l402
  }
  const submit = (l402, token) => booth.cashuRedeemHandler(post(redeem, '/cashu-redeem', {
    token, paymentHash: l402.payment_hash, statusToken: l402.status_token,
  }))
  const challenge = await offer()
  const settlement = await read(redeem, await submit(challenge, 'simulated'), 200)
  assert.equal(settlement.credited, 1)
  assert.equal((await read(redeem, await submit(challenge, 'simulated'), 200)).credited, 0)
  const response = await booth.middleware(new Request(url, {
    headers: { Authorization: `L402 ${challenge.macaroon}:${settlement.token_suffix}` },
  }))
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'ok')
  const unconfirmed = await offer()
  await read(redeem, await submit(unconfirmed, 'pending'), 202)
  const held = await read(status, await poll(new Request(new URL(unconfirmed.payment_url, origin))), 200)
  assert.ok(held.paid === false && held.cashu_pending === true)
  console.log('PASS OpenAPI payment handlers, status pages, L402 and Cashu')
} finally {
  booth?.close()
  upstream.close()
}
