# Let AI agents discover and pay for an API

toll-booth runs on the seller's side. A buyer needs a client that understands an offered method, a spending policy and access to a suitable wallet. Starting with a known URL, the agent can inspect prices without creating an invoice.

## Discover prices without spending

With `discovery: true`, request `GET /.well-known/toll-booth`. The example below reads a local catalogue from the same middleware a server would mount. It never contacts a mint.

```js
import { Booth, memoryStorage } from '@forgesworn/toll-booth'

const notes = [] // Persist these in production: each is the only copy of a payment.
const booth = new Booth({
  adapter: 'web-standard', storage: memoryStorage(),
  upstream: 'http://localhost:8080', pricing: { '/forecast': 10 },
  lnurlcash: { mints: ['mint.example.org'], onNoteReceived: note => { notes.push(note) } },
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

[402-mcp](https://github.com/forgesworn/402-mcp) provides client tools for MCP hosts. Give the client a bounded wallet and keep seller credentials on the server.

## Publish an OpenAPI document

Supply a public OpenAPI 3.1 document as `openApi` in your booth configuration. Include an operation and response schema for each priced path. The booth serves the document at `GET /openapi.json` and adds `x-toll-price`. With `ietfPayment` enabled it adds [MPP discovery](https://mpp.dev/extensions/discovery) offers under `x-payment-info` for Lightning charges. Tiered and dynamic amounts are `null`. Always confirm the price with a fresh challenge.

Pass the document URL and `openApi: true` to `l402-discover` to read these offers without issuing an invoice or following external references. The [example document](../openapi.json) describes a fictional service. For stablecoin discovery see [x402 Bazaar](../payments/x402.md).

## Check client compatibility

Use the [402-mcp tool reference](https://github.com/forgesworn/402-mcp#readme) for the installed version. The following differences matter when choosing a client.

| Client or tool | What to expect |
| --- | --- |
| Ordinary HTTP client | Can read the public catalogue and 402. Supply a wallet and implement one of the offered challenge flows. |
| 402-mcp `l402-discover` | From 4.6.0, lists L402, MPP Lightning charges, LNURLcash, xcashu and exact USDC quotes from a mixed 402. Only L402 invoices are cached for payment. |
| 402-mcp `l402-fetch` | Supports L402 and MPP Lightning charges, and can present LNURLcash notes or Cashu tokens directly with a configured store and spending limits. |
| 402-mcp x402 v2 | Reports the USDC amount, network, recipient and Bazaar presence. Use a separate wallet to sign. The older custom payment tool uses a different format. |
| Browser simulation | Demonstrates all six flows locally. No wallet is connected. |

Keep automatic spending disabled until the service origin, selected method, invoice amount and daily budget have been checked. A client that can understand a challenge may still need a configured payer.
