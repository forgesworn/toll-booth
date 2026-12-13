# Sell API access without customer accounts

For a public weather feed, a client often needs one answer. The server can check payment for that answer without creating a customer profile or provisioning a long-lived API key.

## Design one paid route

Give `/forecast` a price of 10 sats. Keep `/health` public. Route only those two paths to the service, because unmatched paths pass through by default. Check the normalised paths after any proxy rewrite. If every route should cost something, consider `strictPricing` and set its fallback amount explicitly.

With L402 a buyer can acquire credit once and present the credential on subsequent calls. A note holder can instead present an exact-value LNURLcash note. Neither client needs a customer password. The credential or note still needs the same care as any other secret.

## Failure and support

- Quote the price per call and the invoice amount separately. Make credit purchases clear.
- Give buyers a read-only receipt for support. Ask for a receipt identifier rather than the private lookup token.
- If an upstream times out, check whether the operation completed before retrying. For a write operation, use application-level idempotency keys.
- Maintain ordinary access control for private data. Paying for a request does not prove a right to another person's records.

## Case study · Sats for Laughs

The former hosted joke API sold a single joke for 21 sats. A small independent upstream made it easy to check whether the request reached the service before payment. Recreate it locally with the [example app](https://github.com/forgesworn/toll-booth/tree/main/examples/sats-for-laughs). Test the last free call, the first unpaid call and a paid retry. The hosted instance has retired.
