# Charge per request with HTTP 402

Put a price on a route with TypeScript, then see the exact challenge a client receives. This exercise uses a simulated Lightning backend and in-memory storage. It needs Node.js 22.13 or later and no wallet.

## Try the local demo

Run `npx @forgesworn/toll-booth demo` and use the address printed in the terminal. Request jokes until the free allowance runs out. Check the 402 response before paying with the simulator.

## Add a gate to an existing HTTP service

Run `npm install @forgesworn/toll-booth`. Save this as `probe.mjs` and run `node probe.mjs`. An unpaid request stops at the booth, so you can inspect the response before starting the upstream.

```js
import { Booth, memoryStorage, paymentSimulator } from '@forgesworn/toll-booth'

const booth = new Booth({
  adapter: 'web-standard',
  backend: paymentSimulator(),
  storage: memoryStorage(),
  upstream: 'http://localhost:8080',
  pricing: { '/forecast': 10 },
  discovery: true,
  receipts: true
})
try {
  const request = new Request('https://example.org/forecast', { method: 'HEAD' })
  const response = await booth.middleware(request)
  console.log(response.status, response.headers.get('X-L402-Price-Sats'))
} finally {
  booth.close()
}
```

Expect `402 10`. Here 10 sats is the cost of one request. The invoice can buy a larger balance. In a real service keep the booth alive across requests and close it at shutdown.

## Choose the next step

- [Express and Hono](../examples/frameworks.md) for a Node server.
- [Cloudflare Workers](../guides/workers.md) for a Web Standard handler.
- [Payment methods](../guides/payment-methods.md) for wallet and mint requirements.
- [Agent discovery](agent-integration.md) for public quotes and receipt lookup.

Before accepting money, choose a real backend, route only the intended paths, configure durable storage and protect the upstream from direct access. See [configuration](configuration.md).
