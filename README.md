# toll-booth

**Nostr:** [`npub1mgvlrnf5hm9yf0n5mf9nqmvarhvxkc6remu5ec3vf8r0txqkuk7su0e7q2`](https://njump.me/npub1mgvlrnf5hm9yf0n5mf9nqmvarhvxkc6remu5ec3vf8r0txqkuk7su0e7q2)

[![CI](https://github.com/forgesworn/toll-booth/actions/workflows/ci.yml/badge.svg)](https://github.com/forgesworn/toll-booth/actions/workflows/ci.yml)
[![MIT licence](https://img.shields.io/badge/licence-MIT-blue.svg)](./LICENSE)
[![Nostr](https://img.shields.io/badge/Nostr-Zap%20me-purple)](https://primal.net/p/npub1mgvlrnf5hm9yf0n5mf9nqmvarhvxkc6remu5ec3vf8r0txqkuk7su0e7q2)
[![npm](https://img.shields.io/npm/v/@forgesworn/toll-booth)](https://www.npmjs.com/package/@forgesworn/toll-booth)
[![TypeScript](https://img.shields.io/badge/TypeScript-6-blue)](https://www.typescriptlang.org/)
[![Node](https://img.shields.io/badge/Node-%3E%3D22.13-green)](https://nodejs.org/)
[![GitHub Sponsors](https://img.shields.io/github/sponsors/TheCryptoDonkey?logo=githubsponsors&color=ea4aaa&label=Sponsor)](https://github.com/sponsors/TheCryptoDonkey)

**Make any API payable.** HTTP 402 middleware for TypeScript services and AI agents. Accept Lightning (L402 and MPP), Cashu, LNURLcash bearer notes and x402 payments with Express, Hono, Deno, Bun or Cloudflare Workers.

[Website and interactive demo](https://forgesworn.github.io/toll-booth/) · [Quick start](https://forgesworn.github.io/toll-booth/docs/quickstart.html) · [LNURLcash](https://forgesworn.github.io/toll-booth/payments/lnurlcash.html) · [Agent guide](https://forgesworn.github.io/toll-booth/docs/agent-integration.html) · [llms.txt](https://forgesworn.github.io/toll-booth/llms.txt)

**Runtime** — The default SQLite store requires [Node-API 10](https://nodejs.org/api/n-api.html#node-api-version-matrix) on Node.js. Use 22.14 or later in the 22.x series, or 23.6 or later. The in-memory demo works on Node.js 22.13+. The package also supports Deno, Bun and Workers.

For live payments, connect to a Lightning backend you run or use, or accept Cashu or x402. The demo uses a mock backend.

![toll-booth demo](demo/toll-booth-demo.gif)

### Try it now

```bash
npx @forgesworn/toll-booth demo
```

Spins up a fully working L402-gated joke API on localhost. Mock Lightning backend, in-memory storage, zero configuration. Scan the QR code from your terminal when the free tier runs out.

Prefer a web page, or want to run it against a real wallet? See [Run the demo yourself](#run-the-demo-yourself).

---

## Minimal example

Install with `npm install @forgesworn/toll-booth express`.

```typescript
import express from 'express'
import { Booth } from '@forgesworn/toll-booth'
import { phoenixdBackend } from '@forgesworn/toll-booth/backends/phoenixd'

const app = express()
const booth = new Booth({
  adapter: 'express',
  backend: phoenixdBackend({ url: 'http://localhost:9740', password: process.env.PHOENIXD_PASSWORD! }),
  pricing: { '/api/resource': 10 },           // 10 sats per request
  upstream: 'http://localhost:8080',  // your existing API
})

app.get('/invoice-status/:paymentHash', booth.invoiceStatusHandler)
app.post('/create-invoice', booth.createInvoiceHandler)
app.use('/', booth.middleware)

app.listen(3000)
```

---

## How a paid request works

Set a price on an HTTP path. An unpaid client receives a 402 with the available payment methods. A client can inspect the public catalogue when you enable discovery, then pay using a compatible wallet. The booth verifies payment before passing the request upstream. You choose the backend, settlement policy and storage.

[Compare payment methods](https://forgesworn.github.io/toll-booth/guides/payment-methods.html) or [test a quote locally](docs/site/docs/quickstart.md).

---

## See it in production

[**satgate**](https://github.com/TheCryptoDonkey/satgate) is a pay-per-token AI inference proxy built on toll-booth. It monetises any OpenAI-compatible endpoint — Ollama, vLLM, llama.cpp — with one command. Token counting, model pricing, streaming reconciliation, capacity management. Everything else — payments, credits, free tier, macaroon auth — is toll-booth.

~400 lines of product logic on top of the middleware. That's what "monetise any API with one line of code" looks like in practice.

---

## Let AI agents pay for your API

toll-booth is the **server side** of a two-part stack for machine-to-machine payments.
[402-mcp](https://github.com/forgesworn/402-mcp) is the **client side** - an MCP server that gives AI agents the ability to discover, pay, and consume L402-gated APIs autonomously.

```
AI Agent -> 402-mcp -> toll-booth -> Your API
```

An agent using Claude, GPT, or any MCP-capable model can call your API, receive a 402 payment challenge, pay the Lightning invoice from its wallet, and retry - all without human intervention. No OAuth dance, no API key rotation, no billing portal.

---

## Run the demo yourself

Pay 21 sats, get a joke. No account. No sign-up. The hosted version has been retired, and it was only ever the `sats-for-laughs` example, so you can run the same thing yourself.

**1. One command, no setup.** Mock Lightning, in-memory storage, on `http://localhost:3000`:

```bash
npx @forgesworn/toll-booth demo
```

**2. The full app locally.** [`examples/sats-for-laughs`](examples/sats-for-laughs/) adds a web page with QR codes and wallet buttons, tiered pricing and a joke pool. Mock mode auto-settles invoices:

```bash
git clone https://github.com/forgesworn/toll-booth.git && cd toll-booth
npm install && npm run build
cd examples/sats-for-laughs && npm install
MOCK=true npm start             # http://localhost:3000
```

**3. Deploy your own with a real backend.** Docker Compose runs the app next to Phoenixd. Set `ROOT_KEY` and the Phoenixd password in `.env`; the [example README](examples/sats-for-laughs/README.md#2-deploy-with-docker-compose) has the exact steps. To use a wallet you already run instead, point `NWC_URI_FILE` at a file holding a Nostr Wallet Connect URI.

Then walk through the flow:

```bash
# Three free jokes per day per IP
curl http://localhost:3000/api/joke

# Free tier exhausted (HTTP 402) - request a Lightning invoice for 21 sats
curl -X POST http://localhost:3000/create-invoice

# Mock backend: the invoice settles in about a second. Read the preimage from the
# payment_url in the response above (with a real backend, pay the invoice first)
curl http://localhost:3000<payment_url>

# Authenticate with the macaroon from the invoice response and the preimage
curl -H "Authorization: L402 <macaroon>:<preimage>" http://localhost:3000/api/joke
```

---

## Features

- **L402 protocol** - industry-standard HTTP 402 payment flow with macaroon credentials
- **Multiple Lightning backends** - Phoenixd, LND, CLN, LNbits, BTCPay Server, NWC (any Nostr Wallet Connect wallet)
- **Alternative payment methods** - Cashu ecash tokens and xcashu (NUT-18 CBOR offer) direct-header payments
- **LNURLcash bearer notes** - accepts a note URL as specified by the proposed [LUD-25 (lnurl/luds#301)](https://github.com/lnurl/luds/pull/301) in an `X-LNURLcash` header. One rotate at the mint is the verification, the double-spend check and the transfer of ownership.
- **MPP Lightning** - [Payment HTTP authentication](https://www.ietf.org/archive/id/draft-httpauth-payment-01.txt) with single-use charge credentials, payment receipts and optional `Payment-Authorization`.
- **x402 stablecoin payments** - [quote exact USDC in atomic units](docs/site/payments/x402.md) and connect a facilitator for verification and settlement.
- **Cashu-only mode** - no Lightning node required; ideal for serverless and edge deployments
- **Credit system** - pre-paid balance with volume discount tiers
- **Free tier** - configurable daily allowance per IP hash
- **Privacy by design** - no phone-home telemetry. Rate limits use keyed daily IP hashes. Middleware diagnostics omit payment identifiers, amounts and backend messages.
- **Self-service payment page** - QR codes, tier selector, wallet adapter buttons
- **SQLite persistence** - WAL mode, automatic invoice expiry pruning
- **Three framework adapters** - Express, Web Standard (Deno/Bun/Workers), and Hono
- **Framework-agnostic core** - use the `Booth` facade or wire handlers directly

---

## Quick start

```bash
npm install @forgesworn/toll-booth
```

`express` and `hono` are optional peer dependencies and are not installed with toll-booth. Install the one you use: `npm install express` (and `npm install -D @types/express` for TypeScript) or `npm install hono`. The Web Standard adapter needs neither. The snippets after the framework sections are fragments: they reuse `Booth`, `phoenixdBackend`, `express` and `app` from the Express example above.

### Express

```typescript
import express from 'express'
import { Booth } from '@forgesworn/toll-booth'
import { phoenixdBackend } from '@forgesworn/toll-booth/backends/phoenixd'

const app = express()
app.use(express.json())

const booth = new Booth({
  adapter: 'express',
  backend: phoenixdBackend({
    url: 'http://localhost:9740',
    password: process.env.PHOENIXD_PASSWORD!,
  }),
  pricing: { '/api/resource': 10 },           // 10 sats per request
  upstream: 'http://localhost:8080',  // your API
  rootKey: process.env.ROOT_KEY,      // 64 hex chars, required for production
})

app.get('/invoice-status/:paymentHash', booth.invoiceStatusHandler)
app.post('/create-invoice', booth.createInvoiceHandler)
app.use('/', booth.middleware)

app.listen(3000)
```

### Web Standard (Deno / Bun / Workers)

Try the [Bun JSON API](examples/bun-api/) for a local 402 challenge, simulated payment and paid retry.

```typescript
import { Booth, memoryStorage } from '@forgesworn/toll-booth'
import { lndBackend } from '@forgesworn/toll-booth/backends/lnd'

const booth = new Booth({
  adapter: 'web-standard',
  storage: memoryStorage(), // disposable example, use durable storage for real credits
  backend: lndBackend({
    url: 'https://localhost:8080',
    macaroon: process.env.LND_MACAROON!,
  }),
  pricing: { '/api/resource': 5 },
  upstream: 'http://localhost:8080',
})

// Deno example
Deno.serve({ port: 3000 }, async (req: Request) => {
  const url = new URL(req.url)
  if (url.pathname.startsWith('/invoice-status/'))
    return booth.invoiceStatusHandler(req)
  if (url.pathname === '/create-invoice' && req.method === 'POST')
    return booth.createInvoiceHandler(req)
  return booth.middleware(req)
})
```

### Hono

```bash
npm install @forgesworn/toll-booth hono
```

```typescript
import { Hono } from 'hono'
import { createHonoTollBooth, type TollBoothEnv } from '@forgesworn/toll-booth/hono'
import { phoenixdBackend } from '@forgesworn/toll-booth/backends/phoenixd'
import { createTollBooth } from '@forgesworn/toll-booth'
import { sqliteStorage } from '@forgesworn/toll-booth/storage/sqlite'

const storage = sqliteStorage({ path: './toll-booth.db' })
const backend = phoenixdBackend({ url: 'http://localhost:9740', password: process.env.PHOENIXD_PASSWORD! })
const rootKey = process.env.ROOT_KEY!
const defaultInvoiceAmount = 1000

const engine = createTollBooth({
  backend,
  storage,
  pricing: { '/api/resource': 10 },
  upstream: 'http://localhost:8080',
  rootKey,
  defaultInvoiceAmount,
})

const tollBooth = createHonoTollBooth({ engine })
const app = new Hono<TollBoothEnv>()

// Mount payment routes
app.route('/', tollBooth.createPaymentApp({
  backend,                        // creates the Lightning invoices
  storage,                        // the same instance the engine uses
  rootKey,                        // the same value the engine uses
  tiers: [],
  defaultAmount: defaultInvoiceAmount,
}))

// Gate your API
app.use('/api/*', tollBooth.authMiddleware)
app.get('/api/resource', (c) => {
  const balance = c.get('tollBoothCreditBalance')
  return c.json({ message: 'Paid content', balance })
})

export default app
```

`createPaymentApp()` names its default amount `defaultAmount`; it is the same setting as `defaultInvoiceAmount` on `Booth` and `createTollBooth()`, so pass the same number to both. Pass the same `storage` instance and `rootKey` value to `createTollBooth()` and `createPaymentApp()`: the payment app mints macaroons with that key and records invoices in that storage, and the auth middleware can only verify what it can read back. See [docs/configuration.md](docs/configuration.md#hono-payment-app-options).

### Cashu-only (no Lightning node)

```bash
npm install @forgesworn/toll-booth @cashu/cashu-ts
```

```typescript
import { Booth } from '@forgesworn/toll-booth'
import { Wallet, getTokenMetadata, sumProofs } from '@cashu/cashu-ts'

// Keep this in durable storage in production: crash recovery replays redeemCashu
// for the same paymentHash and expects the same answer.
const redeemed = new Map<string, number>()

const booth = new Booth({
  adapter: 'web-standard',
  redeemCashu: async (token, paymentHash) => {
    const previous = redeemed.get(paymentHash)
    if (previous !== undefined) return previous

    // Swap the proofs at the mint that issued the token; the mint is the double-spend check
    const wallet = new Wallet(getTokenMetadata(token).mint, { unit: 'sat' })
    await wallet.loadMint()
    const proofs = await wallet.receive(token)
    const amountRedeemed = sumProofs(proofs).toNumber() // satoshis
    redeemed.set(paymentHash, amountRedeemed)
    return amountRedeemed
  },
  pricing: { '/api/resource': 5 },
  upstream: 'http://localhost:8080',
})
```

No Lightning node, no channels, no liquidity management. Ideal for serverless and edge deployments.

### xcashu (direct Cashu tokens)

```typescript
import { Booth } from '@forgesworn/toll-booth'

const booth = new Booth({
  adapter: 'web-standard',
  xcashu: {
    mints: ['https://mint.minibits.cash'],
    unit: 'sat',
    // Required: the swapped proofs are the payment. saveProofs stands for your own durable store.
    onProofsReceived: (proofs, mintUrl) => saveProofs(mintUrl, proofs),
  },
  pricing: { '/api/resource': 10 },
  upstream: 'http://localhost:3000',
})
```

The [NUT-24](https://cashubtc.github.io/nuts/24/) header carries a [NUT-18](https://cashubtc.github.io/nuts/18/) `creqA` request encoded as CBOR. For a client that still expects the old JSON payload, temporarily set `xcashu.legacyJson: true`. [402-mcp 4.6.0](https://github.com/forgesworn/402-mcp/releases/tag/v4.6.0) reads both.

Clients pay by sending `X-Cashu: cashuB...` tokens in the request header. Proofs are verified and swapped at the configured mint(s) using cashu-ts.

Unlike the `redeemCashu` callback (which integrates Cashu into the L402 payment-and-redeem flow), `xcashu` is a self-contained payment rail: the client attaches a token directly to the API request and gets access in one step — no separate redeem endpoint required. Both rails can run simultaneously; the 402 challenge will include both `WWW-Authenticate` (L402) and `X-Cashu` headers.

### LNURLcash (bearer notes via proposed LUD-25)

```typescript
import { Booth, meltNoteToLightning } from '@forgesworn/toll-booth'
import { phoenixdBackend } from '@forgesworn/toll-booth/backends/phoenixd'

// Your own Lightning node, used here only to sweep notes onto it
const myNode = phoenixdBackend({ url: 'http://localhost:9740', password: process.env.PHOENIXD_PASSWORD! })

const booth = new Booth({
  adapter: 'web-standard',
  lnurlcash: {
    mints: ['mint.example.com'],
    // Required: the rotated note is the only copy of the payment. This sweeps it onto your own node.
    onNoteReceived: async note => {
      await meltNoteToLightning({
        noteUrl: note.url,
        createInvoice: async sats => (await myNode.createInvoice(sats)).bolt11,
        // Optional: for a note that is not a whole number of sats, an invoice
        // from your node that states no amount (see below).
        // createAmountlessInvoice: async () => ...,
      })
    },
  },
  pricing: { '/api/resource': 10 },
  upstream: 'http://localhost:3000',
})
```

Clients pay by sending a bearer note URL in the request header, in either spelling:

```
X-LNURLcash: lnurlw://mint.example.com/w?k1=<64 hex>&c=cs<amount>1...
X-LNURLcash: https://mint.example.com/w?k1=<64 hex>&amount=21000&sig=<130 hex>
```

Notes in the shape LUD-25 has used since 29 Sep 2026 (certificate `c` = `cs1<amount>` over the note's taproot key) and in the shape before it (`sig` = hex over the note's hash, alongside `amount`) are both accepted.

An unpaid request is answered with `402` carrying the same charge twice, each in its own settled shape. The body's `lnurlcash` section is the charge request the published JSON Schema for this payment method validates: `amount` as a decimal string of sats, `currency`, and `methodDetails.mints`. The `X-LNURLcash` header is that same charge as a payment request, `lnurlcashreq1` followed by unpadded base64url of its RFC 8785 canonical JSON, so it also carries `v` and an `id` handle that a bare charge request has no room for. That is the form the conformance vectors pin.

The booth settles a note by **rotating** it at the mint: it generates a fresh secret of its own, sends only that secret's hash, and the mint moves the note's value onto it. That single call does three jobs at once - it proves the note is live, it burns the secret the client presented, and it makes the booth the sole owner of the replacement. There is no local replay table to keep, because a replayed note is refused by the mint. The mint is also the authority on what a note is worth: the `amount` in the URL is a hint and is never trusted.

**Mint compatibility.** The booth speaks to a mint in the forms every generation reads, so it works with current mints and with those that predate the 29 Sep 2026 revision of LUD-25 (including ones that only understand `h`/`k1`): a note is looked up by its own `k1`, and the rotate names the new note's 64-hex hash as both `p1` (the current name) and `h` (the older one). Notes handed to `onNoteReceived` carry the mint's certificate as `c` when the mint certifies the current way, and as `sig` with `amount` when it certifies the older way. `meltNoteToLightning` melts a note in any of those shapes, including notes handed over by earlier versions of toll-booth.

Configuration:

| Option | Description |
|---|---|
| `mints` | Accepted mints (1+), each a host or any URL on that host. Notes from anywhere else are refused before any network call. |
| `unit` | `'sat'` (the only value; notes are sat-denominated). |
| `requireSignature` | Require the note URL's certificate (`c`, or the older `sig`) to verify against the mint's advertised pubkey, under the rule for its shape: `cs1<amount>` over the note's taproot key, or hex over its hash. A superseded certificate on a key-path spend has no offline rule and is left to the mint. The replacement note must also come back certified. Off by default - a mint with no funding source of its own issues unsigned notes. |
| `timeoutMs` | Leash on calls to the mint, default `10000`. Verification happens on the request path, so a slow mint must not hold your caller open. |
| `onNoteReceived` | Fire-and-forget callback handed the settled note (`{url, k1, amountMsat, host}`). Melt it, persist it, or forward it. |

A note pays for the request and the surplus becomes credit against that settlement, reported in `X-Credit-Balance`. The payer cannot spend that surplus later, so a client should present a note close to the price - splitting one at the mint first if it needs to.

No Lightning node is required. `meltNoteToLightning({noteUrl, createInvoice})` sweeps a note onto your own node when you do have one; it returns as soon as the mint accepts the melt, with a LUD-21 `verifyUrl` to poll, because the note is only burned once the outgoing payment actually settles. A note worth a whole number of sats is melted into an invoice from `createInvoice` for that value. Mints that follow the current LUD-25 pay only an invoice for a note's exact value, or one that states no amount, so for a note that is not a whole number of sats (say 21500 msat) also pass `createAmountlessInvoice: () => Promise<string>`, returning a BOLT-11 invoice from your node that states no amount. The helper checks that invoice before it goes to the mint and refuses one stating any amount other than the note's exact value. A current mint then pays the note's exact value; an older mint pays the whole-sat floor. The result's `amountSats` (the note's value rounded down) and `amountMsat` (its exact value) describe the note and are not receipts, so credit what your node records as received for the invoice. None of the built-in backends offers an amountless invoice yet, so write this callback against your node's own API. Without it, such a note is melted into a whole-sat-floor invoice from `createInvoice`, as before: older mints accept that and current ones refuse it. When the refusal is that the invoice is not for the note's exact value, the error says the note is not a whole number of sats and names `createAmountlessInvoice`, and the note stays outstanding and spendable. Any other failure, such as a timeout or a note already spent, is reported as the mint gave it, and the melt may still be in flight.

### MPP Lightning and IETF Payment (draft-httpauth-payment-01)

The [MPP core protocol](https://mpp.dev/protocol) now references `draft-httpauth-payment-01`. See the [Lightning charge compatibility test and limits](docs/site/payments/ietf-payment.md) before choosing a client.

```typescript
import { Booth } from '@forgesworn/toll-booth'
import { phoenixdBackend } from '@forgesworn/toll-booth/backends/phoenixd'

const booth = new Booth({
  adapter: 'express',
  backend: phoenixdBackend({ url: 'http://localhost:9740', password: process.env.PHOENIXD_PASSWORD! }),
  ietfPayment: {
    realm: 'api.example.com',
    // hmacSecret auto-derived from rootKey if omitted
  },
  pricing: { '/api/resource': 10 },
  upstream: 'http://localhost:8080',
})
```

The booth checks the BOLT11 amount, payment hash and expiry, binds each offer to its route and stores the issued hash against the challenge ID. The [Payment draft](https://www.ietf.org/archive/id/draft-httpauth-payment-01.txt) remains an Internet-Draft. Clients can use the Lightning charge or L402. If your API already uses `Authorization`, set `ietfPayment.header` to `'Payment-Authorization'`. Only set `forwardBearer: true` when the configured upstream should receive the caller's Bearer token.

Supply a public OpenAPI 3.1 document in `openApi` to serve `GET /openapi.json` with [MPP discovery](https://mpp.dev/extensions/discovery) and `x-toll-price`. Enable `discovery: true` for the separate multi-rail catalogue, including LNURLcash mint hosts. [Agent integration](docs/site/docs/agent-integration.md) covers both.

---

## Guides

- [Monetise any Express API in 60 seconds](docs/guides/express-quickstart.md)
- [Monetise your Ollama endpoint](docs/guides/ollama-monetisation.md)
- [Let AI agents pay for your API](docs/guides/ai-agent-payments.md)

---

## Case studies

- [satgate: Pay-per-token AI inference](docs/case-studies/satgate.md)
- [Sats for Laughs: From zero to production L402 API](docs/case-studies/jokes-demo.md) (the hosted demo, retired October 2026)

---

## Lightning backends

```typescript
import { phoenixdBackend } from '@forgesworn/toll-booth/backends/phoenixd'
import { lndBackend } from '@forgesworn/toll-booth/backends/lnd'
import { clnBackend } from '@forgesworn/toll-booth/backends/cln'
import { lnbitsBackend } from '@forgesworn/toll-booth/backends/lnbits'
import { btcpayBackend } from '@forgesworn/toll-booth/backends/btcpay'
import { nwcBackend } from '@forgesworn/toll-booth/backends/nwc'
```

Each backend implements the `LightningBackend` interface (`createInvoice` + `checkInvoice`).

| Backend | Status | Notes |
|---------|--------|-------|
| Phoenixd | Stable | Simplest self-hosted option |
| LND | Stable | Industry standard |
| CLN | Stable | Core Lightning REST API |
| LNbits | Stable | Any LNbits instance - self-hosted or hosted |
| BTCPay Server | Beta | A store's Lightning node via the Greenfield API. Receive-only (no refunds) |
| NWC | Stable | Any Nostr Wallet Connect wallet (Alby Hub, Umbrel, Phoenix, etc.) — E2E encrypted via NIP-44 |

Before using BTCPay Server, read [its section of the operator guide](docs/operations.md#btcpay-server). It covers the API key, which of the store's Lightning nodes work, and settings for private channels and test networks.

---

## Why not Aperture?

[Aperture](https://github.com/lightninglabs/aperture) is Lightning Labs' production L402 reverse proxy. It's battle-tested and feature-rich. Use it if you can.

| | Aperture | toll-booth |
|---|---|---|
| **Language** | Go binary | TypeScript middleware |
| **Deployment** | Standalone reverse proxy | Embeds in your app, or runs as a gateway in front of any HTTP service |
| **Lightning node** | Requires LND | Phoenixd, LND, CLN, LNbits, BTCPay Server, NWC, or none (ecash-only) |
| **Payment rails** | Lightning only | Lightning, Cashu ecash, xcashu (NUT-18 CBOR offer), LNURLcash bearer notes (proposed LUD-25, lnurl/luds#301), x402 stablecoins, IETF Payment - simultaneously |
| **IETF Payment** | No | Yes - [draft-httpauth-payment-01](https://datatracker.ietf.org/doc/draft-httpauth-payment/) with HMAC-bound Lightning charges |
| **x402 stablecoins** | No | Yes - USDC on Base, Polygon via pluggable facilitator |
| **Cashu ecash** | No | Yes - redeemCashu callback + xcashu (NUT-18 CBOR offer) direct-header rail |
| **LNURLcash notes** | No | Yes - proposed LUD-25 bearer notes in an `X-LNURLcash` header, settled with one rotate |
| **Credit system** | No | Pre-paid balance with volume discount tiers |
| **Framework adapters** | N/A (standalone proxy) | Express, Web Standard (Deno/Bun/Workers), Hono |
| **Serverless** | No - long-running process | Yes - Web Standard adapter runs on Cloudflare Workers, Deno, Bun |
| **Configuration** | YAML file | Programmatic (code) |

For a detailed comparison with all alternatives, see [docs/comparison.md](docs/comparison.md).

---

## x402 stablecoin payments

Prices and the ledger use whole US cents. The [x402 v2](https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md) offer uses CAIP-2 networks and atomic token units. On Base, `usd: 5` becomes `"50000"` for six-decimal USDC on `eip155:8453`. Install `@x402/core` to use the optional SDK bridge. Configure your own facilitator URL.

```typescript
import { Booth, x402Facilitator } from '@forgesworn/toll-booth'
import { HTTPFacilitatorClient } from '@x402/core/server'

const booth = new Booth({
  adapter: 'express',
  x402: {
    receiverAddress: process.env.USDC_RECEIVER!,
    network: 'base',
    publicOrigin: 'https://api.example.com',
    facilitator: x402Facilitator(new HTTPFacilitatorClient({ url: process.env.FACILITATOR_URL! })),
  },
  pricing: { '/api/resource': { usd: 5 } },
  upstream: 'http://localhost:8080',
})
```

The bridge calls `verify` and `settle` before granting access. A successful response includes `Payment-Response`. For a custom verifier, check the [migration guide](docs/site/payments/x402.md) before enabling payments. Remove any earlier manual conversion of the wire amount.

The unique value of toll-booth isn't any single payment rail. It's the **middleware layer**: gating, credit accounting, free tiers, volume discounts, upstream proxying, and macaroon credentials — all framework-agnostic, all runtime-agnostic, all payment-rail agnostic. Payment protocols are pluggable rails. toll-booth is the booth.

---

## Using toll-booth with any API

toll-booth works as a **reverse proxy gateway**, so the upstream API can be written in any language - C#, Go, Python, Ruby, Java, or anything else that speaks HTTP. The upstream service doesn't need to know about L402 or Lightning; it just receives normal requests.

```
Client ---> toll-booth (Node.js) ---> Your API (any language)
                |                          |
          L402 payment gating        Plain HTTP requests
          Macaroon verification      X-Credit-Balance header added
```

Point `upstream` at your existing service:

```typescript
const booth = new Booth({
  adapter: 'express',
  backend: phoenixdBackend({ url: 'http://localhost:9740', password: process.env.PHOENIXD_PASSWORD! }),
  pricing: { '/api/search': 5, '/api/generate': 20 },
  upstream: 'http://my-dotnet-api:5000',  // ASP.NET, FastAPI, Gin, Rails...
})
```

Deploy toll-booth as a sidecar (Docker Compose, Kubernetes) or as a standalone gateway in front of multiple services. See [`examples/valhalla-proxy/`](examples/valhalla-proxy/) for a complete Docker Compose reference - the Valhalla routing engine it gates is a C++ service.

---

## Production checklist

The [operator guide](docs/operations.md) covers the doctor command, local simulator, Lightning failover, streaming sessions and persistent usage totals.

- **Set a persistent `rootKey`** (64 hex chars / 32 bytes). Without it, a random key is generated per restart and all existing macaroons become invalid. Generate one with: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
- Use a persistent database. With `Booth`, set `dbPath` (default: `./toll-booth.db`; mutually exclusive with `storage`). With `createTollBooth()`, pass a `storage` such as `sqliteStorage({ path })`. See [docs/configuration.md](docs/configuration.md#storage).
- Enable `strictPricing: true` to prevent unpriced routes from bypassing billing.
- Ensure your `pricing` keys match the paths the middleware actually sees (after mounting). Each adapter computes one canonical path, prices the request on it and forwards exactly that path upstream: dot segments are resolved, percent-encoded unreserved characters are decoded, duplicate slashes are collapsed, and encoded `/`, `\` or `.` segments and literal backslashes are rejected with 400. Pricing lookups ignore a trailing slash and are **case-insensitive**, so `/API/joke` is charged as `/api/joke` (case-insensitive upstreams such as Express would otherwise serve it for free); the path is forwarded with its original case.
- Set `trustProxy: true` when behind a reverse proxy, or provide a `getClientIp` callback for per-client free-tier isolation.
- If you implement `redeemCashu`, make it idempotent for the same `paymentHash` - crash recovery depends on it.
- If you also have a Lightning backend, a payer can pay one invoice both ways. Set `creditBothPayments: true` to credit both, but only if `redeemCashu` never pays the booth's own invoice. See [One invoice paid twice](docs/security.md#one-invoice-paid-twice).
- Rate-limit `/create-invoice` at your reverse proxy - each call creates a real Lightning invoice.
- You can also enable `invoiceRateLimit.maxPendingPerIp` in the Booth config to cap pending unpaid invoices per client IP. The cap applies to both `POST /create-invoice` and the 402 challenge issued by any priced endpoint — over the cap, the engine returns HTTP 429 (`Retry-After: 3600`) instead of minting another invoice.

---

## Example deployments

### sats-for-laughs - build your own paid API

[`examples/sats-for-laughs/`](examples/sats-for-laughs/) is the fastest path from "I have an API" to "my API earns sats". It is the code the hosted joke demo ran on until October 2026, so you can run your own. Includes a web frontend with QR codes and wallet adapter buttons, plus a JSON API for programmatic access. Clone it, change three env vars, deploy.

```bash
cd examples/sats-for-laughs
cp .env.example .env          # add your Phoenixd credentials
docker compose up -d          # or: MOCK=true npm start
```

Includes mock mode for local development (auto-settles invoices, no Lightning node needed), Docker Compose with Phoenixd, and a pre-generated pool of 100+ jokes across six topics.

### valhalla-proxy - production reference

[`examples/valhalla-proxy/`](examples/valhalla-proxy/) gates the [Valhalla](https://github.com/valhalla/valhalla) routing engine (a C++ service) behind Lightning payments. Full Docker Compose setup demonstrating toll-booth as a sidecar proxy in front of non-JavaScript infrastructure.

---

## Payment flow

The [OpenAPI 3.1 contract](docs/openapi.yaml) describes the invoice, status and optional Cashu handlers. It uses `/api/resource` to illustrate the L402 challenge and paid retry. Replace that path with your own priced route.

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
2. Free tier checked - if allowance remains, request passes through
3. If exhausted - **402** response with BOLT-11 invoice + macaroon
4. Client pays the Lightning invoice and gets its preimage, or redeems a Cashu token at `/cashu-redeem` (when `redeemCashu` is set) and gets a settlement secret. (NWC is how the operator's own Lightning backend can be reached, not a way for clients to pay.)
5. Client sends `Authorization: L402 <macaroon>:<preimage>`, with the settlement secret in place of the preimage after a Cashu redeem
6. Macaroon verified, credit deducted, request proxied upstream

This is the L402 flow. The other rails (xcashu, LNURLcash, x402 and IETF Payment) answer the same 402 with their own headers instead of steps 4 to 6; see their sections.

---

## Event hooks

Three optional callbacks let you count events locally without recording individual payments.

```typescript
const counts = { payments: 0, requests: 0, challenges: 0 }
const booth = new Booth({
  adapter: 'express',
  backend: phoenixdBackend({ url: 'http://localhost:9740', password: process.env.PHOENIXD_PASSWORD! }),
  pricing: { '/api/resource': 10 },
  upstream: 'http://localhost:8080',

  onPayment: () => { counts.payments++ },
  onRequest: () => { counts.requests++ },
  onChallenge: () => { counts.challenges++ },
})
```

The [Express logging example](examples/structured-logging/) emits just an event name and timestamp for each step of a simulated payment.

These callbacks run in the request path. Keep them fast. A thrown error or rejected promise produces a generic warning and leaves the payment flow intact. Hono users can supply the same callbacks to `createTollBooth()`.

The [exported event types](src/types.ts) are `PaymentEvent`, `RequestEvent` and `ChallengeEvent`. Payloads can contain payment hashes, balances and request paths. Prefer aggregate counts and keep any reconciliation records in operator-controlled storage. See [operator diagnostics](docs/operations.md#diagnostics-and-reconciliation) for failure handling.

---

## Discovery, pricing and receipts

Enable `discovery: true` to serve a public price catalogue at `GET /.well-known/toll-booth`. It lists route tiers, currencies, payment methods, accepted LNURLcash mint hosts and volume discounts without issuing invoices. Use `pricingFromOpenApi()` to import `x-toll-price` extensions or `withPaymentMetadata()` to annotate existing paths.

Enable `receipts: true` for private balance lookups and a journal of interrupted requests. The [pricing and receipts guide](docs/pricing-and-receipts.md) shows how to quote by model, meter usage, retrieve a receipt without replaying a bearer note and resolve a pending debit after a restart.

## Selective route gating

toll-booth only gates routes that appear in the `pricing` map. Unpriced routes pass through free by default.

```typescript
const booth = new Booth({
  adapter: 'express',
  backend: phoenixdBackend({ url: 'http://localhost:9740', password: process.env.PHOENIXD_PASSWORD! }),
  pricing: {
    '/api/premium': 100,    // 100 sats per request
    '/api/generate': 50,    // 50 sats per request
  },
  upstream: 'http://localhost:8080',
})

app.get('/invoice-status/:paymentHash', booth.invoiceStatusHandler)
app.post('/create-invoice', booth.createInvoiceHandler)
app.use('/', booth.middleware)

// /api/premium and /api/generate are gated (402 if no credits)
// /api/search, /health, /docs, etc. pass through free
```

Alternatively, mount the middleware on a specific path prefix so it only runs for a subset of routes:

```typescript
// Only requests under /api/paid go through toll-booth
app.use('/api/paid', booth.middleware)

// These routes are completely unaffected
app.get('/api/free', (req, res) => res.json({ free: true }))
app.get('/health', (req, res) => res.json({ ok: true }))
```

To gate everything by default (opt-out instead of opt-in), enable `strictPricing`. Any route not in the pricing map will receive a 402 challenge at the `defaultInvoiceAmount`:

```typescript
const booth = new Booth({
  adapter: 'express',
  backend: phoenixdBackend({ url: 'http://localhost:9740', password: process.env.PHOENIXD_PASSWORD! }),
  pricing: { '/health': 0 },    // explicitly free
  strictPricing: true,           // everything else costs defaultInvoiceAmount
  defaultInvoiceAmount: 10,
  upstream: 'http://localhost:8080',
})
```

---

## Custom macaroon caveats

Add application-specific restrictions to macaroons via the `/create-invoice` endpoint. Custom caveats are forwarded to your upstream service as `X-Toll-Caveat-*` request headers, so your API can enforce them.

> **Caveats restrict access; they never grant it.** Whoever requests the invoice chooses its caveats, so a caveat can only narrow what a macaroon may do. Never unlock anything because a caveat is present (for example, do not serve premium features because `X-Toll-Caveat-Tier` says `premium`); charge for that with tiered pricing (for example `{ default: 5, premium: 42 }`) instead. toll-booth strips any `X-Toll-*`, `X-Credit-Balance`, `X-Free-Remaining` or `X-Session-Balance` header the client sends, so the values your upstream sees always come from a verified macaroon.

```bash
# Request an invoice with custom caveats. The expiry must be in the future,
# so compute it (here 30 days ahead) rather than pasting a fixed date.
EXPIRES=$(node -e "console.log(new Date(Date.now() + 30 * 86400000).toISOString())")
curl -X POST https://api.example.com/create-invoice \
  -H 'Content-Type: application/json' \
  -d "{
    \"amountSats\": 1000,
    \"caveats\": [\"model = llama3\", \"tier = basic\", \"expires = $EXPIRES\"]
  }"
```

When the client authenticates with this macaroon, toll-booth parses the caveats and forwards them as headers to your upstream:

```
X-Toll-Caveat-Model: llama3
X-Toll-Caveat-Tier: basic
```

Your upstream API reads these headers to narrow what the request may do. Here's a complete Express example with validation and error handling:

```typescript
app.get('/api/generate', (req, res) => {
  // Read custom caveats from toll-booth headers
  const model = req.headers['x-toll-caveat-model'] as string | undefined
  const tier = req.headers['x-toll-caveat-tier'] as string | undefined
  const balance = Number(req.headers['x-credit-balance'] ?? 0)

  // A model caveat pins the macaroon to one model
  const requested = req.body.model ?? 'llama3'
  if (model && requested !== model) {
    return res.status(403).json({ error: `This macaroon is restricted to model "${model}"` })
  }

  // A basic-tier caveat removes streaming; its absence grants nothing extra
  if (tier === 'basic' && req.body.stream) {
    return res.status(403).json({ error: 'Streaming not available on basic tier' })
  }

  // ... proceed with generation using `requested`
})
```

For Hono, the auth middleware sets the same headers on the request seen by downstream handlers, alongside its context variables:

```typescript
app.get('/api/generate', (c) => {
  const balance = c.get('tollBoothCreditBalance')
  const hash = c.get('tollBoothPaymentHash')

  // Verified caveats are on the request headers; client-sent copies are stripped
  const model = c.req.header('x-toll-caveat-model')
  // ... enforce as needed
})
```

### Built-in vs custom caveats

**Built-in caveats** are verified automatically by toll-booth during macaroon verification. The client never reaches your upstream if these fail:

| Caveat | Effect | Example |
|--------|--------|---------|
| `route = /api/*` | Restrict the macaroon to specific paths. Supports `/*` prefix matching. | Only allows requests under `/api/` |
| `expires = <ISO 8601 UTC timestamp>` | Time-limited access. Rejected once the timestamp has passed, so use a time in the future. | 30-day access pass: set it 30 days ahead |
| `ip = 203.0.113.1` | Bind the macaroon to a specific client IP. | Prevent credential sharing |

**Custom caveats** (any key not in the reserved list) are parsed by toll-booth and forwarded to your upstream as `X-Toll-Caveat-*` request headers. Your upstream is responsible for enforcing them, as restrictions only. Up to 16 custom caveats per macaroon, max 1024 characters each.

**Reserved caveat keys** (`payment_hash`, `credit_balance`, `currency`) cannot be set via the API; they are managed internally by toll-booth.

### Security properties of caveats

Caveats are cryptographically bound to the macaroon's HMAC chain. A client cannot remove or modify existing caveats. However, macaroons allow anyone to *append* additional caveats (which can only narrow permissions, never widen them). toll-booth handles this safely:

- **Duplicate caveats are rejected** during verification
- **First-occurrence-wins** parsing ensures server-set values take precedence over any appended duplicates
- **Caveat values are sanitised** (newlines stripped to prevent header injection)

---

## Accessing payment state in handlers

After successful authentication, payment details are available to downstream code.

### Hono - context variables

Hono handlers access payment state via typed context variables:

```typescript
import { Hono } from 'hono'
import { createHonoTollBooth, type TollBoothEnv } from '@forgesworn/toll-booth/hono'

const app = new Hono<TollBoothEnv>()
app.use('/api/*', tollBooth.authMiddleware)

app.get('/api/resource', (c) => {
  const balance = c.get('tollBoothCreditBalance')    // remaining credits in sats
  const hash = c.get('tollBoothPaymentHash')          // payment hash (if just paid)
  const cost = c.get('tollBoothEstimatedCost')         // cost of this request in sats
  const free = c.get('tollBoothFreeRemaining')         // free-tier requests left
  const tier = c.get('tollBoothTier')                  // credit tier name
  const action = c.get('tollBoothAction')              // 'proxy' | 'pass'

  return c.json({ message: 'Paid content', balance, tier })
})
```

### Express / Web Standard - response headers

Express and Web Standard adapters add these headers to the response returned to the client (caveat and tier headers are sent to the upstream only):

| Header | When | Value |
|--------|------|-------|
| `X-Credit-Balance` | After authenticated request | Remaining credit balance in sats |
| `X-Free-Remaining` | During free-tier request | Free-tier requests remaining today |

```typescript
// Client-side: read balance from response headers
const res = await fetch('https://api.example.com/api/resource', {
  headers: { Authorization: `L402 ${macaroon}:${preimage}` },
})
const balance = Number(res.headers.get('X-Credit-Balance'))
console.log(`Credits remaining: ${balance} sats`)
```

For upstream services (behind the proxy), toll-booth adds `X-Credit-Balance`, `X-Toll-Tier` and any `X-Toll-Caveat-*` headers to the proxied request, so your backend can read the authenticated user's state. The Hono middleware sets the same headers on the request its downstream handlers see. Any of these headers sent by the client are removed first.

---

## Customising the 402 response

When toll-booth issues a 402 challenge, you can control both the HTTP headers and the JSON body.

### Custom HTTP headers

Use `responseHeaders` to add arbitrary headers to every response, including 402 challenges:

```typescript
const booth = new Booth({
  adapter: 'express',
  backend: phoenixdBackend({ url: 'http://localhost:9740', password: process.env.PHOENIXD_PASSWORD! }),
  pricing: { '/api/resource': 10 },
  upstream: 'http://localhost:8080',
  responseHeaders: {
    'X-Powered-By': 'toll-booth',
    'Access-Control-Allow-Origin': '*',
    'X-Custom-Header': 'my-value',
  },
})
```

These headers appear on 402 challenges, proxied responses, and error responses alike.

### Service metadata in the 402 body

Set `serviceName` and `description` to include machine-readable service metadata in the 402 response body:

```typescript
const booth = new Booth({
  adapter: 'express',
  backend: phoenixdBackend({ url: 'http://localhost:9740', password: process.env.PHOENIXD_PASSWORD! }),
  pricing: { '/api/resource': 10 },
  upstream: 'http://localhost:8080',
  serviceName: 'my-api',
  description: 'Premium data API with real-time market feeds',
})
```

The 402 response body will include:

```json
{
  "message": "Payment required.",
  "booth": {
    "name": "my-api",
    "description": "Premium data API with real-time market feeds"
  },
  "auth_hint": "L402: Pay the invoice, then send — Authorization: L402 <macaroon>:<preimage>",
  "l402": {
    "scheme": "L402",
    "description": "Buy credits — pay once, reuse for multiple requests",
    "invoice": "lnbc...",
    "macaroon": "AgE...",
    "payment_hash": "abc123...",
    "amount_sats": 10,
    "payment_url": "/invoice-status/abc123...?token=...",
    "status_token": "..."
  }
}
```

When multiple payment rails are active (e.g. L402 + x402 + xcashu + lnurlcash), the body includes sections for each rail, and `auth_hint` becomes an array of instructions.

A challenge from a booth running the lnurlcash rail carries an `X-LNURLcash` header alongside the body section:

```json
{
  "lnurlcash": {
    "amount": "10",
    "currency": "sat",
    "methodDetails": { "mints": ["mint.example.com"] }
  },
  "message": "Payment required.",
  "auth_hint": "Present a LUD-25 bearer note URL in X-LNURLcash"
}
```

The header alongside it decodes to the same charge with `v` and `id` added:

```json
{
  "v": 1,
  "id": "0b86351d2cbdd44a",
  "amount": "10",
  "currency": "sat",
  "methodDetails": { "mints": ["mint.example.com"] }
}
```

The `id` is a handle on the charge, not a nonce: nothing verifies it coming
back, because a payment is identified by the note it burns. It is derived
rather than drawn at random, so the same charge always names itself the same
way.

### Volume discount tiers in the 402 body

When `creditTiers` are configured, the 402 body includes them so clients can offer volume discounts:

```typescript
const booth = new Booth({
  adapter: 'express',
  backend: phoenixdBackend({ url: 'http://localhost:9740', password: process.env.PHOENIXD_PASSWORD! }),
  pricing: { '/api/resource': 10 },
  upstream: 'http://localhost:8080',
  creditTiers: [
    { amountSats: 1000, creditSats: 1000, label: '1k sats' },
    { amountSats: 5000, creditSats: 5550, label: '5k sats (11% bonus)' },
    { amountSats: 10000, creditSats: 11100, label: '10k sats (11% bonus)' },
  ],
})
```

The 402 body will include a `credit_tiers` array with the tier options.

### Full 402 response structure

| Field | Always present | Description |
|-------|---------------|-------------|
| `message` | Yes | `"Payment required."` |
| `l402` | When L402 rail is active | Invoice, macaroon, payment hash, amount, payment URL |
| `lnurlcash` | When the lnurlcash rail is active | `{ amount, currency, methodDetails: { mints } }` - `amount` is a decimal string of sats, `mints` lists the mints whose notes are accepted |
| `booth` | When `serviceName` is set | `{ name, description }` service metadata |
| `auth_hint` | When `serviceName` is set | Human/agent-readable instructions for each active payment rail |
| `tiers` | For tiered-pricing routes | Available pricing tiers for the requested route |
| `credit_tiers` | When `creditTiers` is set | Volume discount options |

The `WWW-Authenticate` header follows RFC 9110 and includes credentials for each active rail (e.g. `L402 macaroon="...", invoice="..."` and/or `Payment ...` and/or `X-Cashu ...`).

---

## Configuration

The five most common options:

| Option | Type | Description |
|--------|------|-------------|
| `adapter` | `'express' \| 'web-standard'` | Framework integration to use. `'hono'` is not a `Booth` adapter value: for Hono, use `createHonoTollBooth()` from `@forgesworn/toll-booth/hono` instead. |
| `backend` | `LightningBackend` | Lightning node (optional if using Cashu-only) |
| `pricing` | `Record<string, number \| { sats?: number, usd?: number } \| { default: ..., [tier]: ... }>` | Exact route path to cost. A number is sats, `{ sats, usd }` prices in both currencies, and `{ default: 5, premium: 42 }` is a tiered map that must include `default`. Matching is exact on the request path after normalisation (case-insensitive, trailing slash ignored). There is no prefix or wildcard matching: `'/api'` prices `/api` only, not `/api/joke`. Unlisted paths pass free unless `strictPricing` is on. |
| `upstream` | `string` | URL to proxy authorised requests to |
| `freeTier` | `{ requestsPerDay: number }` or `{ creditsPerDay: number }` | Daily free allowance per IP (request-count or sats-budget) |

See [docs/configuration.md](docs/configuration.md) for the full reference including `rootKey`, `creditTiers`, `trustProxy`, `redeemCashu`, and all other options. NWC is available as a merchant-owned Lightning backend, not as a client payment rail.

---

## Documentation

| Document | Description |
|----------|-------------|
| **[Why L402?](docs/vision.md)** | The case for permissionless, machine-to-machine payments |
| **[Architecture](docs/architecture.md)** | How toll-booth, satgate, and 402-mcp fit together |
| **[Configuration](docs/configuration.md)** | Full reference for all Booth options |
| **[Deployment](docs/deployment.md)** | Docker, nginx, Cloudflare Workers, Deno, Bun, Hono |
| **[Security](docs/security.md)** | Threat model, macaroon security, hardening measures |
| **[Migration](docs/migration.md)** | Upgrading between major versions (v1 to v6) |
| **[Contributing](CONTRIBUTING.md)** | Development setup, conventions, adding backends |

---

## Ecosystem

| Project | Role |
|---------|------|
| **[toll-booth](https://github.com/forgesworn/toll-booth)** | **Payment-rail agnostic HTTP 402 middleware** |
| [satgate](https://github.com/TheCryptoDonkey/satgate) | Production showcase — pay-per-token AI inference proxy (~400 lines on toll-booth) |
| [402-announce](https://github.com/forgesworn/402-announce) | Publish your toll-booth services on Nostr (kind 31402) for discovery |
| [402-mcp](https://github.com/forgesworn/402-mcp) | Client side — AI agents discover, pay, and consume L402 APIs |

---

## Support

If you find toll-booth useful, consider sending a tip:

- **Lightning:** `profusemeat89@walletofsatoshi.com`
- **Nostr zaps:** `npub1mgvlrnf5hm9yf0n5mf9nqmvarhvxkc6remu5ec3vf8r0txqkuk7su0e7q2`

## Part of the ForgeSworn Toolkit

[ForgeSworn](https://forgesworn.dev) builds open-source cryptographic identity, payments, and coordination tools for Nostr.

| Library | What it does |
|---------|-------------|
| [nsec-tree](https://github.com/forgesworn/nsec-tree) | Deterministic sub-identity derivation |
| [ring-sig](https://github.com/forgesworn/ring-sig) | SAG/LSAG ring signatures on secp256k1 |
| [range-proof](https://github.com/forgesworn/range-proof) | Pedersen commitment range proofs |
| [canary-kit](https://github.com/forgesworn/canary-kit) | Coercion-resistant spoken verification |
| [spoken-token](https://github.com/forgesworn/spoken-token) | Human-speakable verification tokens |
| [toll-booth](https://github.com/forgesworn/toll-booth) | L402 payment middleware |
| [geohash-kit](https://github.com/forgesworn/geohash-kit) | Geohash toolkit with polygon coverage |
| [nostr-attestations](https://github.com/forgesworn/nostr-attestations) | NIP-VA verifiable attestations |
| [dominion](https://github.com/forgesworn/dominion) | Epoch-based encrypted access control |
| [nostr-veil](https://github.com/forgesworn/nostr-veil) | Privacy-preserving Web of Trust |

## Licence

[MIT](LICENSE)
