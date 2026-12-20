# A paid JSON route with Bun

One simulated sat buys one greeting. Both HTTP servers listen on loopback. The Web Standard adapter forwards a paid request to the local JSON service. The signing key and in-memory credits disappear when the process exits.

## Run the full round trip

From the repository root, build the library and link the local package into this example. Use Node.js 24, npm and Bun.

```sh
npm ci
npm run build
cd examples/bun-api
npm install --ignore-scripts --no-package-lock
bun test
```

The test starts both servers on temporary ports. It requests `GET /hello`, receives a 402 and checks the invoice is unpaid. It settles the simulated invoice in the same process and retries with the L402 credential. The server returns `{"greeting":"Hello from Bun!"}`. The credit is now spent, so another request gets a fresh 402. The test closes both servers.

## Inspect a challenge

Run `bun start` in this directory and try `curl -i http://127.0.0.1:3000/hello` in another terminal. Expect a 402 with a simulated invoice. Stop the server with Ctrl+C.

The simulator has no public settlement route. Its invoices cannot be paid by a wallet. Keep the payment URL and credentials private. Use a real backend, a persistent signing key and durable storage before accepting real payments.
