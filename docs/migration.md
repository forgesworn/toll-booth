# Migration Guide

## Upgrading from 7.2.0

If a payer pays one invoice with both Cashu and Lightning, you can now credit both payments. By default only the first is credited, as before.

- **To credit both:** set `creditBothPayments: true` on `Booth`. With Hono, set it on both `createTollBooth()` and `createPaymentApp()`. If you pass your own `rails`, set it on `createL402Rail()` as well. If only one of them has it, only the first payment is credited. Do this only if `redeemCashu` never pays the booth's own invoice. If it does, for example by melting the token into that invoice, there is only one payment, and the payer could be credited for it twice. Before you turn the setting on, let unfinished redemptions finish and stop every process that runs an earlier version or runs without it. A redemption that was ever tried without the setting is credited as one payment, and so is any invoice issued before this upgrade.
- **Custom backends:** the booth now calls `checkInvoice()` once after a Cashu redemption, without making the payer wait, and prints a warning if the invoice is paid as well.
- **Custom storage:** `creditBothPayments` needs the new optional method `settleSecondCredit()`, and refuses to start without it. With the setting on, the booth also passes a fifth argument to `settleWithCredit()`, a fourth to `claimForRedeem()` and a third to `tryAcquireRecoveryLease()`. The comments on `StorageBackend` say what to store, and when to refuse a second credit. If your storage ignores these arguments, some or all second payments are not credited. If you do not use the setting, nothing changes. SQLite storage adds a column to its `invoices`, `claims` and `settlements` tables, and a trigger on `claims`, when it opens. If that fails, the booth does not start and those tables stay as they were. 7.2.0 can still use the database after the upgrade.
- **`onPayment`:** credit added by a request is now reported even if that request is refused, for example because it costs more than the balance. Before, such a payment was never reported. A custom rail must return `settlement` for this. With `creditBothPayments`, one invoice can send two events with the same `paymentHash`, one with `rail: 'cashu'` and one with `rail: 'l402'`. If you record payments by hash alone, use the hash and `rail` together, or the second is lost.
- **Direct callers of `handleCashuRedeem()`, `createExpressCashuHandler()` or `createWebStandardCashuHandler()`:** pass the Lightning backend as `backend` to get the warning, and `creditBothPayments` if you use it. `Booth` and the Hono payment app do so already. `handleCashuRedeem()` does not check that your storage has `settleSecondCredit()`; the other two do.

---

## Upgrading from 7.1.1

No API was removed, but check these before you upgrade:

