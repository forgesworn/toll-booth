const get = id => document.getElementById(id)
for (const block of document.querySelectorAll('article pre:has(code)')) {
  const button = document.createElement('button')
  button.className = 'copy'
  button.textContent = 'Copy code'
  block.before(button)
}
for (const button of document.querySelectorAll('.copy')) {
  const label = button.textContent
  const source = button.closest('.install')?.querySelector('code') || button.nextElementSibling
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(source.textContent.trim())
      button.textContent = 'Copied!'
    } catch {
      window.getSelection().selectAllChildren(source)
      button.textContent = 'Selected'
    }
    setTimeout(() => { button.textContent = label }, 1800)
  })
}

if (get('demo')) {
  const methods = {
    Lightning: ['lightning', 'WWW-Authenticate: L402', 'Settle the invoice', 'Authorization: L402 <macaroon>:<preimage>'],
    LNURLcash: ['lnurlcash', 'X-LNURLcash: lnurlcashreq1…', 'Select an exact-value note', 'X-LNURLcash: <bearer note>\nMint rotates the note once.'],
    Cashu: ['cashu', 'Cashu redemption available', 'Redeem at POST /cashu-redeem', 'Authorization: L402 <macaroon>:<settlement secret>'],
    xcashu: ['xcashu', 'X-Cashu: <payment request>', 'Select Cashu proofs', 'X-Cashu: <token>'],
    x402: ['x402', 'Payment-Required: <requirements>', 'Authorise the stablecoin payment', 'Payment-Signature: <signed payload>'],
    'IETF Payment': ['ietf-payment', 'WWW-Authenticate: Payment', 'Pay the Lightning charge', 'Authorization: Payment <credential>']
  }
  let stage = 0
  function show(next) {
    stage = next
    const method = get('method').value
    const [slug, challenge, action, proof] = methods[method]
    const price = method === 'x402' ? '2 US cents' : '10 sats'
    const steps = ['Send request →', 'Simulate ' + price + ' →', 'Send proof →', 'Try again ↻']
    const lines = ['GET /forecast']
    if (stage === 0) lines.push('Choose a method, then send the request.')
    if (stage >= 1) lines.push('HTTP 402 Payment Required\n' + challenge + '\nPrice: ' + price)
    if (stage >= 2) lines.push(action + ' ✓\nProof ready for retry.')
    if (stage === 3) lines.push('GET /forecast\n' + proof, 'HTTP 200 OK\n{ "sky": "clear", "celsius": 18 }')
    get('trace').textContent = lines.join('\n\n')
    get('advance').textContent = steps[stage]
    get('state').textContent = ['Ready', '402', 'Proof ready', '200 OK'][stage]
    get('method-guide').href = 'payments/' + slug + '.html'
    get('method-guide').textContent = 'Read the ' + method + ' guide ↗'
    get('barrier').textContent = stage === 3 ? 'Gate open · payment accepted' : 'Gate closed · awaiting payment'
    get('sign').textContent = stage === 3 ? '200' : '402'
    document.querySelector('.scene').classList.toggle('open', stage === 3)
    document.querySelectorAll('.steps li').forEach((li, i) => li.classList.toggle('active', stage === i))
  }
  get('advance').onclick = () => show((stage + 1) % 4)
  get('method').onchange = get('reset').onclick = () => show(0)
  show(0)
  const form = document.querySelector('.calc')
  form.onsubmit = event => event.preventDefault()
  form.oninput = () => {
    const total = get('price').valueAsNumber * get('calls').valueAsNumber * 30
    get('gross').textContent = !form.checkValidity() ? 'Check the amounts' :
      get('unit').value === 'sat' ? total.toLocaleString('en-GB') + ' sats' :
      (total / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })
  }
}
