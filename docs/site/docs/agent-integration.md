# Let AI agents discover and pay for an API

toll-booth runs on the seller's side. A buyer needs a client that understands an offered method, a spending policy and access to a suitable wallet. Starting with a known URL, the agent can inspect prices without creating an invoice.

## Discover prices without spending

With `discovery: true`, request `GET /.well-known/toll-booth`. The example below reads a local catalogue from the same middleware a server would mount. It never contacts a mint.

```js
import { Booth, memoryStorage } from '@forgesworn/toll-booth'

const booth = new Booth({
  adapter: 'web-standard', storage: memoryStorage(),
  upstream: 'http://localhost:8080', pricing: { '/forecast': 10 },
  lnurlcash: { mints: ['mint.example.org'] },
  discovery: true, receipts: true
})
try {
  const url = 'https://example.org/.well-known/toll-booth'
  /** @type {import('@forgesworn/toll-booth').PriceCatalogue} */
  const catalogue = await (await booth.middleware(new Request(url))).json()
  console.log(catalogue.routes['/forecast'].default.price.sats)
  console.log(catalogue.methods.find(m => m.type === 'lnurlcash')?.mints)
} finally {
  booth.close()
}
```

Expect 10 and the host `mint.example.org`. Check route, tier, currency, mint and budget. A dynamic price needs a fresh quote using the same inputs. A 402 may offer a larger bundle of credits than the cost of a single request. Enforce the spending limit against the amount actually paid.

## Pay once and keep a receipt

1. Fetch the priced route. Select one supported challenge from the 402 response.
2. For [L402](../payments/lightning.md), verify the invoice and return its preimage with the macaroon. For [LNURLcash](../payments/lnurlcash.md), use an exact-value note from an accepted mint.
3. With `receipts: true`, retain `X-Payment-Receipt` and store `X-Receipt-Token` privately. Use `Authorization: Receipt <token>` at `GET /.well-known/toll-booth/receipt`. This gives read-only status and balance. It cannot spend credits.
4. Reconcile uncertain results before paying again. Never replay a note or assume an upstream operation is idempotent.

## Find a service

Operators can advertise public services with [402-announce](https://github.com/forgesworn/402-announce) on Nostr using kind 31402. A directory entry is a lead. Check the actual origin, terms and 402 response before paying.

[402-mcp](https://github.com/forgesworn/402-mcp) provides client tools for MCP hosts. Its L402 discovery tool reads the Lightning challenge. Check the installed client's support for other methods separately. Give the client a bounded wallet and keep seller credentials on the server.
