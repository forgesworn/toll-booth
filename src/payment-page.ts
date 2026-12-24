// src/payment-page.ts
import { tryDecodeBolt11 } from 'farrier-kit/bolt11'
import { invoiceQrSvg } from './qr.js'
import type { CreditTier } from './types.js'
import type { StoredInvoice } from './storage/interface.js'

export interface PaymentPageData {
  invoice: StoredInvoice
  paid: boolean
  preimage?: string
  tokenSuffix?: string
  /** Warn the payer that `paid: false` may be wrong. */
  checkFailed?: boolean
  /** A submitted Cashu token may still settle this invoice, so do not offer Lightning. */
  cashuPending?: boolean
  tiers: CreditTier[]
  cashuEnabled: boolean
}

export interface PaymentPageErrorData {
  paymentHash: string
  message: string
}

export async function renderPaymentPage(data: PaymentPageData): Promise<string> {
  const { invoice, paid, preimage, tokenSuffix, checkFailed = false, cashuPending = false, tiers, cashuEnabled } = data
  const qrSvg = invoiceQrSvg(invoice.bolt11)
  const finished = paid && Boolean(preimage || tokenSuffix)

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Payment${paid ? ' Complete' : ' Required'} — toll-booth</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0a0a0f;color:#e0e0e0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1rem}
.card{background:#161622;border:1px solid #2a2a3a;border-radius:16px;padding:2rem;max-width:480px;width:100%;box-shadow:0 8px 32px rgba(0,0,0,.4)}
h1{font-size:1.4rem;text-align:center;margin-bottom:1.5rem;color:#fff}
.qr-wrap{background:#fff;border-radius:12px;padding:1rem;display:flex;align-items:center;justify-content:center;margin:0 auto 1.5rem;max-width:280px}
.qr-wrap svg{width:100%;height:auto}
.invoice-str{font-family:monospace;font-size:.7rem;word-break:break-all;background:#0d0d15;border:1px solid #2a2a3a;border-radius:8px;padding:.75rem;margin-bottom:1rem;max-height:80px;overflow-y:auto;color:#a0a0b0}
.btn{display:block;width:100%;padding:.75rem;border:none;border-radius:8px;font-size:.95rem;font-weight:600;cursor:pointer;margin-bottom:.75rem;transition:all .15s ease}
.btn-primary{background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#fff}
.btn-primary:hover{opacity:.9}
.btn-secondary{background:#1e1e30;border:1px solid #3a3a50;color:#c0c0d0}
.btn-secondary:hover{background:#252540}
.btn-success{background:linear-gradient(135deg,#22c55e,#16a34a);color:#fff}
.status{text-align:center;padding:.5rem;border-radius:8px;margin-bottom:1rem;font-size:.85rem}
.status-polling{background:#1e1e30;color:#a0a0b0}
.status-paid{background:#052e16;color:#4ade80;border:1px solid #16a34a}
.status-notice{background:#2e2205;color:#fcd34d;border:1px solid #a16207}
.tiers{display:grid;gap:.5rem;margin-bottom:1rem}
.tier{background:#1e1e30;border:2px solid #2a2a3a;border-radius:8px;padding:.75rem;cursor:pointer;transition:all .15s ease;text-align:center}
.tier:hover,.tier.selected{border-color:#6366f1;background:#1e1e35}
.tier-label{font-weight:600;color:#fff;font-size:.95rem}
.tier-price{color:#a0a0b0;font-size:.8rem;margin-top:.25rem}
.tier-bonus{color:#6366f1;font-size:.75rem;font-weight:500}
.wallets{margin-bottom:1rem}
.wallet-label{font-size:.8rem;color:#808090;margin-bottom:.5rem}
.success-icon{font-size:3rem;text-align:center;margin:1rem 0}
.token-box{font-family:monospace;font-size:.65rem;word-break:break-all;background:#0d0d15;border:1px solid #2a2a3a;border-radius:8px;padding:.75rem;margin:.75rem 0}
.token-label{font-size:.75rem;color:#808090;margin-bottom:.25rem}
.info{font-size:.8rem;color:#808090;text-align:center;margin-top:.75rem}
.info a{color:#6366f1}
.noscript-refresh{display:inline-block;margin-top:.5rem;color:#6366f1;text-decoration:underline}
.hidden{display:none}
.switching{opacity:.4;pointer-events:none}
.switching .lightning{visibility:hidden}
.no-lightning .lightning,.is-paid .unpaid,.is-gone .unpaid,.is-gone #status{display:none}
.status-notice .btn{margin:.5rem 0 0}
.spinner{display:inline-block;width:14px;height:14px;border:2px solid #404060;border-top-color:#6366f1;border-radius:50%;animation:spin .8s linear infinite;vertical-align:middle;margin-right:.5rem}
@keyframes spin{to{transform:rotate(360deg)}}
.credit-bal{font-size:1.1rem;text-align:center;color:#fff;margin:.5rem 0}
</style>
</head>
<body>
<div class="card${cashuPending && !paid ? ' no-lightning' : ''}" id="card"
  data-payment-hash="${esc(invoice.paymentHash)}"
  data-macaroon="${esc(invoice.macaroon)}"
  data-paid="${paid}"
  data-cashu="${cashuEnabled}"
  data-cashu-pending="${cashuPending}"
>

${paid ? renderPaidState(invoice, preimage, tokenSuffix) : renderAwaitingState(invoice, qrSvg, tiers, cashuEnabled, checkFailed, cashuPending)}

<div class="info">Powered by <strong>toll-booth</strong> &middot; L402</div>
</div>

<script>
${finished ? '' : copyTokenScript() + clientScript()}
</script>

<noscript>
${finished ? '' : `<div style="text-align:center;margin-top:1rem;color:#a0a0b0;font-size:.85rem">JavaScript is disabled. <a class="noscript-refresh" href="">Refresh to check payment status</a>.</div>`}
</noscript>
</body>
</html>`
}

function renderAwaitingState(
  invoice: StoredInvoice,
  qrSvg: string,
  tiers: CreditTier[],
  cashuEnabled: boolean,
  checkFailed: boolean,
  cashuPending: boolean,
): string {
  // A stored invoice's amount is the credit it buys, so take the price from the invoice itself
  const price = tryDecodeBolt11(invoice.bolt11)?.amountMsats
  const chosen = tiers.length > 0 && tiers.findIndex(t => t.creditSats === invoice.amountSats &&
    (price === undefined || price === null || Number(price) === Number(t.amountSats) * 1000))
  const tiersHtml = tiers.length > 0 ? `
<div class="tiers lightning unpaid" id="tiers">
  ${tiers.map((t, i) => {
    const bonus = t.creditSats > t.amountSats
      ? `<div class="tier-bonus">+${Math.round(((t.creditSats - t.amountSats) / t.amountSats) * 100)}% bonus</div>`
      : ''
    return `<div class="tier${i === chosen ? ' selected' : ''}" data-amount="${t.amountSats}" data-credit="${t.creditSats}" onclick="selectTier(this)">
      <div class="tier-label">${esc(t.label)}</div>
      <div class="tier-price">${formatSats(t.amountSats)} sats &rarr; ${formatSats(t.creditSats)} credits</div>
      ${bonus}
    </div>`
  }).join('\n  ')}
</div>` : ''

  const walletButtons: string[] = []
  walletButtons.push(`<button class="btn btn-primary lightning" id="btn-copy" onclick="copyInvoice()">Copy Invoice</button>`)
  walletButtons.push(`<button class="btn btn-secondary lightning hidden" id="btn-webln" onclick="payWebLN()">Pay with WebLN</button>`)
  if (cashuEnabled) {
    walletButtons.push(`<button class="btn btn-secondary" id="btn-cashu" onclick="showCashu()">Redeem Cashu Token</button>`)
  }

  return `
<h1>Payment Required</h1>
<div class="status status-polling" id="status">
  <span class="spinner"></span> Waiting for payment&hellip;
</div>
<div class="status status-notice unpaid${checkFailed ? '' : ' hidden'}" id="check-notice" role="alert">We can't check your payment right now. If you've already paid, don't pay again. Keep this page open, or come back to it shortly.</div>
<div class="status status-notice unpaid${cashuPending ? '' : ' hidden'}" id="cashu-notice" role="alert">A Cashu token for this invoice hasn't been confirmed yet. Don't pay another way, or you could pay twice. Keep this page open. If nothing changes after a minute, ${cashuEnabled
  ? "enter the same token and select Redeem Token again. If the token was invalid or already used, this invoice can't take a different one. Pay another way instead, or request a new invoice."
  : 'contact the service.'}
  <button class="btn btn-secondary" onclick="payAnotherWay()">Pay another way</button>
</div>
<div class="status status-notice unpaid hidden" id="wallet-notice" role="alert">Your wallet says it has paid. Waiting for the service to confirm it. Don't pay again. If your wallet shows no payment, reload this page.</div>
<div class="status status-notice hidden" id="gone-notice" role="alert">This invoice is no longer available. Don't pay it. If you've already paid, contact the service. Otherwise, request a new invoice.</div>
${tokenNotice(true)}

<div class="qr-wrap lightning unpaid" id="qr-wrap">${qrSvg}</div>

<div class="invoice-str lightning unpaid" id="invoice-str">${esc(invoice.bolt11)}</div>

${tiersHtml}

<div class="wallets unpaid">
  ${walletButtons.join('\n  ')}
</div>

<div class="unpaid hidden" id="cashu-form">
  <textarea placeholder="cashuA..." id="cashu-token"
    style="width:100%;padding:.5rem;border-radius:8px;border:1px solid #3a3a50;background:#0d0d15;color:#e0e0e0;font-size:.85rem;height:80px;resize:vertical;margin-bottom:.5rem"></textarea>
  <button class="btn btn-primary" onclick="redeemCashu()">Redeem Token</button>
</div>`
}

/** Shown between the payment and its token. The page's script puts the token above it. */
function tokenNotice(hidden: boolean): string {
  return `<div id="paid-result"></div>
<div class="status status-notice${hidden ? ' hidden' : ''}" id="token-notice" role="alert">Your access token isn't ready yet. Don't pay again. Keep this page open, or refresh it in a moment, and the token should appear here. If it doesn't, contact the service.</div>`
}

function renderPaidState(invoice: StoredInvoice, preimage?: string, tokenSuffix?: string): string {
  const effectiveSuffix = preimage || tokenSuffix
  const tokenLabel = preimage
    ? 'L402 Token (macaroon:preimage)'
    : 'L402 Token'
  const tokenValue = effectiveSuffix
    ? `${esc(invoice.macaroon)}:${esc(effectiveSuffix)}`
    : undefined
  const preimageHtml = preimage
    ? `
<div>
  <div class="token-label">Payment preimage</div>
  <div class="token-box" id="preimage">${esc(preimage)}</div>
</div>
`
    : ''

  // Without a preimage, a Cashu token may have paid, and it can credit less than the invoice
  const creditHtml = preimage
    ? `<div class="credit-bal" id="credit-bal">${formatSats(invoice.amountSats)} sats credited</div>`
    : ''

  return `
<h1>Payment Complete</h1>
<div class="status status-paid" id="status">Invoice paid successfully</div>
<div class="success-icon">&#9889;</div>
${creditHtml}

${preimageHtml}

${tokenValue ? `<div>
  <div class="token-label">${tokenLabel}</div>
  <div class="token-box" id="l402-token">${tokenValue}</div>
</div>

<button class="btn btn-success" onclick="copyToken()">Copy L402 Token</button>
<script>${copyTokenScript()}</script>` : tokenNotice(false)}`
}

function copyTokenScript(): string {
  return `
window.copyToken = function(){
  var str = document.getElementById('l402-token').textContent;
  navigator.clipboard.writeText(str).then(function(){
    var btn = document.querySelector('.btn-success');
    btn.textContent = 'Copied!';
    setTimeout(function(){btn.textContent='Copy L402 Token'},2000);
  });
};
`
}

function clientScript(): string {
  return `
(function(){
  var card = document.getElementById('card');
  var hash = card.dataset.paymentHash;
  var statusUrl = window.location.pathname + window.location.search;
  var statusToken = new URLSearchParams(window.location.search).get('token') || '';
  // Derive the mount base path so API calls work when toll-booth is mounted on a subpath.
  // The payment page is always served at <basePath>/invoice-status/<hash>, so strip from
  // '/invoice-status/' onwards to recover the base path (e.g. '' or '/pay').
  var _pathParts = window.location.pathname.split('/invoice-status/');
  var basePath = _pathParts.length > 1 ? _pathParts[0] : '';
  // A proxy can serve this page and those calls on different paths. If this invoice was opened by
  // choosing its amount on another page, go on using the path that worked there.
  var baseKey = 'toll-booth-base-';
  try {
    var knownBase = window.sessionStorage.getItem(baseKey + hash);
    if (knownBase !== null) basePath = knownBase;
  } catch {}

  // This page only ever deals with one invoice. Choosing another amount opens another page.
  //
  // A Lightning invoice can only be paid once, so trying it again is safe. Paying it with
  // both Lightning and Cashu is not: the customer pays twice, and may be credited once.
  var paid = card.dataset.paid === 'true';   // payment confirmed; never goes back
  var completed = false;      // the token is on screen
  var creditHtml = '', tokens = [], copyHtml = '';  // what is there
  var cashuMacaroon;          // from the answer to a redemption, if it sent one
  var macaroonConfirmed;      // that answer also confirmed the payment
  var proof;                  // settlement secret or preimage, kept for that macaroon if the page has none of its own
  var gone = false;           // the service no longer has this invoice
  var switching = false;      // waiting for another amount's invoice
  var tierRequest = 0;        // the newest request for one
  var walletPayments = 0;     // wallet payments that may still settle this invoice
  var walletPaid = false;     // the wallet says it paid, but the service has not confirmed it
  var mayHavePaid = false;    // a payment was started or confirmed here, now or before a reload
  var cashuAttempts = 0;      // Cashu tokens sent from here that may still settle this invoice
  var cashuUnsure = false;    // one of them ended without a clear answer
  var cashuClaimed = card.dataset.cashuPending === 'true';  // the service holds one, sent from any page
  var cashuOverruled = false; // the customer chose to pay another way regardless

  // A reload must not forget this: while the backend is down, even a payment that the
  // service has already confirmed looks unpaid again
  var paidKey = 'toll-booth-paid-' + hash;
  function recallPayment(){
    try { if (window.sessionStorage.getItem(paidKey) === '1') mayHavePaid = true; } catch {}
  }
  recallPayment();
  function setMayHavePaid(may){
    mayHavePaid = may;
    try {
      if (may) window.sessionStorage.setItem(paidKey, '1');
      else window.sessionStorage.removeItem(paidKey);
    } catch {}
  }
  // Paid when it opened, but its token was not ready, so the customer is told to refresh
  if (paid) setMayHavePaid(true);

  function show(id, visible){
    document.getElementById(id).classList.toggle('hidden', !visible);
  }

  function updateControls(){
    card.classList.toggle('switching', switching);
    card.classList.toggle('no-lightning', cashuLocked() || walletPaid);
    card.classList.toggle('is-gone', gone);
    card.classList.toggle('is-paid', paid);
    show('cashu-notice', cashuLocked() && (cashuUnsure || cashuClaimed));
    show('wallet-notice', walletPaid);
    show('gone-notice', gone);
  }

  function cashuLocked(){
    return !cashuOverruled && (cashuAttempts > 0 || cashuClaimed);
  }

  function canPayLightning(){
    return !paid && !gone && !switching && !walletPaid && !cashuLocked();
  }

  // For anything that could charge the customer a second time
  function canPayAnotherWay(){
    if (paid || gone || switching) return false;
    if (walletPayments) {
      alert('A wallet payment for this invoice is still in progress. If your wallet did not pay, reload this page.');
      return false;
    }
    if (mayHavePaid && !confirm('You may have paid this invoice already. Check your wallet before you continue: if that payment went through, you could pay twice. Continue?')) return false;
    setMayHavePaid(false);
    return true;
  }

  // Detect WebLN
  if (!paid && typeof window.webln !== 'undefined') show('btn-webln', true);

  // Poll for payment. Resolves to whether the service gave a clear answer, to 'unchecked' if it
  // did but could not check for a Lightning payment, or to 'late' if things may have changed since.
  var sent = 0, latest = 0;
  var outage = 0;             // how many had been sent when the last unclear answer arrived
  var maxAnswerAge = 10000;   // milliseconds for which an answer is good enough to pay on

  function serviceHoldsCashu(){
    if (cashuClaimed) return;
    cashuClaimed = true;
    // Another page may have sent it since the customer chose to pay another way
    cashuOverruled = false;
  }

  function check(){
    var poll = ++sent, asked = Date.now();
    function answer(d, missing){
      if (d.paid === true) showPaid(d.preimage, 0, d.token_suffix, card.dataset.macaroon || cashuMacaroon);
      if (paid) return true;
      // The service keeps a Cashu token until it settles or the invoice goes, so an unpaid
      // answer that does not mention one is out of date and never clears this
      if (d.cashu_pending === true) serviceHoldsCashu();
      // A deleted invoice does not come back. However late this news arrives, only a check
      // sent after it can show that it was wrong.
      if (missing) {
        gone = true;
        latest = sent + 1;
      }
      var unclear = d.paid !== false || d.check_failed === true;
      if (unclear) outage = sent;
      // Polls overlap when the backend is slow. Ignore an answer older than the one on screen.
      var late = poll < latest || Date.now() - asked > maxAnswerAge;
      if (poll >= latest) {
        latest = poll;
        show('check-notice', unclear);
        // Without a clear answer, the last one still stands
        if (d.paid === false) gone = false;
      }
      updateControls();
      if (gone || d.paid !== false) return gone;
      // An answer to a check sent before an outage was noticed may be out of date
      return late ? 'late' : poll <= outage ? 'unchecked' : true;
    }
    return fetch(statusUrl, {headers:{'Accept':'application/json'}})
      .then(function(r){
        if (!r.ok) return answer({}, r.status === 404);
        return r.json().then(function(d){ return answer(d, false); });
      })
      .catch(function(){ return answer({}); });
  }
  var pollInterval = setInterval(check, 3000);

  // Another page may have paid since the last poll, so ask again before starting any payment.
  // Pays nothing if the customer has chosen another amount, or come back, since request.
  async function checkedNow(request, acceptLate){
    var answer = await check();
    if (request !== tierRequest) return false;
    if (answer && (answer !== 'late' || acceptLate)) return answer;
    alert('The invoice could not be checked, so nothing was paid. Please try again.');
    return false;
  }

  // Browsers slow down or stop polling in a background tab
  document.addEventListener('visibilitychange', function(){
    if (document.visibilityState === 'visible' && !completed) check();
  });

  // Going back can restore this page as it was left, waiting for another amount or offering
  // an invoice that has since been paid. Drop that wait and check at once, but keep every
  // other lock: a reload would forget payments that may still go through.
  window.addEventListener('pageshow', function(e){
    if (!e.persisted || completed) return;
    // The customer may have opened this invoice again since, and paid it there
    recallPayment();
    tierRequest++;
    switching = false;
    // A page that was already paid when it opened has no controls
    if (!paid) updateControls();
    check();
  });

  window.copyInvoice = function(){
    if (!canPayLightning()) return;
    var str = document.getElementById('invoice-str').textContent;
    navigator.clipboard.writeText(str).then(function(){
      var btn = document.getElementById('btn-copy');
      btn.textContent = 'Copied!';
      setTimeout(function(){btn.textContent='Copy Invoice'},2000);
    });
  };

  window.payWebLN = async function(){
    if (!canPayLightning()) return;
    var paying = false, request = tierRequest;
    try {
      await window.webln.enable();
      // The service may have deleted the invoice since a late answer, and with it the token
      if (!await checkedNow(request, false) || !canPayLightning()) return;
      paying = true;
      walletPayments++;
      setMayHavePaid(true);
      await window.webln.sendPayment(document.getElementById('invoice-str').textContent);
      // Only the service can confirm it, so go on polling and allow no other payment
      walletPaid = true;
      updateControls();
    } catch {
      if (paying) walletPayments--;
      console.error('WebLN payment failed');
    }
  };

  window.selectTier = function(el){
    if (cashuLocked() || !canPayAnotherWay()) return;
    // Nothing on this page can be paid until the new invoice arrives, so the
    // customer cannot choose one amount and pay another
    switching = true;
    var request = ++tierRequest;
    updateControls();
    fetch(basePath + '/create-invoice', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({amountSats: parseInt(el.dataset.amount)})
    })
    .then(function(r){return r.json()})
    .then(function(d){
      if (paid || request !== tierRequest) return;
      // Another page may have sent a Cashu token for this invoice in the meantime
      if (!d.payment_url || typeof d.payment_url !== 'string' || cashuLocked()) throw new Error('No invoice');
      try { window.sessionStorage.setItem(baseKey + d.payment_hash, basePath); } catch {}
      // Open it as a new page, so the browser's back button still leads to this invoice.
      // The server does not know its mount path, so add it to a path exactly as the server
      // makes it. If a proxy has changed that in any way, it leads to the right place already.
      var made = '/invoice-status/' + d.payment_hash + '?token=';
      var untouched = d.payment_url.indexOf(made) === 0 && /^[0-9a-f]{64}$/.test(d.payment_url.slice(made.length));
      window.location.assign(untouched ? basePath + d.payment_url : d.payment_url);
    })
    .catch(function(){
      console.error('Tier selection failed');
      if (paid || request !== tierRequest) return;
      switching = false;
      updateControls();
      alert('The amount could not be changed. Please try again.');
    });
  };

  window.showCashu = function(){
    document.getElementById('cashu-form').classList.toggle('hidden');
  };

  // For a token that will never be confirmed, such as one that was already spent
  window.payAnotherWay = function(){
    if (paid || !confirm('Only continue if your Cashu token was invalid or already used. If it can still go through, you could pay twice. Continue?')) return;
    cashuOverruled = true;
    updateControls();
  };

  window.redeemCashu = async function(){
    var token = document.getElementById('cashu-token').value.trim(), request = tierRequest;
    if (!token || !canPayAnotherWay()) return;
    var answer = await checkedNow(request, true);
    if (!answer || !canPayAnotherWay()) return;
    // Cashu works while the Lightning node is down, but only the customer knows if they paid
    if (answer !== true && !confirm('The service cannot check for a Lightning payment right now. If you have already paid this invoice, you could pay twice by sending a Cashu token as well. Continue?')) return;
    // The mint may take the token even if no answer arrives, so nothing else can be
    // paid unless the server refuses the token. Redeeming it again is safe.
    cashuAttempts++;
    cashuOverruled = false;
    updateControls();
    fetch(basePath + '/cashu-redeem', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({token: token, paymentHash: hash, statusToken: statusToken})
    })
    .then(function(r){
      return r.json().then(function(d){
        var confirmed = !d.error && !!(d.token_suffix || (d.state !== 'pending' && (d.credited || d.credited === 0)));
        // This server never sends a macaroon, but a custom endpoint may, even before the payment is
        // confirmed. One from an older attempt that answers late must not replace a confirmed one.
        if (d.macaroon && !d.error && (confirmed || !macaroonConfirmed)) {
          cashuMacaroon = d.macaroon;
          macaroonConfirmed = confirmed;
          if (proof) showPaid(null, 0, proof, cashuMacaroon);
        }
        if (d.error) {
          if (r.status < 500) cashuAttempts--;
          else cashuUnsure = true;
          updateControls();
          if (!paid) alert(d.error);
        } else if (confirmed) {
          showPaid(null, d.credited, d.token_suffix, d.macaroon || card.dataset.macaroon || cashuMacaroon);
        } else {
          // 202 pending: another attempt is running, or the mint has not confirmed
          if (d.state === 'pending') serviceHoldsCashu();
          cashuUnsure = true;
          updateControls();
        }
      });
    })
    .catch(function(){
      cashuUnsure = true;
      updateControls();
    });
  };

  function escHtml(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
  function fmtSats(n){return Number(n).toLocaleString('en-GB')}

  // Called for every sign of payment. The first one stops further payments, even if
  // the token is not ready. Polling goes on until it is.
  function showPaid(preimage, creditedAmount, tokenSuffix, macaroon){
    if (!paid) {
      paid = true;
      gone = false;
      switching = false;
      setMayHavePaid(true);
      updateControls();
      var status = document.getElementById('status');
      status.className = 'status status-paid';
      status.textContent = 'Invoice paid successfully';
      document.querySelector('h1').textContent = 'Payment Complete';
      document.title = 'Payment Complete \\u2014 toll-booth';
      status.insertAdjacentHTML('afterend', '<div class="success-icon">&#9889;</div>');
    }
    if (creditedAmount) creditHtml = '<div class="credit-bal">' + fmtSats(creditedAmount) + ' sats credited</div>';

    if (!card.dataset.macaroon) proof = tokenSuffix || proof || preimage;
    if (preimage || tokenSuffix) {
      var macStr = macaroon ? escHtml(macaroon) : '', html = '';
      if (preimage) {
        var safePreimage = escHtml(preimage);
        html += '<div><div class="token-label">Payment preimage</div><div class="token-box" id="preimage">' + safePreimage + '</div></div>';
        if (macStr) html += '<div><div class="token-label">L402 Token (macaroon:preimage)</div><div class="token-box" id="l402-token">' + macStr + ':' + safePreimage + '</div></div>';
      } else if (macStr) {
        html += '<div><div class="token-label">L402 Token</div><div class="token-box" id="l402-token">' + macStr + ':' + escHtml(tokenSuffix) + '</div></div>';
      }
      // A poll and a redemption can both bring a token. Keep them all, the latest first. If one
      // comes again, show it once, with its preimage if either answer had it.
      if (html) {
        var key = macStr + ':' + escHtml(preimage || tokenSuffix);
        var same = tokens.filter(function(t){ return t.key === key; })[0];
        tokens = [same && !preimage ? same : {key: key, html: html}].concat(tokens.filter(function(t){ return t !== same; }));
        copyHtml = macStr ? '<button class="btn btn-success" onclick="copyToken()">Copy L402 Token</button>' : '';
      }
      completed = true;
      clearInterval(pollInterval);
    }
    show('token-notice', !completed);
    document.getElementById('paid-result').innerHTML = creditHtml + tokens.map(function(t, i){ return t.html + (i ? '' : copyHtml); }).join('');
  }
})();`
}

export function renderErrorPage(data: PaymentPageErrorData): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Invoice Not Found — toll-booth</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0a0a0f;color:#e0e0e0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1rem}
.card{background:#161622;border:1px solid #2a2a3a;border-radius:16px;padding:2rem;max-width:480px;width:100%;text-align:center}
h1{font-size:1.4rem;margin-bottom:1rem;color:#fff}
p{color:#a0a0b0;font-size:.9rem;line-height:1.5}
.hash{font-family:monospace;font-size:.7rem;color:#606070;word-break:break-all;margin-top:1rem}
</style>
</head>
<body>
<div class="card">
  <h1>Invoice Not Found</h1>
  <p>${esc(data.message)}</p>
  <div class="hash">${esc(data.paymentHash)}</div>
</div>
</body>
</html>`
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function formatSats(sats: number): string {
  return sats.toLocaleString('en-GB')
}
