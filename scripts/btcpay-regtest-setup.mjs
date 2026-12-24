// Funds the payer, opens a channel to each merchant node, creates one BTCPay
// store per node and runs the BTCPay integration tests against each store.
// Called by scripts/test-btcpay.sh with the stack already up.
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'

const BTCPAY = 'http://127.0.0.1:45142'
const MERCHANT_LND = 'http://127.0.0.1:45531'
const CUSTOMER_LND = 'http://127.0.0.1:45532'
const started = Date.now()
const log = (msg) => console.log(`[${((Date.now() - started) / 1000).toFixed(0)}s] ${msg}`)

const exec = (service, ...cmd) =>
  execFileSync('docker', ['compose', '-f', 'docker-compose.btcpay.yml', 'exec', '-T', service, ...cmd],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }).trim()
const btc = (...args) => exec('bitcoind', 'bitcoin-cli', '-datadir=/data', '-rpcwallet=miner', ...args)
const cln = (...args) => JSON.parse(exec('merchant_lightningd', 'lightning-cli', '--regtest', ...args))

async function http(url, { auth, ...init } = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${new URL(url).pathname}: HTTP ${res.status} ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : null
}
const post = (url, body, auth) => http(url, { method: 'POST', body: JSON.stringify(body), auth })

async function until(what, seconds, check) {
  let last
  for (const end = Date.now() + seconds * 1000; Date.now() < end;) {
    try { if (await check()) return log(what) } catch (e) { last = e }
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(`timed out waiting: ${what}${last ? ` (${last.message.slice(0, 300)})` : ''}`)
}

const height = () => Number(btc('getblockcount'))
const nodesSynced = async () => {
  const tip = height()
  for (const url of [MERCHANT_LND, CUSTOMER_LND]) {
    const info = await http(`${url}/v1/getinfo`)
    if (!info.synced_to_chain || info.block_height !== tip) return false
  }
  return cln('getinfo').blockheight === tip
}
const mine = (n) => btc('generatetoaddress', String(n), btc('getnewaddress'))

// Chain first: BTCPay, NBXplorer and LND all wait for a recent tip.
await until('bitcoind ready', 60, () => exec('bitcoind', 'bitcoin-cli', '-datadir=/data', 'getblockchaininfo'))
exec('bitcoind', 'bitcoin-cli', '-datadir=/data', 'createwallet', 'miner')
mine(110)
await until('BTCPay and NBXplorer synchronised', 90, async () => (await http(`${BTCPAY}/api/v1/health`)).synchronized)
await until('all Lightning nodes at the chain tip', 90, nodesSynced)

const { address } = await http(`${CUSTOMER_LND}/v1/newaddress?type=WITNESS_PUBKEY_HASH`)
for (let i = 0; i < 2; i++) btc('sendtoaddress', address, '1')
mine(3)
await until('payer funded', 60, async () =>
  await nodesSynced() && Number((await http(`${CUSTOMER_LND}/v1/balance/blockchain`)).confirmed_balance) >= 200_000_000)

const lndInfo = await http(`${MERCHANT_LND}/v1/getinfo`)
const clnInfo = cln('getinfo')
const customerInfo = await http(`${CUSTOMER_LND}/v1/getinfo`)
// Core Lightning gets only a private channel, to test privateRouteHints
for (const [pubkey, host, isPrivate] of [
  [lndInfo.identity_pubkey, 'merchant_lnd:9735', false],
  [clnInfo.id, 'merchant_lightningd:9735', true],
]) {
  // perm: true would return before the peer is connected
  await post(`${CUSTOMER_LND}/v1/peers`, { addr: { pubkey, host }, perm: false })
  await post(`${CUSTOMER_LND}/v1/channels`, {
    node_pubkey: Buffer.from(pubkey, 'hex').toString('base64'),
    local_funding_amount: '1000000',
    private: isPrivate,
  })
}
mine(6)
await until('both channels active', 60, async () =>
  (await http(`${CUSTOMER_LND}/v1/channels?active_only=true`)).channels.length === 2 && await nodesSynced())

const email = 'admin@example.com'
const password = randomBytes(16).toString('hex')
await post(`${BTCPAY}/api/v1/users`, { email, password, isAdministrator: true })
const admin = `Basic ${Buffer.from(`${email}:${password}`).toString('base64')}`
const createStore = async (name) => (await post(`${BTCPAY}/api/v1/stores`, { name }, admin)).id
const unconfigured = await createStore('no lightning')
const targets = []
for (const [name, connectionString, privateChannel] of [
  ['LND', 'type=lnd-rest;server=http://merchant_lnd:8080/;allowinsecure=true', ''],
  ['Core Lightning', 'type=clightning;server=tcp://merchant_lightningd:9835/', '1'],
]) {
  const storeId = await createStore(name)
  await http(`${BTCPAY}/api/v1/stores/${storeId}/payment-methods/BTC-LN`, {
    method: 'PUT', auth: admin, body: JSON.stringify({ enabled: true, config: { connectionString } }),
  })
  // Only the two permissions the backend documents, so a wrong claim fails here.
  const permissions = [storeId, unconfigured].flatMap((id) =>
    ['cancreatelightninginvoice', 'canviewlightninginvoice'].map((p) => `btcpay.store.${p}:${id}`))
  const { apiKey } = await post(`${BTCPAY}/api/v1/api-keys`, { label: name, permissions }, admin)
  // The tests skip themselves when a value is missing, which would look like a pass
  if (!unconfigured || !storeId || !apiKey) throw new Error(`BTCPay returned no store ID or API key for ${name}`)
  targets.push({ name, storeId, apiKey, privateChannel })
}
const server = await http(`${BTCPAY}/api/v1/server/info`, { auth: admin })
log(`BTCPay ${server.version}; merchant LND ${lndInfo.version}; Core Lightning ${clnInfo.version}; payer LND ${customerInfo.version}`)

const FLOW = 'src/e2e/btcpay-flow.integration.test.ts'
const runTests = (files, extraEnv = {}) => Promise.all(targets.map(({ name, storeId, apiKey, privateChannel }) => new Promise((resolve) => {
  let out = ''
  const child = spawn('npx', ['vitest', 'run', '--reporter=verbose', ...files], {
    env: { ...process.env, NO_COLOR: '1', BTCPAY_URL: BTCPAY, BTCPAY_STORE_ID: storeId, BTCPAY_API_KEY: apiKey,
      BTCPAY_LIGHTNING_NETWORK: 'regtest', BTCPAY_UNCONFIGURED_STORE_ID: unconfigured,
      BTCPAY_PRIVATE_CHANNEL: privateChannel, PAYER_LND_REST_URL: CUSTOMER_LND, ...extraEnv },
  })
  child.stdout.on('data', (d) => { out += d })
  child.stderr.on('data', (d) => { out += d })
  child.on('close', (code) => resolve({ name, code, out, privateChannel }))
})))
// Vitest also exits 0 when a test was skipped or a file was not found, so check the counts too
const check = (result, files, tests) => ({ ...result, ok: result.code === 0 &&
  new RegExp(`^ *Test Files +${files} passed \\(${files}\\)$`, 'm').test(result.out) &&
  new RegExp(`^ *Tests +${tests} \\(\\d+\\)$`, 'm').test(result.out) })
const results = (await runTests(['src/backends/btcpay.integration.test.ts', FLOW], { BTCPAY_NODE_DOWN: '' }))
  // Skipped here: the stopped-node test, and the private channel test on LND
  .map((r) => check(r, 2, `\\d+ passed \\| ${r.privateChannel ? 1 : 2} skipped`))
execFileSync('docker', ['compose', '-f', 'docker-compose.btcpay.yml', 'stop', '-t', '5', 'merchant_lnd', 'merchant_lightningd'],
  { stdio: 'ignore', timeout: 60_000 })
for (const result of await runTests([FLOW], { BTCPAY_NODE_DOWN: '1' })) {
  results.push(check({ ...result, name: `${result.name}, node stopped` }, 1, '1 passed \\| \\d+ skipped'))
}
for (const { name, code, ok, out } of results) {
  const outcome = ok ? 'PASS' : code === 0 ? 'FAIL (a test was skipped or a test file is missing)' : 'FAIL'
  console.log(`\n=== ${name}: ${outcome}\n${out.trim()}`)
}
process.exitCode = results.every((r) => r.ok) ? 0 : 1
