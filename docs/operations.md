# Checking and operating a booth

## Before accepting payments

Phoenixd, LND, Core Lightning, LNbits and BTCPay Server check their settings when you construct the backend, before contacting a node. Supply an absolute HTTP or HTTPS base URL. Reverse proxy paths are supported. Leave credentials, query strings and fragments out of the URL. Set the Phoenixd `password`, Core Lightning `rune`, LNbits `apiKey` or BTCPay Server `apiKey` and `storeId` separately. For LND, pass `macaroon` as hex-encoded bytes or point `macaroonPath` at a non-empty binary macaroon file.

Use the node's final URL. These backends do not follow redirects, because that could send the credential to another host. If a proxy redirects HTTP to HTTPS, configure the `https://` address.

LNbits health checks, including `doctor`, call `GET /api/v1/wallet` with the configured `apiKey`. Allow that path if a proxy restricts which LNbits paths are reachable.

If `doctor` reports `FAIL storage` with SQLite, check `node -p process.versions.napi`. The driver needs Node-API 10 or later. Use Node.js 22.14 or later in the 22.x series, or 23.6 or later. Keep the original ledger and repeat the check after upgrading.

Run `npx @forgesworn/toll-booth doctor ./booth.config.mjs` with a trusted local module that exports the options you pass to `new Booth()` as its default export. The CLI executes that module. Keep keys in the environment. For example, this configuration accepts LNURLcash from a mint you choose.

```js
import { saveNote } from './my-note-store.mjs'

export default {
  adapter: 'web-standard',
  rootKey: process.env.ROOT_KEY,
  pricing: { '/api/read': 5 },
  upstream: 'http://localhost:8080',
  lnurlcash: { mints: [process.env.MINT_HOST], onNoteReceived: saveNote },
}
```

Supply your own `saveNote` function that stores replacement notes securely. The operator must retain the replacement even if the request fails after rotation. Do not log bearer notes.

The command checks configuration, prices, storage access and configured LNURLcash mint names. For Lightning it performs a read-only health check or a lookup of a random invoice. It never creates an invoice or spends funds. A passing probe does not establish channel liquidity, mint availability or suitability for live payments. A failing check exits with status 1.

### BTCPay Server

- **API key:** create a key limited to one store, with only `btcpay.store.cancreatelightninginvoice` and `btcpay.store.canviewlightninginvoice`. If the store uses BTCPay's internal node, that key can read every invoice on the node, including those of other stores.
- **LND and Core Lightning:** these are the store connections toll-booth tests with BTCPay.
- **LNDhub:** not supported. BTCPay does not return the preimage of a paid invoice for these stores, so a payer who has paid gets no token.
- **Phoenixd:** connect toll-booth to Phoenixd directly instead. If Phoenixd rejects a lookup, for example after its password changes, BTCPay reports the invoice as not found and a payer who has paid cannot get their token. `toll-booth doctor` cannot detect this.
- **Expired invoices on LND:** BTCPay reports an expired unpaid invoice as not found. A payment page left open past expiry then says the payment cannot be checked, and the console shows `Lightning invoice lookup failed`.
- **Private channels:** if the node has no public channels, set `privateRouteHints: true` or payers cannot reach it.
- **Networks:** the backend accepts only mainnet invoices unless you set `network` to `'testnet'`, `'signet'` or `'regtest'`. The IETF Payment rail does not support testnet.
- **Refunds:** the backend is receive-only, so it cannot refund IETF Payment sessions.

## Diagnostics and reconciliation

Payment failures produce fixed console messages. If a Lightning lookup fails, or the backend does not know an invoice the booth issued, invoice status returns `check_failed: true`, the payment page tells the payer not to pay again, and the console shows `Lightning invoice lookup failed` at most once a minute. If the backend reports a payment without a preimage that matches the payment hash, the payer gets no token until it supplies one, and the console shows `Lightning backend reports a paid invoice without a valid preimage`. LNbits can report an invoice as unpaid when it cannot reach its own funding source, so this warning does not cover that case. If you call `checkInvoice()` on a backend yourself, handle rejection. Ordinary charges and balance adjustments are quiet. The middleware does not print payment hashes, transaction references, mint hosts, amounts, balances or raw errors. Setting `TOLL_BOOTH_DEBUG` enables a generic LNURLcash refusal message. The local CLI demo prints simulated credentials for testing.

