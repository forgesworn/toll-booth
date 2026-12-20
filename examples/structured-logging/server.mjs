import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import { Booth, memoryStorage, paymentSimulator } from '@forgesworn/toll-booth'

// Only log a fixed event name and the library's timestamp. Never spread the event.
function record(event, timestamp) {
  process.stdout.write(JSON.stringify({ event, timestamp }) + '\n')
}

async function run() {
  const upstream = express()
  upstream.get('/hello', (_req, res) => res.json({ greeting: 'Hello!' }))
  const origin = upstream.listen(0, '127.0.0.1')
  let booth, server
  try {
    await once(origin, 'listening')
    const backend = paymentSimulator()
    booth = new Booth({
      adapter: 'express',
      backend,
      rootKey: randomBytes(32).toString('hex'),
      storage: memoryStorage(),
      pricing: { '/hello': 1 },
      defaultInvoiceAmount: 1,
      strictPricing: true,
      upstream: `http://127.0.0.1:${origin.address().port}`,
      onChallenge: ({ timestamp }) => record('challenge', timestamp),
      onPayment: ({ timestamp }) => record('payment', timestamp),
      onRequest: ({ timestamp }) => record('request', timestamp),
    })

    const app = express()
    app.get('/hello', booth.middleware)
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')

    // Exercise the callbacks without a wallet or a public settlement endpoint.
    const url = `http://127.0.0.1:${server.address().port}/hello`
    const challenge = await fetch(url)
    if (challenge.status !== 402) throw new Error()
    const { l402 } = await challenge.json()
    const preimage = backend.settle(l402.payment_hash)
    const paid = await fetch(url, {
      headers: { Authorization: `L402 ${l402.macaroon}:${preimage}` },
    })
    if (paid.status !== 200 || (await paid.json()).greeting !== 'Hello!') throw new Error()
  } finally {
    server?.close()
    origin.close()
    booth?.close()
  }
}

try {
  await run()
} catch {
  console.error('The local payment example failed.')
  process.exitCode = 1
}
