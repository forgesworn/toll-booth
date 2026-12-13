# Price discovery and receipts

Set `discovery: true` or `receipts: true` independently on `Booth` or `createTollBooth()`. Each option reserves one path at the middleware. Route these paths through the same middleware as your paid endpoints. Both options default to off.

## Discover prices

`GET /.well-known/toll-booth` returns a JSON catalogue. It lists the configured routes, default and named tiers, eligible payment methods for each price, volume discounts, and the fallback price for unmatched routes. A null fallback means unpriced routes pass through. The `sats` field counts satoshis and `usd` counts US cents. For LNURLcash, look for `type: "lnurlcash"` in `methods` and check its `mints` array of accepted hosts.

This public catalogue describes configuration. It creates no invoice and makes no wallet or mint availability check. Enable it only when the listed route names, prices and mint hosts are public. With discovery enabled, a HEAD request on a priced route returns a 402 price probe without consuming a free allowance or verifying a bearer credential.

## Quote and meter a request

When `dynamic` is true, use the catalogue as a starting price. Send the same tier and pricing inputs on the quote and paid request. Use HEAD for a lightweight probe when the pricing rule treats HEAD the same as the operation. The full 402 includes the computed `price` when a resolver is configured.

```ts
import type { PricingOptions } from '@forgesworn/toll-booth'

const metering: PricingOptions = {
  discovery: true,
  receipts: true,
  resolvePrice({ price, headers }) {
    const model = headers.get('x-model') ?? 'small'
    if (model !== 'small' && model !== 'large') throw new Error('Unknown model')
    return price.sats! * (model === 'large' ? 4 : 1)
  },
  measureCost({ headers, estimate }) {
    const tokens = headers.get('x-usage-tokens')
    if (!tokens || !/^\d+$/.test(tokens)) return estimate
    return Math.ceil(Number(tokens) / 100)
  },
}
```

Spread these options into a booth with sat-priced routes. The upstream must use the same model selector and generate its own usage header. Never trust a client-supplied token count, cost or complexity score. A resolver receives the path, method, tier, base price and filtered headers. Return a positive integer in sats or an object with positive integer `sats` and/or `usd` fields. A rejected or invalid quote returns 400 before a payment is verified. Unpriced routes still pass through unless strict pricing is on.

The synchronous meter receives trusted response headers, status, estimate, currency, route, tier, elapsed milliseconds and optional bytes. Express measures the buffered body. Web Standard and Hono use Content-Length when available and measure elapsed time until the response is returned, preserving the stream. For streaming inference where usage arrives later, record the upstream request ID and reconcile using the core API at completion.

The meter applies to credit payments. A return value of `undefined` keeps the estimate. Without a meter, a valid upstream `X-Toll-Cost` supplies the actual cost. Additional charges stop at the remaining credit and cost must be a whole number from zero to ten times the estimate. Session and per-request charges are fixed. Free allowances have no wallet or receipt.

## Read a receipt and balance

An authenticated paid request with receipts enabled returns two client headers.

- `X-Payment-Receipt` contains base64url JSON with a request ID, method, currency, payment mode, estimate, charged units, creation time in Unix milliseconds, status and any associated balance.
- `X-Receipt-Token` is a secret for read-only access. Keep it out of URLs and logs. Send `Authorization: Receipt <token>` on `GET /.well-known/toll-booth/receipt` for the receipt and current balance. Missing, unknown and expired tokens return 401. The receipt ID alone grants no access.

These receipts describe the local debit. Check the issuer directly when proof of external settlement is required. IETF Payment keeps its separate `Payment-Receipt` header.

For LNURLcash, present the note once in `X-LNURLcash`. The merchant must securely retain the rotated note via `onNoteReceived`. The receipt contains neither note. Use the read-only token to check a charge without presenting the spent note again. The balance is ledger credit, and the receipt does not let a caller spend it or withdraw change. Use exact-value notes unless you have a separate arrangement for residual credit.

## Recover an interrupted request

With receipts enabled the engine records a pending entry alongside the debit and forwards its ID as `X-Toll-Request-Id`. Have the upstream record this ID and the work performed. The built-in adapters finalise on a returned response, including a returned HTTP error. Set a meter if your upstream waives charges on some status codes. A network failure or thrown meter leaves a pending debit. A pending entry may also be an in-flight request.

1. Call `booth.pendingPayments()` in trusted operator code. Match the ID against upstream records and confirm the request is no longer running.
2. Verify actual usage before calling `booth.resolvePayment(id, actualCost)` in that entry's currency. For credit mode, zero restores all estimated credits. For session or per-request mode only the original estimate can be confirmed.
3. Check the returned final receipt. An unknown ID, invalid cost or repeated resolution returns `undefined`. Resolution only adjusts the local ledger. It never replays an API request, rotates a note or sends a payment.

Both methods also exist on the engine returned by `createTollBooth()`. Custom adapters call `engine.complete(result, { headers, status, elapsedMs, bytes })` on the proxy result before returning its client headers. A custom storage backend must implement `receipts` with atomic ledger writes.

Use SQLite for restart recovery. In-memory receipts disappear on close. Booth's hourly pruning removes final receipts older than `invoiceMaxAgeMs` (default 24 hours), measured from creation. Pending entries are retained for review. If pruning is disabled, arrange your own retention. Direct engine users call `storage.pruneStaleRecords(maxAgeMs)` themselves.

## OpenAPI

```ts
import { pricingFromOpenApi, withPaymentMetadata } from '@forgesworn/toll-booth'

const spec = { openapi: '3.1.0', paths: { '/read': { get: { responses: { 200: { description: 'OK' } } } } } }
const documented = withPaymentMetadata(spec, { '/read': { default: 5, large: 20 } })
const pricing = pricingFromOpenApi(documented)
```

The exporter copies the document, adds `x-toll-price` on each priced path and supplies missing 402 responses. The importer accepts the same extension on a path or operation. A price applies to all methods on that path. Conflicting prices, invalid prices and priced templates such as `/books/{id}` are rejected. Use literal routes and resolve external references before importing.