- A payer can pay one invoice with both Lightning and Cashu. The booth takes both payments, and credits only the first to settle unless you set [`creditBothPayments`](configuration.md#payment-rails). With that setting a token is still not credited if its redemption fails or is interrupted and the payer uses the Lightning preimage before a retry succeeds, even if the mint has already taken the token. If the invoice is found paid just after a redemption, the console shows `An invoice redeemed with Cashu is also paid over Lightning`. This is expected if your `redeemCashu` pays the booth's own invoice. If it does not, the payer has paid twice, so look for both payments in the records of your Lightning node and your Cashu wallet or mint. A Lightning payment made after that check prints nothing. If the console shows `Could not credit a Cashu token for an invoice also paid over Lightning`, the token is spent but its credit is missing.
- The payment page tries to stop a payer paying twice but cannot in every case. It learns of a payment made from a scanned QR code or a copied invoice only at its next check. It cannot stop payments started in two tabs before the service has seen the first, or in a page reloaded just as a Cashu token was being sent. The payer can also accept its warnings and go ahead. If a payer reports paying twice, check both sets of records even if the console showed nothing.
- The booth deletes invoices older than `invoiceMaxAgeMs`. If a payer pays an invoice after that, or just before it, the payment page may be unable to show the token. The macaroon issued with the invoice and the preimage from the payer's wallet still work together as `L402 <macaroon>:<preimage>`. Keep invoices at least as long as they can be paid. A payer whose Cashu token settled just before the deletion, but who never received the reply, has no such proof. Their balance and settlement secret stay in the booth's database under the payment hash.
- Keep the Lightning backend configured until the invoices it issued have been deleted. Without it, an invoice already paid over Lightning shows as unpaid, and the payment page may take a Cashu token for it as well.
- If a swap or note rotation succeeds and crediting fails, check the records saved by `onProofsReceived` or `onNoteReceived` against the ledger. A separate handover warning means the callback itself failed and the replacement value may be lost.
- If x402 reports settlement and local processing throws, the credit may already have committed. Check the facilitator and local ledger before taking further action. The console no longer includes the transaction hash. To receive it privately, set `x402.onCreditFailure` to a function accepting `{ txHash }`. This optional callback runs without waiting for completion. It can signal a need for reconciliation but cannot guarantee durable delivery.
- A payment handling error can occur after funds move. Do not ask the payer to pay again until you have reconciled the outcome. Hono now handles engine and completion exceptions with a generic, non-cacheable 500 response. The replacement response retains the CORS policy and `Vary` but discards other existing response headers, including cookies. Apply any additional headers required on errors in outer middleware after `next()`. Errors in your own downstream handlers remain under your application's control.

Keep the financial records needed for reconciliation in your own storage. Event callbacks, application logs, reverse proxies and payment providers have their own data handling policies. Check which details they retain, including URL paths and query strings. If you match alerts on console text, update them for these messages.

## Local development

Use `paymentSimulator()` as the Lightning backend with `memoryStorage()` in a local fixture. After a 402 call `simulator.settle(body.l402.payment_hash)` in your test and use the returned preimage with the macaroon. Call `simulator.fail(true)` to simulate an outage and `simulator.fail(false)` to restore it. Simulated invoices have no monetary value. Never expose the simulator or its settle method on a live service.

## Lightning failover

```ts
const storage = sqliteStorage({ path: './booth.db' })
const backend = failoverBackend({ primary, secondary }, storage.invoiceRoutes!, {
  cooldownMs: 30_000, refundBackend: 'primary',
})
const availability = await backend.health()
```

Use stable wallet names. New invoices try the wallets in order, skipping failed wallets during the cooldown. A lost creation response may leave an unused invoice on a node. Only the issuer receives a status lookup. Keep the routing table when backing up the database. For short tests a `Map<string, string>` also implements the routing interface. The optional refund wallet is the sole outbound backend. An uncertain send needs manual reconciliation before any retry.

## Session lifecycle

Set `ietfPayment: { realm: 'api.example.com' }` and `ietfSession: { depositSats: 1000, maxDepositSats: 10000 }` on a booth whose Lightning backend implements `sendPayment`. Without a deposit setting the challenge requests the route cost. The session challenge uses the higher of the configured deposit and the route cost, up to the cap. Routes above the cap do not offer sessions.

Send a base64url JSON credential in `Authorization: Payment`. Echo the signed session challenge with the open, top-up or close payload. Opening and topping up also buy the requested operation. Keep the returned `X-Session-Token` private. Use a bearer payload with this token for subsequent requests. A close returns HTTP 200 locally and reports `X-Refund-Status`. Only the return invoice supplied at open can receive a refund. Check the remaining amount against that invoice. An unknown outcome requires a backend check before any further payment. The booth sweeps expired sessions and stops its timer on `close()`.

## Usage

Read `booth.stats.snapshot().usage` for paid requests, payments, credited units, consumption and settled session refunds grouped by rail and currency. Each unit is a satoshi or a US cent. A Cashu redemption is credited under Cashu, then its L402 credential is used for requests. The legacy revenue fields count sats only. The credit total includes promotional credit and is distinct from cash received.

By default the counters reset on restart. Enable `persistStats: true` with SQLite to keep aggregate usage across restarts. No paths, client identifiers, note URLs or credentials go into the usage table. Counters are operational telemetry. Keep the payment ledger and wallet history for reconciliation, as an interrupted process can miss a statistics update.
