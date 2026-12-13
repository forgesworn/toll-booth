# L402, Cashu, LNURLcash or x402?

Start with the wallet your buyers already have and the settlement work your service can perform. A single route can offer multiple methods. A buyer completes one method for the request.

| Method | What a client supplies | What the operator needs |
| --- | --- | --- |
| [L402](../payments/lightning.md) | Macaroon and Lightning preimage | Lightning invoice backend |
| [Cashu redemption](../payments/cashu.md) | Token for a pending challenge | Redemption callback, durable claims |
| [xcashu](../payments/xcashu.md) | Token in X-Cashu | Accepted mint URLs and a client that reads the booth's JSON offer |
| [LNURLcash](../payments/lnurlcash.md) | Bearer note in X-LNURLcash | Accepted mint hosts and secure replacement custody |
| [x402](../payments/x402.md) | Signed stablecoin payment | Receiver, network and verifier with matching amount units |
| [IETF Payment](../payments/ietf-payment.md) | Payment credential | Compatible draft client and Lightning backend |

## Example decisions

For a developer who already runs LND, start with L402 and keep the same client credential for subsequent calls while it has credit. For a wallet carrying bearer notes, use LNURLcash and confirm the wallet can create the exact denomination. A client holding Cashu proofs needs a Cashu flow instead.

For a mixed audience, set independent sat and US cent prices and only advertise methods you can settle. There is no implicit exchange rate. Read the eligible methods per tier in [the catalogue](../docs/agent-integration.md).

Nostr Wallet Connect (NWC) is one way for the seller to reach a Lightning wallet. Keep that connection URI private.
