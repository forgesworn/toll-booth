# Accept Bitcoin over Lightning with L402

A client asks for a priced resource. The booth replies with HTTP 402 and a `WWW-Authenticate` challenge containing a macaroon and a Lightning invoice. The client pays the invoice, then sends `Authorization: L402 <macaroon>:<preimage>` on the original request. Keep both parts private.

## Settle a test invoice

Run this in Node.js with the package installed. The preimage stays in memory. The simulator cannot move funds.

```js
import { Booth, memoryStorage, paymentSimulator } from '@forgesworn/toll-booth'

const backend = paymentSimulator()
const booth = new Booth({
  adapter: 'web-standard', backend, storage: memoryStorage(),
  upstream: 'http://localhost:8080', pricing: { '/forecast': 10 },
  defaultInvoiceAmount: 10
})
try {
  const url = 'https://example.org/forecast'
  const { l402 } = await (await booth.middleware(new Request(url))).json()
  const preimage = backend.settle(l402.payment_hash)
  const poll = new Request(new URL(l402.payment_url, url))
  const status = await (await booth.invoiceStatusHandler(poll)).json()
  console.log(status.paid, status.preimage === preimage)
} finally {
  booth.close()
}
```

Expect `true true`. No upstream call is needed to test invoice settlement. Use the [Express example](../examples/frameworks.md) to mount the invoice routes.

## Choose a backend

The seller can use Phoenixd, LND, Core Lightning, LNbits, BTCPay Server (beta) or a merchant-owned NWC connection. A BTCPay store must be connected to LND or Core Lightning. Stores on LNDhub are not supported, and stores on Phoenixd can hide a paid invoice. Only give the service the capabilities it needs. An NWC connection is a backend secret and should never come from a payer request. For a restart-safe configuration, keep the signing key and storage stable. [Operator guide](https://github.com/forgesworn/toll-booth/blob/main/docs/operations.md).
