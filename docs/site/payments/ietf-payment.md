# Accept MPP Lightning charges

The booth implements the [Lightning charge](https://github.com/tempoxyz/mpp-specs/blob/main/specs/methods/lightning/draft-lightning-charge-00.md) flow from the [Machine Payments Protocol](https://mpp.dev/protocol), using [draft-httpauth-payment-01](https://www.ietf.org/archive/id/draft-httpauth-payment-01.txt). This is an Internet-Draft. The `ietfPayment` configuration name stays the same.

1. Read the `Payment` challenge in `WWW-Authenticate`. Choose `method="lightning"` and `intent="charge"`. Check the BOLT11 invoice, amount, network, hash and expiry against the quote and your spending policy.
2. Pay once. Echo the challenge and present the preimage in a `Payment` credential. Use `Authorization` by default. If the challenge specifies [Payment-Authorization](https://mpp.dev/protocol/credentials), send the credential there.
3. Read `Payment-Receipt` on success. The reference identifies the payment hash. A consumed credential cannot be used again, including after upstream failure. Reconcile an uncertain outcome before paying again.

For an API that uses Bearer authentication, set `header: 'Payment-Authorization'` inside `ietfPayment`. Express and Web Standard proxies strip payment credentials. Set `forwardBearer: true` in that same configuration only if the upstream should receive the app token.

The server checks the invoice against the charge and caps the expiry at the invoice deadline. Memory and SQLite record issued challenges. Use persistent storage and a stable secret across restarts. Custom storage must implement `paymentChallenges`. During migration, let existing charges and session challenges expire or finish on the old service before switching.

## Inspect an offer

```js
import { Booth, memoryStorage, paymentSimulator } from '@forgesworn/toll-booth'

const booth = new Booth({
  adapter: 'web-standard', storage: memoryStorage(),
  upstream: 'http://localhost:8080', pricing: { '/forecast': 10 },
  backend: paymentSimulator(), ietfPayment: { realm: 'api.example.org' }
})
try {
  const response = await booth.middleware(new Request('https://api.example.org/forecast'))
  console.log(response.status, response.headers.get('WWW-Authenticate')?.includes('Payment'))
} finally {
  booth.close()
}
```

Expect `402 true`. Keep a stable secret and a meaningful realm in a real deployment. Check challenge expiry and request binding before retrying.

## Streaming sessions

The toll-booth session extension holds a deposit across requests. The MPP compatibility test covers single charges only. Enabling `ietfSession` also requires `ietfPayment` and a backend capable of `sendPayment()` for refunds. The simulator above is for charges. Test closing, expiry and failed refunds before enabling sessions. [Operator guide](https://github.com/forgesworn/toll-booth/blob/main/docs/operations.md).
