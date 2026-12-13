# Use the IETF Payment draft with Lightning

This implementation targets the expired [draft-ryan-httpauth-payment-01](https://datatracker.ietf.org/doc/draft-ryan-httpauth-payment/). A charge is associated with a request. Clients send the resulting credential with the Payment authentication scheme.

The [Machine Payments Protocol (MPP)](https://mpp.dev/protocol) now points to [draft-httpauth-payment-01](https://datatracker.ietf.org/doc/draft-httpauth-payment/). Both names end in `-01`. Check the full name and the [Lightning method](https://mpp.dev/payment-methods/lightning) your client implements.

With toll-booth 6.7.1 and `mppx` 0.22.14, we tested a simulated charge using the default `Authorization` header. The client parsed the challenge, serialised the credential and read the success receipt. Replaying the credential returned 402. This test used a simulated preimage and a local upstream stub. Real wallet payments and sessions need separate tests. The booth does not implement the newer [Payment-Authorization option](https://mpp.dev/protocol/credentials) for APIs that already use `Authorization`.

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
