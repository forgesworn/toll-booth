# Redeem Cashu for API credits

Choose redemption when the client wants reusable L402 credentials. Implement `redeemCashu(token, paymentHash)` on the seller. In Express mount `booth.cashuRedeemHandler` at `POST /cashu-redeem` before the gated middleware. In Hono configure the payment app with the same redemption callback, storage and signing key.

## What the callback owns

1. Validate the mint against your allowlist and check the token unit. Treat the token as money.
2. Swap proofs at the trusted mint. Store the received proofs and the amount against the payment hash in durable storage.
3. Return the amount redeemed in sats. A retry for a completed hash must return its recorded amount without swapping the token again.

The booth tracks redemption claims with a lease. The callback must handle an uncertain swap itself. Simulate a crash after settlement and confirm recovery before accepting value. The client uses the returned settlement secret with the macaroon in place of a Lightning preimage.

## If you also accept Lightning

A payer can pay one invoice both ways. By default only the first payment is credited. If your callback swaps the token as above, set `creditBothPayments: true` to credit both. Leave it off if the callback melts the token into the booth's own invoice: that is one payment, and it could be credited twice.

## Tokens sent with the request

If your wallet already sends tokens on the original request, see [xcashu](xcashu.md). An [LNURLcash note](lnurlcash.md) uses a different protocol.