- **Backend URLs:** the Phoenixd, LND, Core Lightning and LNbits backends no longer follow redirects. Configure the final URL.
- **Credentials:** a Core Lightning `rune` or LNbits `apiKey` that cannot be sent as an HTTP header is rejected when you construct the backend. LNbits payment lookups no longer pick up a changed `apiKey` in a config object already in use; to change the key, construct a new backend.
- **Direct `checkInvoice()` calls:** the LND and NWC backends throw when a lookup fails, where they used to return `{ paid: false }`. When the wallet reports this invoice as settled but the preimage is missing or does not match, NWC returns `{ paid: true }`. Without a matching preimage, the payment hash and the invoice in the answer must each be for this invoice, and it throws if either is for another one or the invoice cannot be read. It also throws if the answer is empty, reports a payment without naming the invoice, or gives a `settled_at` above 0 with a `state` other than `settled`. If the answer has no `state`, a `settled_at` above 0 now counts as paid. The Core Lightning backend throws when the invoice status is not one it knows. For an invoice the node does not know, the built-in backends now add `notFound: true` to `{ paid: false }`.
- **Custom backends:** return `notFound: true` with `paid: false` when the node does not know the invoice, and throw when it cannot answer. Invoice status then returns `check_failed: true` and the payer is told not to pay again. The same happens if `paid` is anything but `true` or `false`; values such as `1` used to count as paid. A `preimage` that does not match the payment hash is no longer passed on to the payer. `notFound` is typed as an optional boolean. If your backend already returns a property of that name with another type, rename or convert it, or TypeScript will reject the backend.
- **Cashu redemption:** `/cashu-redeem` answers 500, not 400, when `redeemCashu` returns more than the credit the invoice grants, because the mint has already taken the token. While a redemption is unconfirmed, invoice status returns `cashu_pending: true`.
- **Custom storage:** `hasPendingClaim(paymentHash)` is a new optional method. Add it if `pendingClaims()` is slow, because payment pages ask every few seconds. If your storage already has a method of that name, it must now return whether the payment has an unsettled claim. `pendingClaims()` is then no longer used for this, even if `hasPendingClaim()` throws. If Cashu is on and the method in use throws, invoice status fails for unpaid invoices. If you prune storage yourself, call `pruneStaleRecords()` before `pruneExpiredInvoices()`, as Booth now does, so an unresolved Cashu claim goes together with its invoice. In your own storage, `pruneStaleRecords()` must keep an unresolved claim until the maximum age after its last lease ended, not after the claim was made. SQLite storage now does this. Each time Booth starts, it retries unresolved claims whose lease has ended, one at a time. Each retry starts a new lease, so a service that restarts more often than `invoiceMaxAgeMs` can keep retrying a claim. A `redeemCashu` call that never finishes holds up the claims after it, so give it a timeout. SQLite storage also refuses `claimForRedeem()` for an invoice it does not hold; do the same if several processes share your storage.
- **Proxies:** Core Lightning lookups use `POST /v1/listinvoices`. LNbits health checks use `GET /api/v1/wallet`.
- **Proxies that change `payment_url`:** the payment page puts its own mount path in front of `payment_url` only if that is exactly `/invoice-status/<payment_hash>?token=<token>`, with the `payment_hash` from the same answer and a token of 64 lowercase hex characters. It opens anything else as it is. If an address of that form is meant to open at the root of the site, return it as an absolute URL. The new page calls `/create-invoice` and `/cashu-redeem` under the same path as the page before it, which it reads from the browser's session storage. If it finds nothing there, for example on another origin, it uses the part of its own path before `/invoice-status/`, or the root if its path has no such part. So keep `/invoice-status/` in the address, and serve both endpoints under the path in front of it.
- **Payment page:** choosing another amount opens the new invoice's `payment_url` instead of updating the current page. The Lightning options are hidden while a Cashu token is unconfirmed, to reduce the risk of paying twice; the payer can bring them back after a warning. The page checks the invoice again before it asks a wallet to pay or sends a Cashu token, and pays nothing if that check gets no answer. A wallet is not asked to pay if the answer takes more than 10 seconds. If the service cannot check for a Lightning payment, or answers that late, the page asks the payer before it sends a Cashu token. This makes paying twice less likely but cannot rule it out; [Diagnostics and reconciliation](operations.md#diagnostics-and-reconciliation) lists the limits. If a payment is confirmed before its token is ready, the page says so and keeps checking. If you serve invoice status from an endpoint of your own, answer 200 with `paid` as `true` or `false`; the page used to accept any status code and values such as `1`. If you call `renderPaymentPage()` yourself, it now acts on two optional booleans, `checkFailed` and `cashuPending`. If the object you pass already has a property with either name for another purpose, rename or omit it.
- **Smaller payment page changes:** the page remembers in the browser's session storage that a wallet may have paid. The highlighted amount is the one being paid, not always the first, and only one is highlighted. A custom Cashu endpoint that answers `pending` with an amount is no longer shown as paid. On a page that started without a macaroon, one sent by a custom Cashu endpoint now makes the access token even if the settlement secret arrives in a separate answer. A page for a payment without a preimage no longer states a credit amount.

---

## v6 to v7

**Breaking change:** `xcashu.onProofsReceived` and `lnurlcash.onNoteReceived` are required.

### Why

After the mint swap, the proofs the xcashu rail receives are the only copy of the payment, and so is the replacement note the LNURLcash rail rotates into. Without the callback they were not kept anywhere once the request ended.

### What to change

For xcashu, pass `onProofsReceived(proofs, mintUrl, amount)`; for LNURLcash, pass `onNoteReceived(note)`. Store what they receive durably, or melt or forward it. `Booth`, `createXCashuRail()` and `createLnurlcashRail()` now throw at construction without them. The rails still do not await the callbacks, but a thrown error or rejected promise is now logged, without the proofs or note.

---

## v5 to v6

**Breaking change:** the payer-side NWC flow was removed. NWC is now only the operator's own Lightning backend, built on `@forgesworn/nwc-kit`.

### What was removed

- The `nwcPayInvoice` option, the `POST /nwc-pay` route, and the NWC choice on the payment page. toll-booth never accepts a payer's NWC connection URI: it is a bearer-equivalent wallet credential and stays with the wallet owner.
- `createExpressNwcHandler` and `createWebStandardNwcHandler`, and the `nwcPay` option of the Hono `createPaymentApp()`.

### What to change

Delete any use of those options and routes. Clients pay through the rails you enable (Lightning invoice, Cashu, xcashu, LNURLcash, x402, IETF Payment). If you used `nwcBackend()` as your Lightning backend, it keeps working; load its `nwcUrl` from a private file as shown under v1 to v2 below.

---

## v4 to v5

**Breaking changes:** IETF Payment credential format, `X402Facilitator` interface, `RailVerifyResult` shape. <!-- gitleaks:allow -- false-positive type name -->

### Why

v5 is a security-hardening release. A full review of the payment flow found that stateless credentials were not bound to the route they paid for, top-up proofs could be replayed for extra credit, and currency mismatches could resolve to a zero cost. v5 closes these at the protocol level, which requires format changes.

### What to change

**IETF Payment clients:** charge credentials now carry a `resource` field bound into the HMAC challenge. Credentials minted before v5 are rejected — clients must request a fresh challenge. Session top-up payment hashes are single-use; retrying a top-up requires a new invoice.

