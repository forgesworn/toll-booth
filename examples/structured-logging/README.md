# Observe a payment with Express

Run one simulated L402 round trip on loopback. The example starts a local JSON service and an Express proxy, requests a greeting, settles the simulated invoice in memory, retries and shuts both servers down. It needs no wallet or hosted logging service.

Run these commands from the repository root with Node.js 24 and npm.

```sh
npm ci
npm run build
cd examples/structured-logging
npm install --ignore-scripts --no-package-lock
node server.mjs
npm test
```

The server writes three JSON lines to stdout. The timestamps below are illustrative.

```jsonl
{"event":"challenge","timestamp":"2026-01-01T10:00:00.000Z"}
{"event":"payment","timestamp":"2026-01-01T10:00:00.010Z"}
{"event":"request","timestamp":"2026-01-01T10:00:00.011Z"}
```

| Callback | When it runs in this example |
| --- | --- |
| `onChallenge(event: ChallengeEvent)` | The booth issues the 402 with a simulated invoice. |
| `onPayment(event: PaymentEvent)` | The paid retry presents a valid proof and the booth credits the payment. Settling at the simulator alone does not fire this callback. |
| `onRequest(event: RequestEvent)` | The booth authorises the request before forwarding it. This event cannot tell you whether the upstream succeeded. |

Each callback reads only `timestamp`. The event name is fixed in code. The [event types](../../src/types.ts) include other fields such as paths, payment hashes and balances. Keep those fields, request headers, client addresses and raw errors out of logs. The test checks every output field and the order of the events.

Event timestamps can still be correlated. Prefer [aggregate counts](../../README.md#event-hooks) if you only need totals. The operator controls stdout retention and any separate proxy logs. Keep the simulator and in-memory ledger for local tests.
