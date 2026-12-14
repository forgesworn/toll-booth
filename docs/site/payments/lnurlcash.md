# Accept LNURLcash bearer notes

A note is a withdraw URL containing a secret. With the proposed [LUD-25](https://github.com/lnurl/luds/pull/301) flow, a mint rotates the secret into the seller's control. A second presentation of the old secret cannot buy another request.

## Configure accepted mint hosts

Use `lnurlcash.mints` and a price in sats. This challenge-only fixture needs no Lightning node or live mint. Run it with Node after the [quick start](../docs/quickstart.md).

```js
import { Booth, memoryStorage } from '@forgesworn/toll-booth'

const notes = [] // Persist these in production: each is the only copy of a payment.
const booth = new Booth({
  adapter: 'web-standard',
  storage: memoryStorage(),
  lnurlcash: { mints: ['mint.example.org'], requireSignature: true, onNoteReceived: note => { notes.push(note) } },
  pricing: { '/forecast': 10 },
  upstream: 'http://localhost:8080',
  discovery: true, receipts: true
})
try {
  const response = await booth.middleware(new Request('https://api.example.org/forecast'))
  const { lnurlcash } = await response.json()
  console.log(response.status, lnurlcash.amount, lnurlcash.methodDetails.mints)
  console.log(response.headers.get('X-LNURLcash')?.startsWith('lnurlcashreq1'))
} finally {
  booth.close()
}
```

The challenge includes the decimal string `"10"`, the allowed host and a payment request prefixed with `lnurlcashreq1`. The payer answers with an actual bearer note URL in `X-LNURLcash`. Never paste a real URL into a browser demo, agent chat, trace or bug report.

## Receive and retain the replacement

Before going live, configure `onNoteReceived` to save the rotated note securely and durably. The booth does not wait for an async callback or retry failures. Monitor persistence errors and plan for interruption. The replacement secret controls the value. Keep it recoverable even if local crediting fails. A failed request can still involve a successful mint operation. Reconcile the mint and your own records before any retry.

`requireSignature: true` requires a certified note and certified replacement. Confirm that your mint supports this. The library understands the newer `c` and older `sig` certificate shapes. See [Moneyer](https://github.com/forgesworn/moneyer) for an example mint and [Notecase](https://github.com/forgesworn/notecase) for a wallet.

Prefer an exact-value note. A receipt can report leftover credit but cannot withdraw change or authorise another spend. To sweep a received note, see [meltNoteToLightning](https://github.com/forgesworn/toll-booth#lnurlcash-bearer-notes-via-proposed-lud-25). Test settlement and recovery with disposable fixtures before accepting value.
