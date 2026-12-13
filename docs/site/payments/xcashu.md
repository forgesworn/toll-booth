# Accept Cashu in one request with xcashu

For clients implementing NUT-24, the 402 response advertises the amount, unit and accepted mints. The client attaches a token directly in `X-Cashu` on the retry. This saves the separate redemption call.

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
