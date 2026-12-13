# Accept Cashu in one request with xcashu

The 402 response advertises the amount, unit and accepted mints. A compatible client attaches a token directly in `X-Cashu` on the retry. This saves the separate redemption call.

**Check the offer format first.** The [NUT-24](https://cashubtc.github.io/nuts/24/) header carries a payment request. For the `creqA` format, [NUT-18](https://cashubtc.github.io/nuts/18/) specifies base64url-encoded CBOR. The current booth sends base64url-encoded JSON with that prefix. The [402-mcp parser](https://github.com/forgesworn/402-mcp/blob/main/src/xcashu/parse.ts) understands this format. The standard `decodePaymentRequest` decoder in `@cashu/cashu-ts` 4.13.0 rejected the offer below from toll-booth 6.7.1. Check that your client can read the offer before sending any tokens.

## Inspect a direct-header challenge

```js
import { Booth, memoryStorage } from '@forgesworn/toll-booth'

const booth = new Booth({
  adapter: 'web-standard', storage: memoryStorage(),
  xcashu: { mints: ['https://mint.example.org'], unit: 'sat' },
  pricing: { '/forecast': 10 }, upstream: 'http://localhost:8080'
})
try {
  const response = await booth.middleware(new Request('https://api.example.org/forecast'))
  console.log(response.status, response.headers.has('X-Cashu'))
} finally {
  booth.close()
}
```

Expect `402 true`. This fixture never submits proofs. For real traffic configure trusted mint URLs and use `onProofsReceived` to secure the swapped proofs. Check the unit of every price. A USD-denominated mint needs a USD price in cents. Test mint outages and duplicate spends with test funds.

Compare [Cashu redemption](cashu.md) if the buyer needs an L402 credential.
