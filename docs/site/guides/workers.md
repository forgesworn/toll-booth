# Gate an API on Cloudflare Workers

Use the Web Standard adapter and pass a Request to the middleware. Start with a challenge-only fixture on a local worker. Install the package and bundle with Node.js compatibility enabled. Deno and Bun can use the same handler shape.

```js
import { Booth, memoryStorage } from '@forgesworn/toll-booth'

const booth = new Booth({
  adapter: 'web-standard', storage: memoryStorage(),
  rootKey: '0123456789abcdef'.repeat(4), // disposable fixture only
  upstream: 'https://upstream.example.org', invoiceMaxAgeMs: 0,
  pricing: { '/forecast': 10 }, strictPricing: true, discovery: true,
  lnurlcash: { mints: ['mint.example.org'], onNoteReceived: () => {} } // fixture refuses notes below
})
export default {
  /** @param {Request} request */
  async fetch(request) {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 })
    if (request.headers.has('X-LNURLcash')) return new Response(null, { status: 400 })
    return booth.middleware(request)
  }
}
```

Ask for `/forecast` and expect a 402, then inspect `/.well-known/toll-booth`. This example refuses submitted notes. The fixed key and memory store are disposable. For a local runtime example see the [workerd test](https://github.com/forgesworn/toll-booth/tree/main/scripts/consumer).

## Before production

Workers can serve successive calls from different isolates. A memory ledger can disappear between requests. Use a durable, consistent implementation of the storage contract and provision the same random root key securely across instances. The contract is synchronous, so an asynchronous store such as KV cannot back it. The default Node SQLite driver targets Node hosts. Check your specific runtime, bundle and storage with a complete payment and restart test.

If accepting notes, implement secure replacement custody before lifting the fixture's note rejection. If adding Lightning, mount invoice creation and status handlers and test them through the deployed router.