**Custom x402 facilitators:** `verify()` now receives the full payment requirements as a second argument. Check `amount`, `network`, `asset` and `payTo` against it (the built-in rail also enforces these around your callback):

```typescript
// v4
verify: async (payload) => { /* ... */ }

// v5
verify: async (payload, requirements) => { /* ... */ }
```

**Custom payment rails:** `RailVerifyResult` gains `amountPaid`. Populate it so the engine can reject underpaid settlements; omitting it disables that check for your rail.

### Behaviour changes (non-breaking)

- Request paths are normalised before pricing lookup (`/api/joke/` and `/api/joke` are priced identically). If you relied on trailing-slash variants being unpriced, set `strictPricing: true` and price the canonical path.
- A one-time startup warning is printed when pricing is configured and `strictPricing` is off.
- x402 (USD) credentials on sats-only routes (and vice versa) are now challenged instead of proxied at zero cost.

---

## v3 to v4

**Breaking change:** the npm package was renamed from `@thecryptodonkey/toll-booth` to `@forgesworn/toll-booth`.

### What to change

Install the new package, remove the old one, and update every import path:

```typescript
// v3
import { Booth } from '@thecryptodonkey/toll-booth'
import { phoenixdBackend } from '@thecryptodonkey/toll-booth/backends/phoenixd'

// v4 and later
import { Booth } from '@forgesworn/toll-booth'
import { phoenixdBackend } from '@forgesworn/toll-booth/backends/phoenixd'
```

---

## v2 to v3

**Breaking change:** `RequestEvent` and `ChallengeEvent` no longer include the `clientIp` field.

### Why

v3 introduced privacy-by-design IP handling. IP addresses are now one-way hashed with a daily-rotating salt before any processing. Exposing raw IPs via event hooks contradicted this principle, so the field was removed.

### What to change

If your `onRequest` or `onChallenge` callbacks reference `event.clientIp`, remove those references:

```typescript
// v2
onRequest: (event) => {
  console.log(`${event.endpoint} from ${event.clientIp}`)
}

// v3
onRequest: (event) => {
  console.log(`${event.endpoint} | ${event.satsDeducted} sats`)
}
```

If you need client identification for analytics, use the `getClientIp` callback at the `Booth` level to hash or anonymise IPs yourself before they reach your logging pipeline.

### Other v3 changes (non-breaking)

- IP addresses are one-way hashed in free-tier tracking (no raw IPs stored in memory)
- Free-tier IP hashing uses a daily-rotating salt; hashes cannot be correlated across days

---

## v1 to v2

**Breaking change:** The old unauthenticated relay backend was replaced with a
proper NWC backend using NIP-44 encryption.

### What changed

| v1 | v2 |
|----|-----|
| `import { albyBackend } from '@forgesworn/toll-booth/backends/alby'` | `import { nwcBackend } from '@forgesworn/toll-booth/backends/nwc'` |
| `AlbyConfig` | `NwcConfig` |
| `albyBackend(config)` | `nwcBackend(config)` |
| Unauthenticated JSON relay transport | NIP-44 encrypted Nostr relay transport |
| Required `allowInsecureRelay: true` | Secure by default |

### Why

The v1 backend used an unauthenticated JSON relay transport that required an
explicit `allowInsecureRelay: true` opt-in. This was a stopgap; the v2 backend
uses authenticated NIP-44 encryption and the standard NIP-47 contract.

### What to change

```typescript
// v1
import { albyBackend } from '@forgesworn/toll-booth/backends/alby'

const backend = albyBackend({
  nwcUrl: 'nostr+walletconnect://...',
  allowInsecureRelay: true,
})

// v2
import { nwcBackend } from '@forgesworn/toll-booth/backends/nwc'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'

function loadNwcUri(file: string): string {
  const descriptor = openSync(file, 'r')
  let bytes: Buffer | undefined
  try {
    const info = fstatSync(descriptor)
    if (!info.isFile() || info.size === 0 || info.size > 8192) throw new Error('Invalid NWC URI file')
    if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) throw new Error('Run chmod 600 on the NWC URI file')
    bytes = Buffer.allocUnsafe(info.size)
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(descriptor, bytes, offset, bytes.length - offset, null)
      if (count === 0) throw new Error('NWC URI file changed while it was being read')
      offset += count
    }
    const extra = Buffer.allocUnsafe(1)
    try {
      if (readSync(descriptor, extra, 0, 1, null) !== 0) throw new Error('NWC URI file changed while it was being read')
    } finally {
      extra.fill(0)
    }
    return bytes.toString('utf8').trim()
  } finally {
    bytes?.fill(0)
    closeSync(descriptor)
  }
}

const backend = nwcBackend({
  nwcUrl: loadNwcUri(process.env.NWC_URI_FILE!),
})
```

The `nwcUrl` format is the same. Remove `allowInsecureRelay` as it is no longer
needed, and keep the bearer URI in a private secret file rather than source code
or a raw environment value.
