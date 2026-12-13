# Choosing between Aperture and toll-booth

Start with the boundary where you want to enforce payment. [Lightning Labs Aperture](https://github.com/lightninglabs/aperture) is a Go reverse proxy for L402 over REST and gRPC. toll-booth embeds in a TypeScript service or fronts an HTTP upstream.

| Decision | Where to start |
| --- | --- |
| Existing gRPC services with Lightning access | Try Aperture's native gRPC proxy. |
| Express, Hono or a Web Standard handler | Add toll-booth at the application boundary. |
| Existing L402 client | Check its macaroon, invoice, expiry and retry behaviour against each server. |
| Buyers holding Cashu or LNURLcash | Test the matching toll-booth method with your accepted mints. |
| Per-token charging | Test a reserve and measured settlement using trusted response metrics. |

## Migrating a paid service

Inventory outstanding balances and credential lifetimes first. Keep the old path available to honour existing purchases. Give a test route the same application response behind both gates, then compare the challenge, invoice amount, paid retry and expiry with a disposable wallet. Do not assume signing keys or ledger records transfer between implementations.

Choose based on the interfaces you actually need. For an HTTP client supporting multiple payment methods, [compare the challenges](payment-methods.md) before deploying.
