# Troubleshoot a paid route

## The route is free

Check the exact path received after proxy rewriting, the mount point, and remaining free allowance. A price for `/api` does not cover `/api/forecast`. Enable discovery only for public routes and compare the catalogue with a HEAD probe and an unpaid GET.

## The agent cannot see a method

Read the selected tier's price units and methods. A sats-only route cannot offer a USD-only settlement. Confirm the client understands that method. A Cashu wallet cannot automatically present an LNURLcash note.

## A paid request failed

Check the receipt with its private token and examine `pendingPayments()`. Reconcile against the upstream before calling `resolvePayment`. If a mint already rotated a note, protect the replacement. Avoid retrying a spent note. Restore the existing ledger and signing key if a restart invalidated credits.

## The backend is unavailable

Run `npx @forgesworn/toll-booth doctor ./booth.config.mjs` on a trusted local module exporting the booth options. This executes the module and may contact the configured backend. Redact credentials before sharing diagnostics. To isolate routing from backend availability, repeat the [local probe](quickstart.md).

[Report a security issue privately](https://github.com/forgesworn/toll-booth/blob/main/SECURITY.md).

## Upgrading an existing server

Check the [migration notes](https://github.com/forgesworn/toll-booth/blob/main/docs/migration.md) and [release history](https://github.com/forgesworn/toll-booth/releases). Back up the ledger and signing key together. Verify a pre-upgrade credential, remaining credit and a fresh purchase on a staging copy before switching traffic.
