# Use the IETF Payment draft with Lightning

This implementation targets the expired `draft-ryan-httpauth-payment-01` Internet-Draft. Confirm the exact draft version with your client. A charge is associated with a request. Clients send the resulting credential with the Payment authentication scheme.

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

A session holds a deposit across requests. Enabling `ietfSession` also requires `ietfPayment` and a backend capable of `sendPayment()` for refunds. The simulator above is for charges. Test closing, expiry and failed refunds before enabling sessions. [Operator guide](https://github.com/forgesworn/toll-booth/blob/main/docs/operations.md).
