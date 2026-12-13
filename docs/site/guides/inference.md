# Charge for Ollama inference by token

A short answer and a long completion cost different amounts to serve. Start with a maximum affordable request, then reconcile eligible credit payments from the upstream's own usage measurement.

## Work through a quote

Suppose a small model costs one sat per 100 tokens, rounded up. You reserve 20 sats for at most 2,000 billable tokens. The upstream reports 630 tokens. Charge 7 sats and release the remaining 13 to the credit balance. A request that can exceed 2,000 tokens needs a larger reservation or a lower limit.

1. Restrict the model list, prompt size and completion limit at a trusted proxy. Include prompt tokens and all returned choices in the upper bound.
2. Use `resolvePrice` to select the reserve. Keep the request inputs consistent from the quote through execution.
3. Attach the trusted token count at the upstream. For streaming, collect final usage and handle disconnects. Reject caller-supplied usage headers.
4. Use `measureCost` on eligible credit requests and review interrupted requests with `pendingPayments()`. A fixed per-request payment needs its own limit.

[Pricing and receipts](../docs/pricing-and-receipts.md) contains the metering code. Check the rounding boundary at 100 and 101 tokens, missing usage, and a disconnect after the model has started.

## Case study · Satgate

[Satgate](https://github.com/TheCryptoDonkey/satgate) fronts OpenAI-compatible endpoints such as Ollama. It handles model discovery, capacity, prompt and completion accounting, and streaming. The booth handles payment challenges and credits. The application knows which model ran and how many tokens were used. That separation lets the operator change model prices independently of the wallet.

For a local spike, start with a small model and mocked payments. Compare the usage reported by the model against the final charge. Test the largest allowed input as well as an empty completion before exposing the service.
