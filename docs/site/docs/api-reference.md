# TypeScript API reference

Install `@forgesworn/toll-booth` as an ES module. The default SQLite store needs Node.js 22.14 or later in the 22.x series, or 23.6 or later. The in-memory example works on Node.js 22.13+. The package ships declarations. See the [export list](https://github.com/forgesworn/toll-booth/blob/main/src/index.ts) for the complete TypeScript surface.

## Create and mount a booth

| Entry point | Purpose |
| --- | --- |
| `new Booth(options)` | Connect storage, payment methods and the Express or Web Standard adapter. |
| `booth.middleware` | Enforce prices, verify payments and proxy authorised requests. |
| `booth.createInvoiceHandler`, `booth.invoiceStatusHandler` | Mount invoice routes when using L402. |
| `booth.cashuRedeemHandler` | Mount the optional Cashu redemption endpoint. |
| `createTollBooth(config)` | Create the framework-independent engine. |
| `createHonoTollBooth({ engine })` | Import from `@forgesworn/toll-booth/hono` for the Hono adapter. |
| `booth.close()` | Release resources at shutdown. |

## Price and reconcile

- `pricingFromOpenApi(spec)` imports literal paths with `x-toll-price`. The [example contract](../openapi.json) describes an illustrative forecast service. There is no shared hosted forecast endpoint.
- `withPaymentMetadata(spec, pricing, { lightning: true })` adds price metadata, MPP Lightning offers and 402 responses. Set `dynamic: true` for variable amounts. Methods on a path share a price.
- `x402Facilitator(client)` connects an x402 SDK client that verifies and settles exact EVM payments.
- `resolvePrice` quotes a request. `measureCost` reconciles eligible credit requests from trusted metrics.
- `booth.pendingPayments()` lists unfinished operations. After verifying the upstream outcome, call `booth.resolvePayment(id, actualCost)` once. This settles the local ledger. It never repeats a wallet operation.

## Operate

Use `memoryStorage()` for a disposable test and `sqliteStorage({ path })` for a local durable ledger. A persistent `rootKey` keeps macaroons verifiable across restarts. Set `persistStats: true` with a usage store, then read `booth.stats.snapshot().usage`.

`paymentSimulator()` provides local invoice tests. `checkBackend` checks a configured backend and `failoverBackend` keeps invoice status lookups routed to the issuing backend. See the [operations guide](https://github.com/forgesworn/toll-booth/blob/main/docs/operations.md) for persistence and failure handling.
