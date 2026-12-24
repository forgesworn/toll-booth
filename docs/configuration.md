# Configuration

## Booth constructor options

The `Booth` constructor accepts a config object with `adapter` plus all `BoothConfig` fields:

### Core options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `adapter` | `'express' \| 'web-standard'` | — | **Required.** Framework integration to use. For Hono, use `createHonoTollBooth()` directly instead. |
| `backend` | `LightningBackend` | — | Lightning node for invoice creation and status checks. Optional when using Cashu-only mode, x402, xcashu, or lnurlcash. |
| `pricing` | `Record<string, number \| PriceInfo \| TieredPricing>` | — | **Required.** Exact route path to cost: matching is exact after path normalisation (case-insensitive, trailing slash ignored), with no prefix or wildcard matching, so `'/api'` prices `/api` only. Values can be a number (sats), a `PriceInfo` object (`{ sats: 10, usd: 1 }`), or a tiered map (`{ default: 10, premium: 100 }`). |
| `upstream` | `string` | — | **Required.** URL to proxy authorised requests to. |
| `rootKey` | `string` | Random | Macaroon signing key (64 hex chars / 32 bytes). Auto-generated if omitted; **set a persistent key for production** or all macaroons are invalidated on restart. |
| `defaultInvoiceAmount` | `number` | `1000` | Default invoice amount in sats. Used as the route cost when `strictPricing` challenges an unpriced route. |
| `strictPricing` | `boolean` | `false` | When true, unpriced routes are challenged (402) instead of passing through free. Prevents mount-prefix mismatches from silently bypassing billing. |

### Storage

