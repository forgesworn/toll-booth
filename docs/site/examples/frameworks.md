# Express and Hono examples

Install `@forgesworn/toll-booth` and the framework you use. These examples use in-memory storage and simulated Lightning invoices so you can inspect 402 responses locally. They gate the literal path `/forecast`. Unpriced paths pass through by default.

## Express

Install `express`, save as `server.mjs` and run `node server.mjs`. Visit `http://127.0.0.1:3000/forecast`. The invoice endpoints go before the middleware.

```js
import express from 'express'
import { Booth, memoryStorage, paymentSimulator } from '@forgesworn/toll-booth'

const booth = new Booth({
  adapter: 'express', storage: memoryStorage(), backend: paymentSimulator(),
  upstream: 'http://localhost:8080', pricing: { '/forecast': 10 },
  discovery: true, receipts: true
})
const app = express()
app.use(express.json({ limit: '64kb' }))
app.get('/invoice-status/:paymentHash', booth.invoiceStatusHandler)
app.post('/create-invoice', booth.createInvoiceHandler)
app.use(booth.middleware)
app.listen(3000, '127.0.0.1')
```

## Hono

Install `hono`. The core engine and payment app share the signing key, backend and ledger. Hono serves paid content in its own handler. Mount the auth middleware on the discovery paths too if you enable those options.

```js
import { randomBytes } from 'node:crypto'
import { Hono } from 'hono'
import { createTollBooth, memoryStorage, paymentSimulator } from '@forgesworn/toll-booth'
import { createHonoTollBooth } from '@forgesworn/toll-booth/hono'

const shared = {
  backend: paymentSimulator(), storage: memoryStorage(),
  rootKey: randomBytes(32).toString('hex')
}
const engine = createTollBooth({
  ...shared, pricing: { '/forecast': 10 }, upstream: 'http://localhost:8080',
  defaultInvoiceAmount: 10
})
const gate = createHonoTollBooth({ engine })
const app = new Hono()
app.route('/', gate.createPaymentApp({ ...shared, tiers: [], defaultAmount: 10 }))
app.use('/forecast', gate.authMiddleware)
app.get('/forecast', c => c.json({ sky: 'clear' }))
export default app
```

A test can call `await app.request('/forecast')` on the default export. Expect HTTP 402 before payment. Switch to durable storage and a persistent root key before selling credits.
