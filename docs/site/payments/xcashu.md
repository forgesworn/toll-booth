# Accept Cashu in one request with xcashu

The 402 response advertises the amount, unit and accepted mints. A compatible client attaches a token directly in `X-Cashu` on the retry. This saves the separate redemption call.

The [NUT-24](https://cashubtc.github.io/nuts/24/) header contains a [NUT-18](https://cashubtc.github.io/nuts/18/) `creqA` request with base64url-encoded CBOR. Read it with `decodePaymentRequest` from `@cashu/cashu-ts`. The client replies with `X-Cashu: cashuB…`. The booth checks the mint, unit and offered value before attempting a swap.

When upgrading from 6.7.1, update buyers first. [402-mcp 4.6.0](https://github.com/forgesworn/402-mcp/releases/tag/v4.6.0) accepts CBOR and the older JSON payload. For a JSON-only buyer, temporarily set `legacyJson: true` inside `xcashu`. This option changes only the offer.

## Inspect a direct-header challenge

```js
import { Booth, memoryStorage } from '@forgesworn/toll-booth'

const received = [] // Persist these in production: the swapped proofs are the payment.
const booth = new Booth({
  adapter: 'web-standard', storage: memoryStorage(),
  xcashu: { mints: ['https://mint.example.org'], unit: 'sat', onProofsReceived: proofs => { received.push(...proofs) } },
  pricing: { '/forecast': 10 }, upstream: 'http://localhost:8080'
})
try {
  const response = await booth.middleware(new Request('https://api.example.org/forecast'))
  console.log(response.status, response.headers.has('X-Cashu'))
} finally {
  booth.close()
}
```

Expect `402 true`. This fixture never submits proofs. For real traffic configure trusted mint URLs and make `onProofsReceived` store the swapped proofs durably; they are the only copy of the payment. Check the unit of every price. A USD-denominated mint needs a USD price in cents. Test mint outages and duplicate spends with test funds.

Compare [Cashu redemption](cashu.md) if the buyer needs an L402 credential.