The default store and `sqliteStorage()` require [Node-API 10](https://nodejs.org/api/n-api.html#node-api-version-matrix) on Node.js. Use 22.14 or later in the 22.x series, or 23.6 or later. This includes SQLite with `dbPath: ':memory:'`. On older Node runtimes, SQLite fails before opening the database. The booth never switches storage automatically. An explicit `memoryStorage()` works on Node.js 22.13+ and loses its balances on restart.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `dbPath` | `string` | `./toll-booth.db` | SQLite database file path. Mutually exclusive with `storage`. |
| `storage` | `StorageBackend` | SQLite | Custom storage backend. Mutually exclusive with `dbPath`. Use `memoryStorage()` for tests. |
| `invoiceMaxAgeMs` | `number` | `86400000` (24h) | Maximum age of stored invoices before automatic pruning. Set to `0` to disable. |

### Discovery, pricing and operations

| Option | Default | Purpose |
| --- | --- | --- |
| `openApi` | unset | Serve a public OpenAPI 3.1 document with pricing and MPP Lightning offers at `/openapi.json`. Only supply fields intended for public disclosure. |
| `discovery` | false | Publish the route catalogue at `GET /.well-known/toll-booth`. |
| `receipts` | false | Issue `X-Payment-Receipt` and a private `X-Receipt-Token` for read-only lookup. |
| `resolvePrice` | unset | Quote a positive price using the normalised request and tier. |
| `measureCost` | unset | Reconcile eligible credit charges from trusted response metrics. |
| `persistStats` | false | Save aggregate usage by payment method and currency in a storage backend with a usage store. |

See [pricing and receipts](pricing-and-receipts.md) for units, callback examples, OpenAPI extensions and reconciliation.

### Free tier

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `freeTier` | `{ requestsPerDay: number }` or `{ creditsPerDay: number }` | — | Daily free allowance per IP. Request-count mode: each request costs one unit. Credit-based mode: each request costs the route price in sats. IPs are one-way hashed with a daily-rotating salt. |

### Credit system

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `creditTiers` | `CreditTier[]` | — | Volume discount tiers. Each tier specifies `amountSats` (what the user pays), `creditSats` (what they receive), and a `label`. Used by the payment page tier selector and `/create-invoice`. |

### Payment rails

At least one payment method is required. Multiple rails can be active simultaneously; the 402 challenge includes headers for all active rails.

| Option | Type | Description |
|--------|------|-------------|
| `x402` | `X402RailConfig` | Prices use cents. The v2 offer uses atomic units and CAIP-2 network IDs. Use `x402Facilitator(client)` with an SDK facilitator. Set `publicOrigin` for absolute URLs and optionally `bazaar(path, method)` for discovery. Check [x402 amount units](https://github.com/forgesworn/toll-booth/blob/main/docs/site/payments/x402.md) before settlement. Requires `receiverAddress`, `network`, and a `facilitator`. |
| `xcashu` | `XCashuConfig` | xcashu (NUT-18 CBOR offer) direct-header Cashu payments. Requires `mints` (array of accepted mint URLs) and `onProofsReceived(proofs, mintUrl, amount)`, which receives the swapped proofs: the only copy of the payment, so store them. Optional `unit` (default `'sat'`) and `legacyJson` (default `false`). |
| `lnurlcash` | `LnurlcashRailConfig` | LNURLcash bearer notes (proposed LUD-25, lnurl/luds#301) presented in an `X-LNURLcash` header. Requires `mints` (accepted mint hosts) and `onNoteReceived(note)`, which receives the replacement note: the only copy of the payment, so store it. Optional `unit` (default `'sat'`), `requireSignature` (default `false`; when on, the note's certificate, `c` or the older `sig`, must verify under the rule for its shape, and the replacement must come back certified) and `timeoutMs` (default `10000`). Works with mints from before and after the 29 Sep 2026 revision of LUD-25. |
| `ietfPayment` | `IETFPaymentConfig` | MPP Lightning charge using draft-httpauth-payment-01. Default `Authorization`. Set `header: 'Payment-Authorization'` for separate app credentials. `forwardBearer: true` also passes the app Bearer token to the configured proxy upstream in this mode. Requires `realm`. Optional `hmacSecret` (auto-derived from rootKey), `challengeExpirySecs` (default 900), `description`. Requires a Lightning backend. |
| `ietfSession` | `SessionConfig` | toll-booth session extension for streaming payments. Requires `ietfPayment` and a Lightning backend with `sendPayment()`. Optional `maxSessionDurationMs`, `maxDepositSats`, `sessionPruneIntervalMs`. |
| `redeemCashu` | `(token: string, paymentHash: string) => Promise<number>` | Cashu redemption callback. Returns credited amount in sats. Must be idempotent for crash recovery. Enables Cashu option on the payment page. |
| `creditBothPayments` | `boolean` | Default `false`: if a payer pays one invoice with both Cashu and Lightning, only the first payment is credited. `true` credits both. Set it only if `redeemCashu` never pays the booth's own invoice, or one payment could be credited twice. Custom storage needs `settleSecondCredit()`. [How it works](https://github.com/forgesworn/toll-booth/blob/main/docs/security.md#one-invoice-paid-twice). |

For MPP charges and sessions, custom storage must implement `paymentChallenges.put(id, paymentHash, expiresAt)` and `paymentChallenges.get(id)`. Use Unix milliseconds for expiry, return `undefined` for missing or expired entries and prune expired rows. Share the challenge and settlement stores across workers. The built-in memory and SQLite stores include this interface. Drain outstanding challenges before upgrading from a version without this store. Sessions also check this store. A deposit paid against a session challenge issued by an earlier version, or before a `memoryStorage()` restart, cannot open or top up a session and needs a manual refund. Session challenges expire within 15 minutes, so let them expire before upgrading.

NWC is configured through `nwcBackend()` as the operator's Lightning backend.
toll-booth never accepts a payer's NWC connection URI. An NWC URI is a
bearer-equivalent wallet credential and must remain on the wallet-owning side of
the connection. Generated applications read it from `NWC_URI_FILE`, which must
be a private `0600` regular file no larger than 8192 bytes; the URI itself is
never placed in generated environment configuration.

### Network and proxy

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `trustProxy` | `boolean` | `false` | Trust `X-Forwarded-For` / `X-Real-IP` headers for client IP. Enable only behind a trusted reverse proxy. XFF is resolved right-to-left (the entry appended by the closest proxy), so clients cannot spoof their IP by prepending entries. |
| `trustedProxies` | `string[]` | — | IPs or IPv4 CIDRs of trusted proxy hops (e.g. `['10.0.0.0/8']`). When set, those hops are skipped during right-to-left XFF resolution so multi-proxy chains still resolve to the real client. |
| `getClientIp` | `(request: unknown) => string` | — | Custom IP resolver for runtimes where the IP isn't in headers (Deno, Bun, Workers). |
| `upstreamTimeout` | `number` | `30000` | Proxy timeout in milliseconds. |
| `responseHeaders` | `Record<string, string>` | — | Extra headers added to every response. |

### Geo-blocking

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `blockedCountries` | `readonly string[]` | — | ISO 3166-1 alpha-2 country codes to block (403 Forbidden). The exported `OFAC_SANCTIONED` list is a static preset. Review the list for your own deployment. |
| `countryHeader` | `string` | `'CF-IPCountry'` | HTTP header containing the country code, typically set by a CDN or reverse proxy. |

### Service metadata

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `serviceName` | `string` | `'toll-booth'` | Human-readable name used in invoice descriptions and 402 response bodies. |
| `description` | `string` | — | Service description included in 402 response bodies (only when `serviceName` is set). |

### Invoice rate limiting

| Option | Type | Description |
|--------|------|-------------|
| `invoiceRateLimit` | `{ maxPendingPerIp: number }` | Limits the number of pending (unpaid) invoices per client IP. Rate-limit `/create-invoice` at the reverse proxy level too. |

### Event hooks

Three optional callbacks for observing the payment lifecycle. Fire synchronously in the request path; keep them fast.

| Option | Type | Description |
|--------|------|-------------|
| `onPayment` | `(event: PaymentEvent) => void` | Fired once for a payment: when `Booth` settles a Cashu token, when a request with a new proof adds credit, or when a request that pays only for itself is accepted. Added credit is reported even if that request is refused because it costs more than the balance; a custom rail must return `settlement` for this. The Hono payment app does not report Cashu tokens it settles. A payment is not reported if the process stops, or its storage fails, just after crediting it. With `creditBothPayments`, one invoice can send two events with the same `paymentHash`, one with `rail: 'cashu'` and one with `rail: 'l402'`. Event: `{ timestamp, paymentHash, amount, amountSats, currency, rail }`. `amount` is in sats or US cents; `amountSats` is 0 for a payment in US cents. |
| `onRequest` | `(event: RequestEvent) => void` | Fired on every authenticated or free-tier request. Event: `{ timestamp, endpoint, satsDeducted, remainingBalance, latencyMs, authenticated, currency, tier }`. |
| `onChallenge` | `(event: ChallengeEvent) => void` | Fired when a 402 payment challenge is issued. Event: `{ timestamp, endpoint, amountSats }`. |

## Subpath exports

Tree-shakeable imports for bundlers:

```typescript
// Core
import { Booth } from '@forgesworn/toll-booth'
import { createTollBooth } from '@forgesworn/toll-booth'

// Lightning backends
import { phoenixdBackend } from '@forgesworn/toll-booth/backends/phoenixd'
import { lndBackend } from '@forgesworn/toll-booth/backends/lnd'
import { clnBackend } from '@forgesworn/toll-booth/backends/cln'
import { lnbitsBackend } from '@forgesworn/toll-booth/backends/lnbits'
import { btcpayBackend } from '@forgesworn/toll-booth/backends/btcpay'
import { nwcBackend } from '@forgesworn/toll-booth/backends/nwc'

// Storage
import { sqliteStorage } from '@forgesworn/toll-booth/storage/sqlite'
import { memoryStorage } from '@forgesworn/toll-booth/storage/memory'

// Framework adapters
import { createExpressMiddleware } from '@forgesworn/toll-booth/adapters/express'
import { createWebStandardMiddleware } from '@forgesworn/toll-booth/adapters/web-standard'
import { createHonoTollBooth } from '@forgesworn/toll-booth/hono'

// Geo-blocking
import { OFAC_SANCTIONED } from '@forgesworn/toll-booth'
```

## Payment flow

```mermaid
sequenceDiagram
    participant C as Client
    participant T as toll-booth
    participant U as Upstream API

    C->>T: GET /api/resource
    T->>T: Check free tier
    alt Free tier available
        T->>U: Proxy request
        U-->>T: Response
        T-->>C: 200 + X-Free-Remaining header
    else Free tier exhausted
        T-->>C: 402 + Invoice + Macaroon
        C->>C: Pay the invoice (or redeem Cashu)
        C->>T: GET /api/resource<br/>Authorization: L402 macaroon:preimage
        T->>T: Verify macaroon + preimage
        T->>T: Settle credit + debit cost
        T->>U: Proxy request
        U-->>T: Response
        T-->>C: 200 + X-Credit-Balance header
    end
```

1. Client requests a priced endpoint without credentials
2. Free tier checked — if allowance remains, request passes through
3. If exhausted → **402** response with BOLT-11 invoice + macaroon
4. Client pays the Lightning invoice and gets its preimage, or redeems a Cashu token at `/cashu-redeem` (when `redeemCashu` is set) and gets a settlement secret
5. Client sends `Authorization: L402 <macaroon>:<preimage>`, with the settlement secret in place of the preimage after a Cashu redeem
6. Macaroon verified, credit deducted, request proxied upstream

This is the L402 flow. The other rails (xcashu, LNURLcash, x402 and IETF Payment) answer the same 402 with their own headers instead of steps 4 to 6; the README covers each rail.

## Hono payment app options

`createHonoTollBooth({ engine })` returns `createPaymentApp(config)`, which mounts `/create-invoice`, `/invoice-status/:paymentHash` and, optionally, `/cashu-redeem`. Its option names differ slightly from `Booth`:

| Option | Type | Description |
|--------|------|-------------|
| `storage` | `StorageBackend` | Required. Must be the same instance passed to `createTollBooth()`. |
| `rootKey` | `string` | Required. Must be the same value passed to `createTollBooth()`, or the auth middleware cannot verify the macaroons this app mints. |
| `tiers` | `CreditTier[]` | Required. Equivalent of `creditTiers` on `Booth`; use `[]` for none. |
| `defaultAmount` | `number` | Required. Equivalent of `defaultInvoiceAmount` on `Booth` and `createTollBooth()`; pass the same number to both. |
| `backend` | `LightningBackend` | Lightning backend used to create invoices. |
| `maxPendingPerIp` | `number` | Equivalent of `invoiceRateLimit.maxPendingPerIp`. |
| `cashuRedeem` | `(token, paymentHash) => Promise<number>` | Equivalent of `redeemCashu`; enables `/cashu-redeem`. |
| `creditBothPayments` | `boolean` | As on `Booth`. Set it only if `cashuRedeem` never pays the booth's own invoice. Set it on `createTollBooth()` too, or only the first payment is credited. |
| `serviceName` | `string` | Name used in invoice descriptions. Defaults to `'toll-booth'`. |
| `getClientIp` | `(c: Context) => string` | Custom client IP resolver. |
