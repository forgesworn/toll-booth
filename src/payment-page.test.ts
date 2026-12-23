// src/payment-page.test.ts
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { renderPaymentPage, renderErrorPage } from './payment-page.js'
import { handleCashuRedeem, REDEEM_LEASE_MS } from './core/cashu-redeem.js'
import { handleInvoiceStatus, renderInvoiceStatusHtml } from './core/invoice-status.js'
import { memoryStorage } from './storage/memory.js'
import type { StoredInvoice } from './storage/interface.js'

const mockInvoice: StoredInvoice = {
  paymentHash: 'abc123def456',
  bolt11: 'lnbc1000n1ptest...',
  amountSats: 1000,
  macaroon: 'bWFjYXJvb24=',
  createdAt: '2026-03-01T00:00:00Z',
}

describe('renderPaymentPage', () => {
  it('warns the payer only when the payment check failed', async () => {
    const page = (checkFailed?: boolean) => renderPaymentPage({
      invoice: mockInvoice, paid: false, checkFailed, tiers: [], cashuEnabled: false,
    })
    expect(await page()).toContain('<div class="status status-notice unpaid hidden" id="check-notice"')
    const html = await page(true)
    expect(html).toContain('<div class="status status-notice unpaid" id="check-notice"')
    expect(html).toContain("If you've already paid, don't pay again.")
    expect(html).toContain('<svg')
  })

  it('renders awaiting payment state with QR code', async () => {
    const html = await renderPaymentPage({
      invoice: mockInvoice,
      paid: false,
      tiers: [],
      cashuEnabled: false,
    })

    expect(html).toContain('Payment Required')
    expect(html).toContain('<svg')
    expect(html).toContain('lnbc1000n1ptest...')
    expect(html).toContain('Copy Invoice')
    expect(html).toContain('Waiting for payment')
    expect(html).toContain('data-payment-hash="abc123def456"')
    expect(html).toContain('data-macaroon="bWFjYXJvb24="')
  })

  it('renders paid state with preimage and L402 token', async () => {
    const html = await renderPaymentPage({
      invoice: mockInvoice,
      paid: true,
      preimage: 'deadbeef'.repeat(8),
      tiers: [],
      cashuEnabled: false,
    })

    expect(html).toContain('Payment Complete')
    expect(html).toContain('Invoice paid successfully')
    expect(html).toContain('deadbeef'.repeat(8))
    expect(html).toContain('Copy L402 Token')
    expect(html).toContain('1,000 sats credited')
  })

  it('renders credit tiers with volume discounts', async () => {
    const html = await renderPaymentPage({
      invoice: mockInvoice,
      paid: false,
      tiers: [
        { amountSats: 1000, creditSats: 1000, label: 'Starter' },
        { amountSats: 10_000, creditSats: 11_100, label: 'Pro' },
        { amountSats: 100_000, creditSats: 125_000, label: 'Business' },
      ],
      cashuEnabled: false,
    })

    expect(html).toContain('Starter')
    expect(html).toContain('Pro')
    expect(html).toContain('Business')
    expect(html).toContain('+11% bonus')
    expect(html).toContain('+25% bonus')
    // Starter has no bonus (amount === credit)
    expect(html).not.toContain('+0% bonus')
  })

  it('shows Cashu button when enabled', async () => {
    const html = await renderPaymentPage({
      invoice: mockInvoice,
      paid: false,
      tiers: [],
      cashuEnabled: true,
    })

    expect(html).toContain('Redeem Cashu Token')
    expect(html).toContain('id="cashu-form"')
  })

  it('hides NWC/Cashu when disabled', async () => {
    const html = await renderPaymentPage({
      invoice: mockInvoice,
      paid: false,
      tiers: [],
      cashuEnabled: false,
    })

    expect(html).not.toContain('Pay with Nostr Wallet Connect')
    expect(html).not.toContain('Redeem Cashu Token')
  })

  it('escapes HTML in invoice strings', async () => {
    const xssInvoice: StoredInvoice = {
      ...mockInvoice,
      bolt11: '<script>alert("xss")</script>',
    }
    const html = await renderPaymentPage({
      invoice: xssInvoice,
      paid: false,
      tiers: [],
      cashuEnabled: false,
    })

    expect(html).not.toContain('<script>alert("xss")</script>')
    expect(html).toContain('&lt;script&gt;')
  })

  it('includes no-JS fallback', async () => {
    const html = await renderPaymentPage({
      invoice: mockInvoice,
      paid: false,
      tiers: [],
      cashuEnabled: false,
    })

    expect(html).toContain('<noscript>')
    expect(html).toContain('Refresh to check payment status')
  })

  it('marks the tier this invoice buys, using its price when two tiers give the same credit', async () => {
    const selected = async (invoice: Partial<StoredInvoice>) => {
      const html = await renderPaymentPage({
        invoice: { ...mockInvoice, ...invoice },
        paid: false,
        tiers: [
          { amountSats: 1000, creditSats: 1000, label: 'Starter' },
          { amountSats: 250_000, creditSats: 300_000, label: 'Sale' },
          { amountSats: 300_000, creditSats: 300_000, label: 'Large' },
          { amountSats: 6.5, creditSats: 7, label: 'Fraction' },
          { amountSats: 250_000n as unknown as number, creditSats: 200_000, label: 'BigInt' },
        ],
        cashuEnabled: false,
      })
      return [...html.matchAll(/class="tier selected" data-amount="([\d.]+)"/g)].map(match => Number(match[1]))
    }
    expect(await selected({ amountSats: 1000 })).toEqual([1000])
    expect(await selected({ amountSats: 1000, bolt11: '' })).toEqual([1000])
    expect(await selected({ amountSats: 5 })).toEqual([])
    const bolt11 = 'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp' // 2500 micro-bitcoin, from the BOLT-11 examples
    expect(await selected({ amountSats: 300_000, bolt11 })).toEqual([250_000])
    // A Cashu-only invoice has no price to tell them apart, so mark one, never both
    expect(await selected({ amountSats: 300_000, bolt11: '' })).toEqual([250_000])
    // The types rule out these two, but they must not break the page
    expect(await selected({ amountSats: 200_000, bolt11 })).toEqual([250_000])
    expect(await selected({ amountSats: 7, bolt11 })).toEqual([])
  })

  it('includes polling script when not paid', async () => {
    const html = await renderPaymentPage({
      invoice: mockInvoice,
      paid: false,
      tiers: [],
      cashuEnabled: false,
    })

    expect(html).toContain("console.error('WebLN payment failed')")
    expect(html).toContain("console.error('Tier selection failed')")
    expect(html).toContain('setInterval')
    expect(html).toContain('window.location.pathname + window.location.search')
    expect(html).toContain('statusToken')
  })

  it('does not include polling script when paid', async () => {
    const html = await renderPaymentPage({
      invoice: mockInvoice,
      paid: true,
      preimage: 'deadbeef'.repeat(8),
      tiers: [],
      cashuEnabled: false,
    })

    expect(html).not.toContain('setInterval')
  })

  it('renders a settled token when payment is complete without a Lightning preimage', async () => {
    const html = await renderPaymentPage({
      invoice: mockInvoice,
      paid: true,
      tokenSuffix: 'cashu-settlement-secret-abc',
      tiers: [],
      cashuEnabled: true,
    })

    expect(html).toContain('L402 Token')
    expect(html).toContain('bWFjYXJvb24=:cashu-settlement-secret-abc')
    expect(html).not.toContain('Payment preimage')
  })

  it('tells a payer without a token yet not to pay again, and offers a refresh without JavaScript', async () => {
    const page = (preimage?: string) => renderPaymentPage({
      invoice: mockInvoice, paid: true, preimage, tiers: [], cashuEnabled: true,
    })
    const html = await page()
    expect(html).toContain("Your access token isn't ready yet. Don't pay again.")
    // An automatic refresh could turn this into an unpaid page during an outage
    expect(html).not.toContain('http-equiv="refresh"')
    expect(html).toContain('class="noscript-refresh"')
    expect(html).not.toContain('bWFjYXJvb24=:')
    expect(await page('pre')).not.toContain('class="noscript-refresh"')
  })

  it('states the credit only for a Lightning payment, as a Cashu token can credit less', async () => {
    const page = (proof: object) => renderPaymentPage({ invoice: mockInvoice, paid: true, ...proof, tiers: [], cashuEnabled: true })
    expect(await page({ preimage: 'pre', tokenSuffix: 'pre' })).toContain('1,000 sats credited')
    expect(await page({ tokenSuffix: 'secret' })).not.toContain('id="credit-bal"')
    expect(await page({})).not.toContain('id="credit-bal"')
  })

  it('hides Lightning and warns from the start while a Cashu token is unconfirmed', async () => {
    const page = (cashuPending?: boolean, paid = false, cashuEnabled = true) => renderPaymentPage({
      invoice: mockInvoice, paid, cashuPending, tiers: [], cashuEnabled,
    })
    const html = await page(true)
    expect(html).toContain('<div class="card no-lightning" id="card"')
    expect(html).toContain('<div class="status status-notice unpaid" id="cashu-notice"')
    expect(html).toContain('onclick="payAnotherWay()"')
    expect(await page()).toContain('<div class="card" id="card"')
    expect(await page()).toContain('<div class="status status-notice unpaid hidden" id="cashu-notice"')
    expect(await page(true, true)).toContain('<div class="card" id="card"')
    // The claim can outlast the operator's Cashu setting, and then there is no button to use
    expect(html).toContain('select Redeem Token again')
    const withoutCashu = await page(true, false, false)
    expect(withoutCashu).toContain('<div class="status status-notice unpaid" id="cashu-notice"')
    expect(withoutCashu).toContain('If nothing changes after a minute, contact the service.')
    expect(withoutCashu).not.toContain('select Redeem Token')
  })

  it('shows a settled token when the preimage is empty', async () => {
    const html = await renderPaymentPage({
      invoice: mockInvoice, paid: true, preimage: '', tokenSuffix: 'secret', tiers: [], cashuEnabled: true,
    })
    expect(html).toContain('bWFjYXJvb24=:secret')
    expect(html).not.toContain("isn't ready yet")
  })
})

describe('payment page script', () => {
  /** Lets every reply that is ready reach the page. */
  const settle = async () => { for (let i = 0; i < 40; i++) await null }

  /** Runs the page's own script against a stub DOM, leaving every request for the test to answer. */
  const scripts = new Map<string, Function>()

  async function openPage({
    paid = false, preimage = paid ? 'pre' : undefined as string | undefined, cashuPending = false, mount = '', statusToken = 't',
    webln = undefined as object | undefined,
    session = new Map<string, string>(),
    html = undefined as string | undefined,
    serve = undefined as ((url: string, init: RequestInit) => Promise<object>) | undefined,
    manualPolls = false,
  } = {}) {
    html ??= await renderPaymentPage({ invoice: mockInvoice, paid, preimage, cashuPending, tiers: [{ amountSats: 1, creditSats: 1, label: 'A' }], cashuEnabled: true })
    const data = Object.fromEntries([...html.match(/<div class="card[^>]*>/)![0].matchAll(/data-([\w-]+)="([^"]*)"/g)]
      .map(([, name, value]) => [name.replace(/-(\w)/g, (_, letter) => letter.toUpperCase()), value]))
    const elements = new Map<string, any>()
    const element = (id: string) => {
      if (!elements.has(id)) {
        const [tag = ''] = html!.match(new RegExp(`<[^>]*id="${id}"[^>]*>`)) ?? []
        const classes = new Set((tag.match(/class="([^"]*)"/)?.[1] ?? '').split(' '))
        elements.set(id, {
          classes,
          dataset: id === 'card' ? data : {},
          style: {}, textContent: html!.match(new RegExp(`id="${id}">([^<]*)<`))?.[1] ?? '', value: 'cashuA', added: '', innerHTML: '',
          insertAdjacentHTML(_where: string, html: string) { this.added += html },
          classList: {
            toggle: (name: string, on = !classes.has(name)) => { classes[on ? 'add' : 'delete'](name) },
          },
        })
      }
      return elements.get(id)
    }
    type Call = { url: string; body?: any; answer(status: number, body?: object): Promise<void>; fail(): Promise<void> }
    /** The page as the browser has it, so that looking up an element it lacks gives null. */
    const body = html.replace(/<script>[\s\S]*?<\/script>/g, '')
    const markup = () => body + [...elements.values()].map(e => e.added + e.innerHTML).join('')
    /** Does something that checks the invoice before paying, and answers that check, which `polls` leaves out. */
    async function checked(act: () => unknown, status: number, body: object) {
      const before = page.polls.length
      void act()
      await settle()
      if (page.polls.length > before) await page.polls.pop()!.answer(status, body)
    }
    const shows = (id: string) => {
      const { classes } = element(id), card = element('card').classes
      return markup().includes(`id="${id}"`) && !classes.has('hidden') && !(classes.has('unpaid') && (card.has('is-paid') || card.has('is-gone'))) &&
        !(classes.has('lightning') && card.has('no-lightning'))
    }
    const page = {
      get warning() { return shows('check-notice') },
      get blocked() { return element('card').classes.has('switching') },
      get lightningHidden() { return element('card').classes.has('no-lightning') },
      get paid() { return element('card').classes.has('is-paid') },
      /** What the script added: the token, or nothing. */
      get token() { return element('paid-result').innerHTML as string },
      shows,
      markup,
      copied: '',
      confirms: [] as string[],
      agree: true as boolean | ((message: string) => boolean),
      opened: [] as string[],
      reloads: 0,
      /** Polls now, or does nothing once the page has stopped polling. */
      poll: () => {},
      onshow: (_event: { persisted: boolean }) => {},
      turn: (_state: 'visible' | 'hidden') => {},
      redeem: (status = 200, body: object = { paid: false }) => checked(() => page.window.redeemCashu(), status, body),
      payWebLN: (status = 200, body: object = { paid: false }) => checked(() => page.window.payWebLN(), status, body),
      /** Clicks the first amount on offer, if the page offers any. */
      chooseTier() {
        const [tag] = body.match(/<div class="tier[ "][^>]*>/) ?? []
        if (tag) page.window.selectTier({ dataset: { amount: tag.match(/data-amount="([^"]*)"/)?.[1] } })
      },
      alerts: [] as string[],
      element,
      polls: [] as Call[],
      posts: [] as Call[],
      window: {
        ...(webln && { webln }),
        location: {
          pathname: `${mount}/invoice-status/${data.paymentHash}`, search: '?token=' + statusToken,
          assign(url: string) { page.opened.push(url) },
          reload() { page.reloads++ },
        },
        sessionStorage: {
          getItem: (key: string) => session.get(key) ?? null,
          setItem(key: string, value: string) { session.set(key, value) },
          removeItem(key: string) { session.delete(key) },
        },
        addEventListener(name: string, listener: () => void) { if (name === 'pageshow') page.onshow = listener },
      } as any,
      /** Clicks the copy button in the markup the customer sees, and returns what it copied. */
      async copyToken() {
        const shown = paid && preimage ? html! : page.token
        element('l402-token').textContent = shown.match(/id="l402-token">([^<]+)</)![1]
        run('window.' + shown.match(/<button class="btn btn-success" onclick="([^"]+)"/)![1])
        await settle()
        return page.copied
      },
      tick: (times = 1) => vi.advanceTimersByTimeAsync(3000 * times),
    }
    const browser: Record<string, unknown> = {
      window: page.window,
      setInterval(poll: () => void, ms: number) { page.poll = poll; return manualPolls ? undefined : setInterval(poll, ms) },
      clearInterval(id: ReturnType<typeof setInterval>) { page.poll = () => {}; clearInterval(id) },
      alert(message: string) { page.alerts.push(message) },
      confirm(message: string) { page.confirms.push(message); return typeof page.agree === 'function' ? page.agree(message) : page.agree },
      navigator: { clipboard: { writeText: async (text: string) => { page.copied = text } } },
      document: {
        addEventListener(name: string, listener: () => void) {
          if (name === 'visibilitychange') page.turn = state => { this.visibilityState = state; listener() }
        },
        visibilityState: 'visible',
        getElementById: (id: string) => markup().includes(`id="${id}"`) ? element(id) : null, querySelector: element, querySelectorAll: () => [],
      },
      fetch: serve ?? ((url: string, init: RequestInit) => new Promise((resolve, reject) => {
        (init.method === 'POST' ? page.posts : page.polls).push({
          url,
          body: init.body && JSON.parse(init.body as string),
          async answer(status, body = {}) { resolve({ ok: status >= 200 && status < 300, status, json: async () => body }); await settle() },
          async fail() { reject(new Error('offline')); await settle() },
        })
      })),
    }
    /** Runs a script with this page's own browser. Thousands of node:vm contexts can crash Node. */
    function run(script: string) {
      const names = Object.keys(browser)
      let compiled = scripts.get(script)
      if (!compiled) scripts.set(script, compiled = new Function(...names, script))
      compiled(...names.map(name => browser[name]))
    }
    for (const [, script] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) run(script)
    return page
  }

  const tier = (hash: string) => ({ bolt11: 'lnbc-' + hash, payment_hash: hash, macaroon: 'mac-' + hash, payment_url: `/invoice-status/${hash}?token=${hash}` })

  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('can copy the token from a page opened after payment, without polling', async () => {
    const page = await openPage({ paid: true })
    expect(await page.copyToken()).toBe('bWFjYXJvb24=:pre')
    await page.tick(2)
    expect(page.polls).toHaveLength(0)
  })

  it('warns while checks fail and ignores answers older than the one shown', async () => {
    const page = await openPage()
    await page.tick(7)
    expect(page.polls).toHaveLength(7)

    await page.polls[0].answer(200, { paid: false, check_failed: true })
    expect(page.warning).toBe(true)
    await page.polls[2].answer(200, { paid: false })
    expect(page.warning).toBe(false)
    await page.polls[1].answer(200, { paid: false, check_failed: true })
    expect(page.warning).toBe(false)
    await page.polls[3].fail()
    expect(page.warning).toBe(true)
    await page.polls[4].answer(200, { paid: false })
    expect(page.warning).toBe(false)
    await page.polls[6].answer(502)
    expect(page.warning).toBe(true)
    await page.polls[5].answer(200, { paid: false })
    expect(page.warning).toBe(true)
  })

  it.each([
    ['an answer without a payment state', 200, {}],
    ['a payment state of the wrong type', 200, { paid: 'false' }],
  ])('warns after %s', async (_what, status, body) => {
    const page = await openPage()
    await page.tick()
    await page.polls[0].answer(status, body)
    expect(page.warning).toBe(true)
    expect(page.element('h1').textContent).toBe('')
  })

  it.each([
    ['on the page', {}],
    ['before the page was opened', { paid: true, preimage: '' }],
  ])('keeps a payment confirmed %s until its token is ready', async (_when, options) => {
    const page = await openPage({ ...options, webln: {} })
    await page.tick(1)
    await page.polls[0].answer(200, { paid: true })
    expect(page.shows('token-notice')).toBe(true)
    await page.tick(4)
    expect(page.polls).toHaveLength(5)
    await page.polls[1].answer(200, { paid: false, check_failed: true })
    await page.polls[2].fail()
    if (!('paid' in options)) expect(page.element('check-notice').classes).toContain('hidden')
    await page.polls[3].answer(200, { paid: false })
    expect(page.shows('token-notice')).toBe(true)
    expect(page.token).toBe('')
    expect(page.reloads).toBe(0)

    // Nothing can be paid meanwhile
    if (!('paid' in options)) await page.redeem()
    page.chooseTier()
    page.window.copyInvoice()
    expect(page.posts).toHaveLength(0)
    expect(page.copied).toBe('')

    await page.polls[4].answer(200, { paid: true, preimage: 'pre' })
    expect(page.token).toContain('>bWFjYXJvb24=:pre<')
    expect(page.shows('token-notice')).toBe(false)
    await page.tick(2)
    expect(page.polls).toHaveLength(5)
  })

  it.each([
    ['arrives', (post: any) => post.answer(200, tier('large'))],
    ['fails', (post: any) => post.answer(500, {})],
    ['gets no answer', (post: any) => post.fail()],
  ])('stays on a payment without a token when the chosen tier then %s', async (_how, reply) => {
    const page = await openPage()
    await page.tick(2)
    page.chooseTier()
    await page.polls[0].answer(200, { paid: true })
    expect(page.paid).toBe(true)
    expect(page.blocked).toBe(false)
    await reply(page.posts[0])
    expect(page.opened).toEqual([])
    expect(page.alerts).toEqual([])
    await page.polls[1].answer(200, { paid: true, preimage: 'pre' })
    expect(page.token).toContain('>bWFjYXJvb24=:pre<')
  })

  it('shows a payment once, clears the notice and stops polling', async () => {
    const page = await openPage()
    await page.tick(3)
    await page.polls[0].answer(502)
    expect(page.warning).toBe(true)
    await page.polls[1].answer(200, { paid: true, preimage: 'pre' })
    expect(page.warning).toBe(false)
    expect(page.element('h1').textContent).toBe('Payment Complete')
    const shown = page.token
    expect(shown).toContain('bWFjYXJvb24=:pre')
    expect(await page.copyToken()).toBe('bWFjYXJvb24=:pre')
    await page.polls[2].answer(502)
    expect(page.warning).toBe(false)
    await page.tick(3)
    expect(page.polls).toHaveLength(3)
    expect(page.token).toBe(shown)
  })

  it('ignores a poll answered after a Cashu token paid the invoice', async () => {
    const page = await openPage()
    await page.tick()
    await page.redeem()
    await page.posts[0].answer(200, { credited: 5, token_suffix: 'secret' })
    const shown = page.token
    expect(shown).toContain('bWFjYXJvb24=:secret')
    await page.polls[0].answer(200, { paid: true, token_suffix: 'secret' })
    expect(page.token).toBe(shown)
    expect(page.warning).toBe(false)
  })

  it('shows the payment once when a poll reports it before the Cashu reply arrives', async () => {
    const page = await openPage()
    await page.tick()
    await page.redeem()
    await page.polls[0].answer(200, { paid: true, token_suffix: 'secret' })
    const shown = page.token
    expect(shown).toContain('bWFjYXJvb24=:secret')
    await page.posts[0].answer(200, { credited: 5, token_suffix: 'secret' })
    expect(page.token).toBe('<div class="credit-bal">5 sats credited</div>' + shown)
  })

  it.each([[202, { state: 'pending', credited: 0 }], [200, { state: 'pending', credited: 5 }]])(
    'waits when a custom endpoint sends an amount with a pending reply (%i)', async (status, body) => {
      const page = await openPage()
      await page.redeem()
      await page.posts[0].answer(status, body)
      expect(page.token).toBe('')
      expect(page.shows('cashu-notice')).toBe(true)
      expect(page.lightningHidden).toBe(true)
      await page.redeem()
      await page.posts[1].answer(200, { credited: 5, token_suffix: 'secret' })
      expect(page.token).toContain('>bWFjYXJvb24=:secret<')
    })

  it('shows a token that arrives with a pending reply', async () => {
    const page = await openPage()
    await page.redeem()
    await page.posts[0].answer(202, { state: 'pending', token_suffix: 'secret' })
    expect(page.token).toContain('>bWFjYXJvb24=:secret<')
  })

  it.each([[202, { state: 'pending' }], [400, { error: 'Invalid request' }]])(
    'shows no alert when a Cashu reply of %i arrives after the payment', async (status, body) => {
      const page = await openPage()
      await page.tick()
      await page.redeem()
      await page.polls[0].answer(200, { paid: true, token_suffix: 'secret' })
      await page.posts[0].answer(status, body)
      expect(page.alerts).toEqual([])
    })

  it.each([
    ['is in flight', async () => {}],
    ['is pending', (post: { answer(status: number, body?: object): Promise<void> }) => post.answer(202, { state: 'pending', retryAfterMs: 2000 })],
    ['got no answer', (post: { fail(): Promise<void> }) => post.fail()],
    ['hit a server error', (post: { answer(status: number, body?: object): Promise<void> }) => post.answer(500, { error: 'Cashu redemption failed' })],
  ])('lets nothing else be paid while its Cashu redemption %s', async (_when, reply) => {
    const sendPayment = vi.fn(), enable = vi.fn(async () => {})
    const page = await openPage({ webln: { enable, sendPayment } })
    await page.redeem()
    await reply(page.posts[0])
    expect(page.lightningHidden).toBe(true)
    expect(page.shows('cashu-notice')).toBe(_when !== 'is in flight')
    page.chooseTier()
    page.window.copyInvoice()
    await page.payWebLN()
    expect(page.posts).toHaveLength(1)
    expect(page.copied).toBe('')
    expect(enable).not.toHaveBeenCalled()
    await page.redeem()
    await page.posts[1].answer(200, { credited: 5, token_suffix: 'secret' })
    expect(page.token).toContain('>bWFjYXJvb24=:secret<')
    expect(page.opened).toEqual([])
  })

  it('blocks other payments again when a retry is refused after an unconfirmed attempt', async () => {
    const page = await openPage()
    await page.redeem()
    expect(page.shows('cashu-notice')).toBe(false)
    await page.posts[0].fail()
    expect(page.shows('cashu-notice')).toBe(true)
    await page.redeem()
    await page.posts[1].answer(400, { error: 'Invalid request' })
    expect(page.lightningHidden).toBe(true)
    expect(page.shows('cashu-notice')).toBe(true)
  })

  it('hides every way to pay by Lightning while a Cashu token is unconfirmed or the amount is changing', async () => {
    const html = await renderPaymentPage({
      invoice: mockInvoice, paid: false, tiers: [{ amountSats: 1, creditSats: 1, label: 'A' }], cashuEnabled: true,
    })
    expect(html).toContain('.switching .lightning{visibility:hidden}')
    expect(html).toContain('.no-lightning .lightning,.is-paid .unpaid,.is-gone .unpaid,.is-gone #status{display:none}')
    for (const id of ['qr-wrap', 'invoice-str', 'tiers', 'btn-copy', 'btn-webln']) {
      expect(html).toMatch(new RegExp(`class="[^"]*\\blightning\\b[^"]*" id="${id}"`))
    }
    for (const id of ['qr-wrap', 'invoice-str', 'tiers', 'check-notice', 'cashu-notice', 'wallet-notice', 'cashu-form']) {
      expect(html).toMatch(new RegExp(`class="[^"]*\\bunpaid\\b[^"]*" id="${id}"`))
    }
  })

  it('lets nothing be paid between choosing a tier and opening its invoice', async () => {
    const sendPayment = vi.fn(), enable = vi.fn(async () => {})
    const page = await openPage({ webln: { enable, sendPayment } })
    page.chooseTier()
    expect(page.blocked).toBe(true)
    await page.redeem()
    page.window.copyInvoice()
    await page.payWebLN()
    page.chooseTier()
    expect(page.posts.map(post => [post.url, post.body])).toEqual([['/create-invoice', { amountSats: 1 }]])
    expect(enable).not.toHaveBeenCalled()
    expect(page.copied).toBe('')
    await page.posts[0].answer(200, tier('large'))
    expect(page.opened).toEqual(['/invoice-status/large?token=large'])
    expect(page.blocked).toBe(true)
  })

  it.each([
    ['refused', (post: { answer(status: number, body?: object): Promise<void> }) => post.answer(429, { error: 'Too many' })],
    ['unanswered', (post: { fail(): Promise<void> }) => post.fail()],
  ])('returns to the same invoice when a tier is %s', async (_how, reply) => {
    const page = await openPage()
    page.chooseTier()
    await reply(page.posts[0])
    expect(page.blocked).toBe(false)
    expect(page.opened).toEqual([])
    expect(page.alerts).toEqual(['The amount could not be changed. Please try again.'])
    await page.redeem()
    expect(page.posts).toHaveLength(2)
  })

  it('opens a tier that has no Lightning invoice', async () => {
    const page = await openPage()
    page.chooseTier()
    await page.posts[0].answer(200, { ...tier('large'), bolt11: '' })
    expect(page.opened).toEqual(['/invoice-status/large?token=large'])
  })

  it('allows no second payment while a wallet payment is open, and asks first after a wallet error', async () => {
    let refuse = (_error: Error) => {}
    const sendPayment = vi.fn(() => new Promise((_resolve, reject) => { refuse = reject }))
    const page = await openPage({ webln: { enable: async () => {}, sendPayment } })
    expect(page.shows('btn-webln')).toBe(true)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await page.payWebLN()
    for (const pay of [() => page.chooseTier(), () => page.redeem()]) {
      await pay()
      expect(page.posts).toHaveLength(0)
      expect(page.alerts.pop()).toContain('still in progress')
    }
    refuse(new Error('timed out'))
    await settle()

    // The error may not mean that the wallet did not pay
    page.agree = false
    for (const pay of [() => page.chooseTier(), () => page.redeem()]) {
      await pay()
      expect(page.posts).toHaveLength(0)
      expect(page.confirms.pop()).toContain('you could pay twice')
    }
    // The same Lightning invoice cannot be paid twice, so trying it again needs no question
    page.window.copyInvoice()
    expect(page.copied).toBe(mockInvoice.bolt11)
    await page.payWebLN()
    expect(sendPayment).toHaveBeenCalledTimes(2)
    refuse(new Error('cancelled'))
    await settle()
    log.mockRestore()

    page.agree = true
    page.chooseTier()
    expect(page.posts).toHaveLength(1)
  })

  it('asks nothing when the wallet fails before it is asked to pay', async () => {
    const page = await openPage({ webln: { enable: async () => { throw new Error('locked') } } })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await page.payWebLN()
    log.mockRestore()
    page.chooseTier()
    expect(page.confirms).toEqual([])
    expect(page.posts).toHaveLength(1)
  })

  it.each([
    ['another tier was chosen', (page: any) => page.chooseTier()],
    ['a Cashu token was sent', (page: any) => page.redeem()],
  ])('does not pay from a wallet that connects after %s', async (_what, act) => {
    let connect = () => {}
    const sendPayment = vi.fn()
    const page = await openPage({ webln: { enable: () => new Promise<void>(resolve => { connect = resolve }), sendPayment } })
    void page.window.payWebLN()
    await act(page)
    connect()
    await settle()
    await page.polls[0].answer(200, { paid: false })
    expect(sendPayment).not.toHaveBeenCalled()
  })

  it('pays only after a fresh answer says that nothing else has', async () => {
    const sendPayment = vi.fn(async () => {})
    const open = () => openPage({ webln: { enable: async () => {}, sendPayment } })
    const ways = [
      { pay: (page: any, ...answer: any[]) => page.payWebLN(...answer), tried: (_page: any) => sendPayment.mock.calls.length },
      { pay: (page: any, ...answer: any[]) => page.redeem(...answer), tried: (page: any) => page.posts.length },
    ]
    for (const { pay, tried } of ways) {
      const page = await open()
      await pay(page, 200, { paid: true, preimage: 'pre' })
      expect(tried(page)).toBe(0)
      expect(page.token).toContain('>bWFjYXJvb24=:pre<')
      expect(page.alerts).toEqual([])

      const gone = await open()
      await pay(gone, 404, {})
      expect(tried(gone)).toBe(0)
      expect(gone.shows('gone-notice')).toBe(true)
      expect(gone.alerts).toEqual([])

      const cut = await open()
      await pay(cut, 502)
      expect(tried(cut)).toBe(0)
      expect(cut.alerts).toEqual(['The invoice could not be checked, so nothing was paid. Please try again.'])
      // The service answered, and Cashu still works while the Lightning node is down
      await pay(cut, 200, { paid: false, check_failed: true })
      expect(tried(cut)).toBe(1)
      // A wallet pays a Lightning invoice only once, so only Cashu needs the customer's word
      expect(cut.confirms).toHaveLength(cut.posts.length)
      sendPayment.mockClear()
    }

    const page = await open()
    await page.payWebLN(200, { paid: false, cashu_pending: true })
    expect(sendPayment).not.toHaveBeenCalled()
    expect(page.lightningHidden).toBe(true)
  })

  it('asks each time before it sends a Cashu token while Lightning payments cannot be checked', async () => {
    const outage = { paid: false, check_failed: true }
    const page = await openPage()
    page.agree = false
    await page.redeem(200, outage)
    expect(page.confirms.pop()).toContain('you could pay twice')
    expect(page.posts).toHaveLength(0)
    expect(page.shows('cashu-notice')).toBe(false)

    page.agree = true
    await page.redeem(200, outage)
    expect(page.posts).toHaveLength(1)
    await page.posts[0].answer(202, { state: 'pending' })

    page.agree = false
    await page.redeem(200, outage)
    expect(page.posts).toHaveLength(1)
    expect(page.lightningHidden).toBe(true)
    expect(page.confirms).toHaveLength(2)

    await page.redeem()
    expect(page.posts).toHaveLength(2)
    expect(page.confirms).toHaveLength(2)
  })

  it('pays nothing when a late answer says the invoice is gone', async () => {
    const sendPayment = vi.fn(async () => {})
    for (const pay of ['payWebLN', 'redeemCashu']) {
      // The service may delete the invoice after it answered the later question
      for (const [first, second] of [[0, 1], [1, 0]]) {
        const page = await openPage({ webln: { enable: async () => {}, sendPayment } })
        void page.window[pay]()
        await settle()
        await page.tick()
        await page.polls[first].answer(...(first === 0 ? [404] as const : [200, { paid: false }] as const))
        await page.polls[second].answer(...(second === 0 ? [404] as const : [200, { paid: false }] as const))
        expect(page.shows('gone-notice')).toBe(true)
        expect(page.posts).toHaveLength(0)
      }
    }
    expect(sendPayment).not.toHaveBeenCalled()
  })

  it.each([
    ['a newer answer', 1, true],
    ['a delay', 4, false],
  ])('asks no wallet to pay on an answer that is out of date because of %s', async (_what, ticks, overtaken) => {
    const sendPayment = vi.fn(async () => {})
    const page = await openPage({ webln: { enable: async () => {}, sendPayment } })
    void page.window.payWebLN()
    await settle()
    await page.tick(ticks)
    if (overtaken) await page.polls[1].answer(200, { paid: false })
    // The service may have deleted the invoice since it gave this answer
    await page.polls[0].answer(200, { paid: false })
    expect(sendPayment).not.toHaveBeenCalled()
    expect(page.alerts).toEqual(['The invoice could not be checked, so nothing was paid. Please try again.'])

    await page.payWebLN()
    expect(sendPayment).toHaveBeenCalledTimes(1)
  })

  it('accepts an answer that takes a few seconds', async () => {
    const sendPayment = vi.fn(async () => {})
    const page = await openPage({ webln: { enable: async () => {}, sendPayment } })
    void page.window.payWebLN()
    await settle()
    await page.tick(3)
    await page.polls[0].answer(200, { paid: false })
    expect(sendPayment).toHaveBeenCalledTimes(1)
    expect(page.alerts).toEqual([])
  })

  it('asks before it sends a Cashu token on an answer that is out of date', async () => {
    for (const agree of [false, true]) {
      const page = await openPage()
      page.agree = agree
      void page.window.redeemCashu()
      await page.tick(4)
      await page.polls[0].answer(200, { paid: false })
      expect(page.confirms).toEqual([expect.stringContaining('you could pay twice')])
      expect(page.posts).toHaveLength(agree ? 1 : 0)
    }
  })

  it.each([
    ['chooses another amount', async (page: any) => {
      page.chooseTier()
      await page.posts.pop().answer(500)
      expect(page.blocked).toBe(false)
    }],
    ['goes back to this page', async (page: any) => page.onshow({ persisted: true })],
  ])('drops a payment that has not started if the customer %s', async (_what, act) => {
    const sendPayment = vi.fn(async () => {})
    let connect = () => {}
    const enable = () => new Promise<void>(resolve => { connect = resolve })
    for (const pay of ['payWebLN', 'redeemCashu', 'payWebLN, still connecting']) {
      const page = await openPage({ webln: { enable, sendPayment } })
      void page.window[pay.split(',')[0]]()
      if (pay === 'payWebLN') connect()
      await settle()
      await act(page)
      connect()
      await settle()
      for (const poll of page.polls) await poll.answer(200, { paid: false })
      expect(sendPayment).not.toHaveBeenCalled()
      expect(page.posts).toHaveLength(0)
    }
  })

  it.each([
    ['reports an outage', (poll: any) => poll.answer(200, { paid: false, check_failed: true })],
    ['answers with an error', (poll: any) => poll.answer(502)],
    ['cannot be reached', (poll: any) => poll.fail()],
  ])('asks before it sends a Cashu token if the service %s during the check', async (_what, fails) => {
    for (const other of [0, 1]) {
      const page = await openPage()
      page.agree = false
      if (other === 0) await page.tick()
      void page.window.redeemCashu()
      await settle()
      if (other === 1) await page.tick()
      await fails(page.polls[other])
      await page.polls[1 - other].answer(200, { paid: false })
      expect(page.confirms.pop()).toContain('cannot check for a Lightning payment')
      expect(page.posts).toHaveLength(0)

      page.agree = true
      const asked = page.confirms.length
      await page.redeem()
      expect(page.confirms).toHaveLength(asked)
      expect(page.posts).toHaveLength(1)
    }
  })

  it('sends no Cashu token if the wallet is asked to pay during the check', async () => {
    const page = await openPage({ webln: { enable: async () => {}, sendPayment: () => new Promise(() => {}) } })
    page.window.redeemCashu()
    await page.payWebLN()
    await page.polls[0].answer(200, { paid: false })
    expect(page.posts).toHaveLength(0)
    expect(page.alerts.pop()).toContain('still in progress')
  })

  it('asks whether the customer already paid before it checks, so that no answer is out of date', async () => {
    const page = await openPage({ session: new Map([['toll-booth-paid-' + mockInvoice.paymentHash, '1']]) })
    page.agree = false
    page.window.redeemCashu()
    await settle()
    expect(page.confirms).toHaveLength(1)
    expect(page.polls).toHaveLength(0)
    expect(page.posts).toHaveLength(0)
  })

  it('checks at once when the customer returns to its tab', async () => {
    const page = await openPage()
    page.turn('hidden')
    expect(page.polls).toHaveLength(0)
    page.turn('visible')
    expect(page.polls).toHaveLength(1)
    await page.polls[0].answer(200, { paid: true, preimage: 'pre' })
    page.turn('visible')
    expect(page.polls).toHaveLength(1)
  })

  it('checks at once when the back button restores a page opened after payment, before its token was ready', async () => {
    const page = await openPage({ paid: true, preimage: '' })
    page.onshow({ persisted: true })
    page.turn('visible')
    expect(page.polls).toHaveLength(2)
    await page.polls[0].answer(200, { paid: false, cashu_pending: true })
    await page.polls[1].answer(200, { paid: true, preimage: 'pre' })
    expect(page.token).toContain('>bWFjYXJvb24=:pre<')
  })

  it('checks for a payment at once when the back button restores it', async () => {
    const page = await openPage()
    page.onshow({ persisted: false })
    expect(page.polls).toHaveLength(0)
    page.onshow({ persisted: true })
    expect(page.polls).toHaveLength(1)
    await page.polls[0].answer(200, { paid: true, preimage: 'pre' })
    expect(page.token).toContain('>bWFjYXJvb24=:pre<')
    page.onshow({ persisted: true })
    expect(page.polls).toHaveLength(1)
  })

  it.each([
    ['arrives', (post: any) => post.answer(200, tier('large'))],
    ['fails', (post: any) => post.fail()],
  ])('drops the chosen tier when the back button restores it, even if the reply then %s', async (_how, reply) => {
    const page = await openPage()
    page.chooseTier()
    page.onshow({ persisted: true })
    expect(page.blocked).toBe(false)
    await page.redeem()
    await reply(page.posts[0])
    expect(page.opened).toEqual([])
    expect(page.alerts).toEqual([])
    expect(page.lightningHidden).toBe(true)

    const again = await openPage()
    again.chooseTier()
    again.onshow({ persisted: true })
    again.chooseTier()
    await reply(again.posts[0])
    expect(again.blocked).toBe(true)
    expect(again.opened).toEqual([])
    await again.posts[1].answer(200, tier('small'))
    expect(again.opened).toEqual(['/invoice-status/small?token=small'])
  })

  it.each([
    ['a Cashu token is unconfirmed', (page: any) => page.redeem()],
    ['a wallet payment is open', (page: any) => page.payWebLN()],
    ['a wallet payment failed', async (page: any) => { page.sendPayment.mockRejectedValue(new Error('timed out')); await page.payWebLN() }],
    ['it is paid', async (page: any) => { await page.tick(1); await page.polls[0].answer(200, { paid: true }) }],
  ])('allows no other payment when the back button restores it while %s', async (_when, act) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const sendPayment = vi.fn(() => new Promise(() => {}))
    const page = Object.assign(await openPage({ webln: { enable: async () => {}, sendPayment } }), { sendPayment })
    await act(page)
    await vi.advanceTimersByTimeAsync(0)
    log.mockRestore()
    const sent = page.posts.length
    page.agree = false
    page.onshow({ persisted: true })
    page.chooseTier()
    if (!sent) await page.redeem()
    expect(page.posts).toHaveLength(sent)
    expect(page.reloads).toBe(0)
  })

  it('asks before another payment when the back button restores it after a payment on a newer page for the same invoice', async () => {
    const session = new Map<string, string>()
    const older = await openPage({ session })
    const newer = await openPage({ session, webln: { enable: async () => {}, sendPayment: async () => {} } })
    await newer.payWebLN()

    older.onshow({ persisted: true })
    older.agree = false
    await older.redeem()
    older.chooseTier()
    expect(older.posts).toHaveLength(0)
    expect(older.confirms).toHaveLength(2)

    // A payment that the older page remembers itself is not forgotten because the newer page asked
    session.clear()
    older.onshow({ persisted: true })
    await older.redeem()
    expect(older.posts).toHaveLength(0)
    expect(older.confirms).toHaveLength(3)
  })

  it('says that the wallet paid, and allows nothing else until the service confirms it', async () => {
    const sendPayment = vi.fn(async () => {})
    const page = await openPage({ webln: { enable: async () => {}, sendPayment } })
    await page.payWebLN()
    expect(page.shows('wallet-notice')).toBe(true)
    expect(page.lightningHidden).toBe(true)
    expect(page.paid).toBe(false)
    await page.payWebLN()
    page.window.copyInvoice()
    await page.redeem()
    page.chooseTier()
    expect(sendPayment).toHaveBeenCalledTimes(1)
    expect(page.copied).toBe('')
    expect(page.posts).toHaveLength(0)
    expect(page.alerts).toHaveLength(2)

    await page.tick(2)
    await page.polls[0].answer(200, { paid: false })
    expect(page.shows('wallet-notice')).toBe(true)
    await page.polls[1].answer(200, { paid: true, preimage: 'pre' })
    expect(page.shows('wallet-notice')).toBe(false)
    expect(page.token).toContain('>bWFjYXJvb24=:pre<')
  })

  it.each([
    ['is still open', () => new Promise(() => {})],
    ['failed', async () => { throw new Error('timed out') }],
    ['was reported as paid', async () => {}],
  ])('remembers across a reload that a wallet payment %s', async (_how, sendPayment) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const session = new Map<string, string>()
    const before = await openPage({ session, webln: { enable: async () => {}, sendPayment } })
    await before.payWebLN()
    log.mockRestore()

    const page = await openPage({ session })
    page.agree = false
    await page.redeem()
    page.chooseTier()
    expect(page.posts).toHaveLength(0)
    expect(page.confirms).toHaveLength(2)
    page.agree = true
    await page.redeem()
    expect(page.posts).toHaveLength(1)
    expect(session.size).toBe(0)
  })

  it.each([
    ['a payment confirmed on the page', {}, { paid: true, preimage: 'pre' }],
    ['a payment confirmed before the page was opened', { paid: true, preimage: '' }, undefined],
  ])('asks before another payment when a reload during an outage forgets %s', async (_which, options, answer) => {
    const session = new Map<string, string>([['toll-booth-paid-another-invoice', '1']])
    const before = await openPage({ ...options, session })
    if (answer) {
      await before.tick()
      await before.polls[0].answer(200, answer)
      expect(before.token).toContain('>bWFjYXJvb24=:pre<')
    }
    expect([...session.keys()]).toContain('toll-booth-paid-' + mockInvoice.paymentHash)

    // The backend is down, so the service can only render the invoice as unpaid
    const page = await openPage({ session })
    page.agree = false
    await page.redeem()
    page.chooseTier()
    expect(page.posts).toHaveLength(0)
    expect(page.confirms).toHaveLength(2)
  })

  it('asks nothing because of a payment for another invoice', async () => {
    const page = await openPage({ session: new Map([['toll-booth-paid-another-invoice', '1']]) })
    page.agree = false
    await page.redeem()
    expect(page.confirms).toEqual([])
    expect(page.posts).toHaveLength(1)
  })

  it('works when the browser blocks session storage', async () => {
    const page = await openPage({ session: { get() { throw new Error('blocked') }, set() { throw new Error('blocked') }, delete() { throw new Error('blocked') } } as any,
      webln: { enable: async () => {}, sendPayment: async () => {} } })
    await page.payWebLN()
    expect(page.shows('wallet-notice')).toBe(true)
    await page.tick()
    await page.polls[0].answer(200, { paid: true, preimage: 'pre' })
    expect(page.token).toContain('>bWFjYXJvb24=:pre<')
  })

  it('offers no Lightning while the service holds a Cashu token sent from another page', async () => {
    const page = await openPage({ cashuPending: true, webln: {} })
    expect(page.lightningHidden).toBe(true)
    expect(page.shows('cashu-notice')).toBe(true)
    page.window.copyInvoice()
    page.chooseTier()
    expect(page.copied).toBe('')
    expect(page.posts).toHaveLength(0)

    await page.tick(4)
    await page.polls[0].fail()
    await page.polls[1].answer(200, {})
    // The service may have read this answer before the token was sent
    await page.polls[3].answer(200, { paid: false })
    expect(page.lightningHidden).toBe(true)
    expect(page.shows('cashu-notice')).toBe(true)
  })

  it('locks Lightning even if the answer that reports a Cashu token is overtaken by a later one', async () => {
    const page = await openPage()
    await page.tick(2)
    await page.polls[1].answer(200, { paid: false })
    await page.polls[0].answer(200, { paid: false, cashu_pending: true })
    expect(page.lightningHidden).toBe(true)
    expect(page.shows('cashu-notice')).toBe(true)
  })

  it('keeps its own unconfirmed Cashu token locked when the service holds none', async () => {
    const page = await openPage()
    await page.redeem()
    await page.posts[0].fail()
    await page.tick()
    await page.polls[0].answer(200, { paid: false })
    expect(page.lightningHidden).toBe(true)
    expect(page.shows('cashu-notice')).toBe(true)
  })

  it('stays on this invoice when another page sends a Cashu token before the chosen tier arrives', async () => {
    const page = await openPage()
    await page.tick()
    page.chooseTier()
    await page.polls[0].answer(200, { paid: false, cashu_pending: true })
    await page.posts[0].answer(200, tier('large'))
    expect(page.opened).toEqual([])
    expect(page.blocked).toBe(false)
    expect(page.lightningHidden).toBe(true)
  })

  it('lets the customer pay another way after a dead Cashu token, but only if they accept the risk', async () => {
    const page = await openPage({ cashuPending: true })
    page.agree = false
    page.window.payAnotherWay()
    expect(page.confirms.pop()).toContain('you could pay twice')
    expect(page.lightningHidden).toBe(true)
    page.agree = true
    page.window.payAnotherWay()
    expect(page.lightningHidden).toBe(false)
    expect(page.shows('cashu-notice')).toBe(false)
    await page.tick()
    await page.polls[0].answer(200, { paid: false, cashu_pending: true })
    page.window.copyInvoice()
    expect(page.copied).toBe(mockInvoice.bolt11)

    // Sending the token again brings the lock back
    await page.redeem()
    expect(page.lightningHidden).toBe(true)
    await page.posts[0].answer(202, { state: 'pending' })
    expect(page.shows('cashu-notice')).toBe(true)
  })

  it('locks Lightning again when the service first reports a Cashu token after the customer chose to pay another way', async () => {
    const sendPayment = vi.fn(async () => {})
    const page = await openPage({ webln: { enable: async () => {}, sendPayment } })
    await page.redeem()
    await page.posts[0].fail()
    page.window.payAnotherWay()
    expect(page.lightningHidden).toBe(false)

    // They accepted the risk of the token they sent from here, not of one sent from another page
    await page.payWebLN(200, { paid: false, cashu_pending: true })
    expect(sendPayment).not.toHaveBeenCalled()
    expect(page.lightningHidden).toBe(true)
    expect(page.shows('cashu-notice')).toBe(true)

    page.window.payAnotherWay()
    await page.payWebLN(200, { paid: false, cashu_pending: true })
    expect(sendPayment).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['only once when the service answers that it holds the Cashu token', { state: 'pending' }, false],
    ['again when the answer did not say that the service holds the Cashu token', {}, true],
  ])('asks to pay another way %s', async (_what, body, again) => {
    const page = await openPage()
    await page.redeem()
    await page.posts[0].answer(202, body)
    page.window.payAnotherWay()
    expect(page.lightningHidden).toBe(false)
    await page.tick()
    await page.polls[0].answer(200, { paid: false, cashu_pending: true })
    expect(page.lightningHidden).toBe(again)
  })

  it('withdraws an invoice the service has deleted, but still shows a payment', async () => {
    const page = await openPage({ webln: { enable: vi.fn(async () => {}) } })
    await page.tick(3)
    // This answer was on its way before the service deleted the invoice
    await page.polls[2].answer(200, { paid: false })
    await page.polls[0].answer(404, { error: 'Invoice not found' })
    expect(page.shows('gone-notice')).toBe(true)
    for (const id of ['qr-wrap', 'invoice-str', 'tiers', 'check-notice', 'cashu-form']) expect(page.shows(id)).toBe(false)
    page.window.copyInvoice()
    await page.payWebLN()
    await page.redeem()
    page.chooseTier()
    expect(page.copied).toBe('')
    expect(page.window.webln.enable).not.toHaveBeenCalled()
    expect(page.posts).toHaveLength(0)

    await page.polls[1].answer(200, { paid: false })
    expect(page.shows('gone-notice')).toBe(true)
    await page.tick(4)
    await page.polls[3].fail()
    expect(page.shows('gone-notice')).toBe(true)
    // Only a check that started later can show that the 404 was wrong
    await page.polls[4].answer(200, { paid: false })
    expect(page.shows('gone-notice')).toBe(false)
    expect(page.shows('qr-wrap')).toBe(true)
    await page.polls[6].answer(404)
    await page.polls[5].answer(200, { paid: true, preimage: 'pre' })
    expect(page.shows('gone-notice')).toBe(false)
    expect(page.token).toContain('>bWFjYXJvb24=:pre<')
  })

  it('allows another tier once the server refuses the Cashu token', async () => {
    const page = await openPage()
    await page.redeem()
    await page.posts[0].answer(400, { error: 'Invalid request' })
    expect(page.alerts).toEqual(['Invalid request'])
    expect(page.lightningHidden).toBe(false)
    expect(page.shows('cashu-notice')).toBe(false)
    page.chooseTier()
    await page.posts[1].answer(200, tier('large'))
    expect(page.opened).toEqual(['/invoice-status/large?token=large'])
  })

  it('still shows the token when a second Cashu attempt answers pending first', async () => {
    const page = await openPage()
    await page.redeem()
    await page.redeem()
    await page.posts[1].answer(202, { state: 'pending', retryAfterMs: 2000 })
    expect(page.shows('cashu-notice')).toBe(true)
    expect(page.element('h1').textContent).toBe('')
    await page.posts[0].answer(200, { credited: 5, token_suffix: 'secret' })
    expect(page.token).toContain('>bWFjYXJvb24=:secret<')
  })

  it('uses the macaroon that comes with a Cashu redemption', async () => {
    const page = await openPage()
    await page.redeem()
    await page.posts[0].answer(200, { credited: 5, token_suffix: 'secret', macaroon: 'other' })
    expect(page.token).toContain('>other:secret<')
  })

  it('puts the token of a redemption with its own macaroon above that of an earlier poll', async () => {
    const page = await openPage()
    await page.redeem()
    await page.tick()
    await page.polls[0].answer(200, { paid: true, token_suffix: 'secret' })
    expect(await page.copyToken()).toBe('bWFjYXJvb24=:secret')
    await page.posts[0].answer(200, { credited: 5, token_suffix: 'secret', macaroon: 'other' })
    expect(await page.copyToken()).toBe('other:secret')
    expect(page.token).toContain('>bWFjYXJvb24=:secret<')
    expect(page.token.match(/copyToken\(\)/g)).toHaveLength(1)
    expect(page.token.match(/5 sats credited/g)).toHaveLength(1)
  })

  it.each([
    [200, { credited: 5 }], [202, { state: 'pending', credited: 0 }], [202, { state: 'pending' }],
  ])('uses the macaroon of a redemption answered with %i %j for a later token when the page has none', async (status, answer) => {
    const page = await openPage({ html: await renderPaymentPage({ invoice: { ...mockInvoice, macaroon: '' }, paid: false, tiers: [], cashuEnabled: true }) })
    await page.redeem()
    await page.posts[0].answer(status, { ...answer, macaroon: 'other' })
    await page.tick()
    await page.polls[0].answer(200, { paid: true, token_suffix: 'secret' })
    expect(await page.copyToken()).toBe('other:secret')
  })

  it('uses the macaroon of a pending redemption when a retry brings the token without one', async () => {
    const page = await openPage({ html: await renderPaymentPage({ invoice: { ...mockInvoice, macaroon: '' }, paid: false, tiers: [], cashuEnabled: true }) })
    await page.redeem()
    await page.posts[0].answer(202, { state: 'pending', macaroon: 'other' })
    await page.redeem()
    await page.posts[1].answer(200, { credited: 5, token_suffix: 'secret' })
    expect(await page.copyToken()).toBe('other:secret')
  })

  it.each([
    [{ preimage: 'pre' }, 'bWFjYXJvb24=:pre'],
    [{ token_suffix: 'secret' }, 'bWFjYXJvb24=:secret'],
  ])('pairs %j from a poll answered after a redemption with the macaroon of the page', async (proof, token) => {
    const page = await openPage()
    await page.redeem()
    await page.tick()
    await page.posts[0].answer(200, { credited: 5, token_suffix: 'secret', macaroon: 'other' })
    await page.polls[0].answer(200, { paid: true, ...proof })
    expect(await page.copyToken()).toBe(token)
    expect(page.token).toContain('>other:secret<')
    expect(page.token).toContain('5 sats credited')
  })

  it.each([
    [200, { credited: 5, token_suffix: 'secret' }], [202, { state: 'pending' }],
  ])('shows the token when a redemption answered with %i %j brings the only macaroon after a poll', async (status, answer) => {
    const page = await openPage({ html: await renderPaymentPage({ invoice: { ...mockInvoice, macaroon: '' }, paid: false, tiers: [], cashuEnabled: true }) })
    await page.redeem()
    await page.tick()
    await page.polls[0].answer(200, { paid: true, token_suffix: 'secret' })
    expect(page.token).not.toContain('l402-token')
    await page.posts[0].answer(status, { ...answer, macaroon: 'issued' })
    expect(await page.copyToken()).toBe('issued:secret')
    expect(page.token.match(/issued:secret/g)).toHaveLength(1)
  })

  it.each(['poll older confirmed', 'poll confirmed older', 'older poll confirmed', 'older confirmed poll', 'confirmed poll older', 'confirmed older poll'].flatMap(order =>
    [{ credited: 5 }, { credited: 5, token_suffix: 'secret' }].flatMap(answer => [{ state: 'pending' }, {}].map(older => [order, answer, older] as const))))('copies the confirmed macaroon when the answers arrive as "%s" (%j, older %j)', async (order, answer, older) => {
    const page = await openPage({ html: await renderPaymentPage({ invoice: { ...mockInvoice, macaroon: '' }, paid: false, tiers: [], cashuEnabled: true }) })
    await page.redeem()
    await page.redeem()
    await page.tick()
    for (const next of order.split(' ')) {
      if (next === 'poll') await page.polls[0].answer(200, { paid: true, token_suffix: 'secret' })
      else if (next === 'older') await page.posts[0].answer(202, { ...older, macaroon: 'older' })
      else await page.posts[1].answer(200, { ...answer, macaroon: 'confirmed' })
    }
    expect(await page.copyToken()).toBe('confirmed:secret')
    expect(page.token.match(/confirmed:secret/g)).toHaveLength(1)
  })

  // A custom status endpoint may send the preimage without a token suffix
  it.each([{ credited: 5 }, { state: 'pending' }])('uses the preimage with the only macaroon, whichever comes first (%j)', async answer => {
    for (const order of [['poll', 'post'], ['post', 'poll']]) {
      const page = await openPage({ html: await renderPaymentPage({ invoice: { ...mockInvoice, macaroon: '' }, paid: false, tiers: [], cashuEnabled: true }) })
      await page.redeem()
      await page.tick()
      for (const next of order) {
        if (next === 'poll') await page.polls[0].answer(200, { paid: true, preimage: 'pre' })
        else await page.posts[0].answer(200, { ...answer, macaroon: 'issued' })
      }
      expect(await page.copyToken()).toBe('issued:pre')
      expect(page.token.match(/issued:pre/g)).toHaveLength(1)
      expect(page.token).toContain('>pre<')
    }
  })

  it('prefers the settlement secret to the preimage for a macaroon that arrives after both', async () => {
    for (const order of [[0, 1], [1, 0]]) {
      const page = await openPage({ html: await renderPaymentPage({ invoice: { ...mockInvoice, macaroon: '' }, paid: false, tiers: [], cashuEnabled: true }) })
      await page.redeem()
      await page.tick()
      await page.tick()
      for (const i of order) await page.polls[i].answer(200, { paid: true, ...[{ preimage: 'pre' }, { token_suffix: 'secret' }][i] })
      await page.posts[0].answer(200, { credited: 5, macaroon: 'issued' })
      expect(await page.copyToken()).toBe('issued:secret')
    }
  })

  it.each([['the same', { credited: 5, token_suffix: 'pre' }], ['no', { credited: 5 }]])('shows one token when a redemption confirms its macaroon after the poll, with %s secret', async (_name, answer) => {
    for (const macaroon of ['', mockInvoice.macaroon]) {
      const page = await openPage({ html: await renderPaymentPage({ invoice: { ...mockInvoice, macaroon }, paid: false, tiers: [], cashuEnabled: true }) })
      await page.redeem()
      await page.redeem()
      await page.tick()
      await page.posts[0].answer(202, { state: 'pending', macaroon: 'bWFjYXJvb24=' })
      await page.polls[0].answer(200, { paid: true, preimage: 'pre', token_suffix: 'pre' })
      await page.posts[1].answer(200, { ...answer, macaroon: 'bWFjYXJvb24=' })
      expect(await page.copyToken()).toBe('bWFjYXJvb24=:pre')
      expect(page.token.match(/bWFjYXJvb24=:pre/g)).toHaveLength(1)
      expect(page.token).toContain('>pre<')
      expect(page.token).toContain('5 sats credited')
    }
  })

  it('adds the preimage to a token already shown without it', async () => {
    const page = await openPage()
    await page.redeem()
    await page.tick()
    await page.posts[0].answer(200, { credited: 0, token_suffix: 'pre' })
    expect(page.token).not.toContain('>pre<')
    await page.polls[0].answer(200, { paid: true, preimage: 'pre', token_suffix: 'pre' })
    expect(page.token).toContain('>pre<')
    expect(page.token.match(/bWFjYXJvb24=:pre/g)).toHaveLength(1)
  })

  it('uses the macaroon of the latest pending redemption until one is confirmed', async () => {
    const page = await openPage({ html: await renderPaymentPage({ invoice: { ...mockInvoice, macaroon: '' }, paid: false, tiers: [], cashuEnabled: true }) })
    await page.redeem()
    await page.redeem()
    await page.tick()
    await page.posts[0].answer(202, { state: 'pending', macaroon: 'first' })
    await page.posts[1].answer(202, { state: 'pending', macaroon: 'second' })
    await page.polls[0].answer(200, { paid: true, token_suffix: 'secret' })
    expect(await page.copyToken()).toBe('second:secret')
  })

  it.each([{ credited: 5 }, { credited: 5, token_suffix: 'secret' }])('copies the latest token again when an answer repeats an earlier one (%j)', async answer => {
    const page = await openPage({ html: await renderPaymentPage({ invoice: { ...mockInvoice, macaroon: '' }, paid: false, tiers: [], cashuEnabled: true }) })
    await page.redeem()
    await page.redeem()
    await page.redeem()
    await page.tick()
    await page.posts[0].answer(202, { state: 'pending', macaroon: 'first' })
    await page.polls[0].answer(200, { paid: true, token_suffix: 'secret' })
    await page.posts[1].answer(202, { state: 'pending', macaroon: 'second' })
    expect(await page.copyToken()).toBe('second:secret')
    await page.posts[2].answer(200, { ...answer, macaroon: 'first' })
    expect(await page.copyToken()).toBe('first:secret')
    expect(page.token.match(/first:secret/g)).toHaveLength(1)
    expect(page.token).toContain('second:secret')
  })

  it('ignores the macaroon of a refused redemption', async () => {
    const page = await openPage({ html: await renderPaymentPage({ invoice: { ...mockInvoice, macaroon: '' }, paid: false, tiers: [], cashuEnabled: true }) })
    await page.redeem()
    await page.redeem()
    await page.tick()
    await page.posts[0].answer(202, { state: 'pending', macaroon: 'pending' })
    await page.posts[1].answer(400, { error: 'refused', macaroon: 'refused' })
    await page.polls[0].answer(200, { paid: true, token_suffix: 'secret' })
    expect(await page.copyToken()).toBe('pending:secret')
  })

  it('keeps the macaroon of the page when a redemption brings another one but no secret', async () => {
    const page = await openPage()
    await page.redeem()
    await page.tick()
    await page.polls[0].answer(200, { paid: true, token_suffix: 'secret' })
    await page.posts[0].answer(200, { credited: 5, macaroon: 'other' })
    expect(await page.copyToken()).toBe('bWFjYXJvb24=:secret')
    expect(page.token).not.toContain('other')
  })

  it.each([['other', 'other:secret'], [undefined, 'bWFjYXJvb24=:secret']])('keeps a Lightning token below that of a redemption with macaroon %s', async (macaroon, token) => {
    const page = await openPage()
    await page.redeem()
    await page.tick()
    await page.polls[0].answer(200, { paid: true, preimage: 'pre' })
    await page.posts[0].answer(200, { credited: 5, token_suffix: 'secret', macaroon })
    expect(await page.copyToken()).toBe(token)
    expect(page.token).toContain('>bWFjYXJvb24=:pre<')
  })

  it('takes a redemption that adds no credit as paid, because an earlier one may have settled', async () => {
    const page = await openPage()
    await page.redeem()
    await page.posts[0].answer(200, { credited: 0, token_suffix: '' })
    expect(page.element('h1').textContent).toBe('Payment Complete')
    expect(page.shows('token-notice')).toBe(true)
    await page.tick()
    await page.polls[0].answer(200, { paid: true, token_suffix: 'secret' })
    expect(page.token).toContain('>bWFjYXJvb24=:secret<')
    expect(page.shows('token-notice')).toBe(false)
  })

  it.each([200, 201, 299])('accepts a payment reported with status %i', async (status) => {
    const page = await openPage()
    await page.tick()
    await page.polls[0].answer(status, { paid: true, preimage: 'pre' })
    expect(page.token).toContain('>bWFjYXJvb24=:pre<')
  })

  it('reports a credited redemption at once and waits for its token', async () => {
    const page = await openPage()
    await page.redeem()
    await page.posts[0].answer(200, { credited: 5, macaroon: 'other' })
    expect(page.paid).toBe(true)
    expect(page.token).toContain('5 sats credited')
    expect(page.shows('token-notice')).toBe(true)
    await page.tick()
    await page.polls[0].answer(200, { paid: true, token_suffix: 'secret' })
    expect(await page.copyToken()).toBe('bWFjYXJvb24=:secret')
    expect(page.token).toContain('5 sats credited')
    expect(page.shows('token-notice')).toBe(false)
  })

  it.each([{ missing: 1000 }, { missing: [] }, { gone: true }, { status: 404 }, { error: 'not found' }])('still offers an unpaid invoice whose status also says %j', async extra => {
    const page = await openPage()
    await page.tick()
    await page.polls[0].answer(200, { paid: false, ...extra })
    expect(page.shows('gone-notice')).toBe(false)
    expect(page.warning).toBe(false)
    page.window.copyInvoice()
    expect(page.copied).toBe(mockInvoice.bolt11)
  })

  it('keeps polling after a pending Cashu redemption until it settles', async () => {
    const page = await openPage()
    await page.redeem()
    await page.posts[0].answer(202, { state: 'pending', retryAfterMs: 2000 })
    await page.tick(2)
    expect(page.polls).toHaveLength(2)
    await page.polls[1].answer(200, { paid: true, token_suffix: 'secret' })
    expect(page.token).toContain('>bWFjYXJvb24=:secret<')
  })

  const TOKEN = 'c0'.repeat(32)
  it.each([
    [`/invoice-status/large?token=${TOKEN}`, `/v1/pay/invoice-status/large?token=${TOKEN}`],
    // Rewritten by a proxy, so opened as they are
    ...[
      `/v1/pay/invoice-status/large?token=${TOKEN}`,
      `/pay/invoice-status/large?token=${TOKEN}`,
      `https://api.example.com/v1/pay/invoice-status/large?token=${TOKEN}`,
      `/invoice-status/tenant/large?token=${TOKEN}`,
      `/invoice-status/store-large?token=${TOKEN}`,
      `/invoice-status/large?token=shop.${TOKEN}`,
      `/invoice-status/large?token=${TOKEN}.shop`,
      `/invoice-status/large?token=${TOKEN}&tenant=a`,
      `/invoice-status/large?tenant=a&token=${TOKEN}`,
      '/invoice-status/large',
    ].map(url => [url, url]),
  ])('opens the right page when a tier answers with %s', async (payment_url, opened) => {
    const page = await openPage({ mount: '/v1/pay' })
    page.chooseTier()
    expect(page.posts[0].url).toBe('/v1/pay/create-invoice')
    await page.posts[0].answer(200, { ...tier('large'), payment_url })
    expect(page.opened).toEqual([opened])
  })

  it.each([
    ['the same tab', true, '/v1/pay'],
    ['another tab', false, '/pay'],
  ])('sends Cashu and tier requests to a path that works when a proxy serves the new page elsewhere in %s', async (_where, sameTab, base) => {
    const session = new Map<string, string>()
    const first = await openPage({ mount: '/v1/pay', session })
    first.chooseTier()
    await first.posts[0].answer(200, { ...tier('large'), payment_url: '/pay/invoice-status/large?token=large' })
    const html = await renderPaymentPage({ invoice: { ...mockInvoice, paymentHash: 'large' }, paid: false, tiers: [{ amountSats: 1, creditSats: 1, label: 'A' }], cashuEnabled: true })
    const second = await openPage({ mount: '/pay', html, session: sameTab ? session : new Map() })
    await second.redeem()
    await second.posts[0].answer(400, { error: 'refused' })
    second.chooseTier()
    expect(second.posts.map(post => post.url)).toEqual([base + '/cashu-redeem', base + '/create-invoice'])
  })

  it('stays on a payment that arrives before the chosen tier', async () => {
    const page = await openPage()
    await page.tick()
    page.chooseTier()
    await page.polls[0].answer(200, { paid: true, preimage: 'pre' })
    expect(page.token).toContain('>bWFjYXJvb24=:pre<')
    expect(page.blocked).toBe(false)
    await page.posts[0].answer(200, tier('large'))
    expect(page.opened).toEqual([])
    await page.tick(2)
    expect(page.polls).toHaveLength(1)
  })

  /**
   * Plays every short sequence of the events below against the real status and redeem
   * handlers. The customer never accepts a warning, except through "Pay another way" and
   * when Lightning payments cannot be checked, so the page alone must otherwise keep them
   * from paying one invoice with both Lightning and Cashu.
   * It cannot stop a payment made outside the page, or one started in another tab while
   * it waits for its last check, so neither is counted here.
   * Each sequence is played slowly, so that any answer kept waiting is too old to pay on, and
   * quickly, so that it is not. Only then may the page act on what it was told a moment ago.
   */
  describe('sequences of events', () => {
    const PREIMAGE = '11'.repeat(32)
    const HASH = createHash('sha256').update(Buffer.from(PREIMAGE, 'hex')).digest('hex')
    const STATUS_TOKEN = 'c'.repeat(64)
    const path = `/invoice-status/${HASH}?token=${STATUS_TOKEN}`
    const EVENTS = [
      'Cashu settles',
      'Cashu is unconfirmed',
      'Cashu stays in flight',
      'the Cashu token in flight settles',
      'Cashu settles but the reply is lost',
      'Cashu never reaches the service',
      'Cashu overpays',
      'Cashu is refused',
      'Cashu waits for a slow backend',
      'Cashu waits for a slow answer',
      'the wallet pays',
      'the wallet says it paid, but the payment is late',
      'the wallet gives an error, but pays',
      'the wallet gives an error',
      'the wallet stays open',
      'the wallet waits for a slow backend',
      'the wallet waits for a slow answer',
      'the Lightning payment lands',
      'a tier is chosen',
      'the tier arrives',
      'the tier fails',
      'the page polls',
      'a poll waits for a slow backend',
      'a poll is slow',
      'the slow poll arrives',
      'the backend goes down or recovers',
      'the backend loses or finds the preimage',
      'the hourly cleanup runs',
      'the page is reloaded',
      'the back button restores it',
      'the customer uses another tab',
      'the customer pays another way',
    ] as const
    type Event = typeof EVENTS[number]
    type Tab = {
      session: Map<string, string>
      page?: Awaited<ReturnType<typeof openPage>>
      /** Showing another invoice, with this page kept for the back button. */
      away: boolean
      walletAsked: boolean
      /** This page heard from the wallet that it paid. */
      walletPaid: boolean
      /**
       * This tab has shown the payment as confirmed. A page that opens with its token has no
       * script to remember that, so it does not count.
       */
      sawPaid: boolean
      /** What the wallet does with the payment this tab last asked for. */
      wallet: () => Promise<void>
      /** This tab sent a Cashu token, or the service told it of one. */
      knowsCashu: boolean
      /** The service told this page that it holds a Cashu token. */
      toldOfClaim: boolean
      /** The customer chose to pay another way, knowing what this page knew then. */
      overruled: boolean
      /** The customer just agreed to send a Cashu token although Lightning cannot be checked. */
      tookOutageRisk: boolean
      /** The service told this page that it no longer has the invoice. */
      toldGone: boolean
      /** The service told this page of an outage since the customer last sent a Cashu token. */
      toldOfOutage: boolean
    }

    async function play(steps: readonly Event[], quick = false) {
      const storage = memoryStorage()
      storage.storeInvoice(HASH, 'lnbc1invoice', 1000, 'mac', STATUS_TOKEN)
      let backendUp = true, hasPreimage = true, lightningPaid = false, cashuSent = false, changed = false
      /** A mint takes a token once, and gives the same answer whenever it is asked again. */
      let minted: number | undefined
      const heldMints: Array<() => void> = []
      const redeemed = async (mint: () => Promise<number>) => {
        cashuSent = true
        return minted ??= await mint()
      }
      /** What becomes of each attempt, which may be sent only after the customer has made another. */
      const attempts: Array<{ how: 'arrives' | 'is lost' | 'refuses' | 'never comes'; mint: () => Promise<number> }> = []
      const heldTiers: Array<(reply: object | undefined) => void> = []
      const heldPolls: Array<() => void> = []
      let holdPoll = false, holdLookup = false
      const problems: string[] = []
      const deps = {
        storage, cashuEnabled: true, tiers: [{ amountSats: 5000, creditSats: 5000, label: 'More' }],
        backend: {
          createInvoice: async () => { throw new Error('unused') },
          async checkInvoice() {
            if (holdLookup) await new Promise<void>(resolve => heldPolls.push(resolve))
            if (!backendUp) throw new Error('offline')
            return lightningPaid ? { paid: true, ...(hasPreimage && { preimage: PREIMAGE }) } : { paid: false }
          },
        },
      }
      const tabs: Tab[] = []
      let tab: Tab
      const reply = (status: number, body: object) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

      /** Whether this tab could know that money may already be on its way for this invoice. */
      const atRisk = (from: Tab) => from.walletAsked ? 'a wallet payment' : from.sawPaid ? 'a confirmed payment' : cashuSent && from.knowsCashu && !from.overruled ? 'a Cashu token' : ''
      const mustNot = (what: string, from: Tab) => { if (atRisk(from)) problems.push(`${what} after ${atRisk(from)}`) }

      async function load(target: Tab) {
        Object.assign(target, { page: undefined, away: false, walletPaid: false, overruled: false, knowsCashu: false, toldOfClaim: false, tookOutageRisk: false, toldGone: false, toldOfOutage: false })
        const { html, status } = await renderInvoiceStatusHtml(deps, HASH, STATUS_TOKEN)
        if (status !== 200) return
        const told = await handleInvoiceStatus(deps, HASH, STATUS_TOKEN)
        target.toldOfClaim = !!told.cashuPending
        target.knowsCashu = target.toldOfClaim || told.paid
        if (told.paid && !told.tokenSuffix) target.sawPaid = true
        const page = target.page = await openPage({
          html, statusToken: STATUS_TOKEN, session: target.session, manualPolls: true,
          webln: {
            enable: async () => {},
            async sendPayment(invoice: string) {
              if (invoice !== 'lnbc1invoice') problems.push('paid the wrong invoice')
              if (cashuSent && !target.overruled && (target.knowsCashu || !quick)) problems.push('paid by Lightning after a Cashu token')
              if (target.toldGone || (!storage.getInvoice(HASH) && !quick)) problems.push('paid a deleted invoice')
              target.walletAsked = changed = true
              try { await target.wallet() } catch (err) { if (target.page !== page) await new Promise(() => {}); throw err }
              if (target.page !== page) await new Promise(() => {})
              target.walletPaid = true
            },
          },
          // A real browser drops the replies to a page that has been reloaded
          async serve(url, init) {
            let answer
            try { answer = await respond(url, init) } catch (err) { if (target.page !== page) await new Promise(() => {}); throw err }
            return target.page === page ? answer : new Promise<never>(() => {})
          },
        })
        function tellOfClaim() {
          if (!target.toldOfClaim) target.overruled = false
          target.toldOfClaim = target.knowsCashu = true
        }
        async function respond(url: string, init: RequestInit): Promise<object> {
          if (url === '/create-invoice') {
            mustNot('asked for another invoice', target)
            if (JSON.parse(init.body as string).amountSats !== 5000) problems.push('asked for the wrong amount')
            changed = true
            return new Promise((resolve, reject) => heldTiers.push(body => body ? resolve(reply(200, body)) : reject(new Error('offline'))))
          }
          if (url === '/cashu-redeem') {
            if (target.walletAsked) problems.push('sent a Cashu token after a wallet payment')
            if (target.sawPaid) problems.push('sent a Cashu token after a confirmed payment')
            if (lightningPaid && !quick && !target.tookOutageRisk) problems.push('sent a Cashu token after a Lightning payment')
            if ((target.toldOfOutage || (!backendUp && !quick)) && !target.tookOutageRisk) problems.push('sent a Cashu token during an outage without asking')
            // The service refuses a token for an invoice it has deleted, so nothing is lost if the page could not know
            if (target.toldGone) problems.push('sent a Cashu token for a deleted invoice')
            changed = true
            target.overruled = false
            const body = JSON.parse(init.body as string)
            const [token, attempt] = body.token.split('#')
            const { how, mint } = attempts[attempt]
            if (how === 'refuses') return reply(413, { error: 'Too large' })
            target.knowsCashu = true
            if (how === 'never comes') throw new Error('offline')
            const invoiceKept = storage.getInvoice(HASH) !== undefined
            const result = await handleCashuRedeem({ storage, redeem: () => redeemed(mint) }, { ...body, token })
            if (invoiceKept && 'status' in result && result.status === 400) problems.push('sent a Cashu request the service cannot accept')
            if (how === 'is lost') throw new Error('offline')
            if ('state' in result && target.page === page) tellOfClaim()
            if (result.success && target.page === page) target.sawPaid = true
            if (result.success) return reply(200, { credited: result.credited, token_suffix: result.tokenSuffix })
            return 'state' in result ? reply(202, { state: 'pending' }) : reply(result.status, { error: result.error })
          }
          if (url !== path) problems.push('requested ' + url)
          const held = holdPoll
          const status = await handleInvoiceStatus(deps, HASH, STATUS_TOKEN)
          const answer = status.found
            ? reply(200, JSON.parse(JSON.stringify({ paid: status.paid, preimage: status.preimage, token_suffix: status.tokenSuffix, check_failed: status.checkFailed, cashu_pending: status.cashuPending })))
            : reply(404, { error: 'Invoice not found' })
          if (held) await new Promise<void>(resolve => heldPolls.push(resolve))
          if (target.page === page) {
            if (status.cashuPending) tellOfClaim()
            if (status.paid) target.knowsCashu = target.sawPaid = true
            if (status.checkFailed) target.toldOfOutage = true
            if (!status.found) target.toldGone = true
          }
          return answer
        }
        const open = page.window.location.assign
        page.window.location.assign = (url: string) => {
          // A reloaded page no longer hears its replies
          if (target.page !== page) return
          mustNot('opened another invoice', target)
          target.away = true
          open(url)
        }
      }
      async function openTab() {
        tab = { session: new Map(), away: false, walletAsked: false, walletPaid: false, sawPaid: false, wallet: async () => {}, knowsCashu: false, toldOfClaim: false, overruled: false, tookOutageRisk: false, toldGone: false, toldOfOutage: false }
        tabs.push(tab)
        await load(tab)
      }
      const poll = async () => { tab.page?.poll(); await settle() }

      /** Each returns false if it could not happen or changed nothing, which ends the sequence. */
      const redeem = (how: typeof attempts[number]['how'], mint: () => Promise<number>) => async () => {
        if (!tab.page || tab.away) return false
        changed = tab.toldOfOutage = false
        // A page opened after payment has no Cashu form
        if (!tab.page.markup().includes('id="cashu-token"')) return false
        tab.page.element('cashu-token').value = `cashuA#${attempts.push({ how, mint }) - 1}`
        tab.page.window.redeemCashu()
        await settle()
        return changed
      }
      const pay = (payment: Tab['wallet']) => async () => {
        if (!tab.page || tab.away) return false
        changed = false
        tab.wallet = payment
        void tab.page.window.payWebLN?.()
        await settle()
        return changed
      }
      /** The payment waits for its last check, which the backend answers when the slow poll arrives. */
      const slowly = (act: () => Promise<boolean>) => async () => {
        const waiting = heldPolls.length
        holdLookup = true
        await act()
        holdLookup = false
        return heldPolls.length > waiting
      }
      /** The backend answers that check at once, but the answer reaches the page when the slow poll arrives. */
      const answeredSlowly = (act: () => Promise<boolean>) => async () => {
        const waiting = heldPolls.length
        holdPoll = true
        await act()
        holdPoll = false
        return heldPolls.length > waiting
      }
      const answerTier = (body: object | undefined) => async () => {
        const answer = heldTiers.shift()
        answer?.(body)
        await settle()
        return !!answer
      }
      const events: Record<Event, () => Promise<boolean>> = {
        'Cashu settles': redeem('arrives', async () => 1000),
        'Cashu is unconfirmed': redeem('arrives', async () => { throw new Error('mint timed out') }),
        'Cashu stays in flight': redeem('arrives', () => new Promise(resolve => heldMints.push(() => resolve(1000)))),
        async 'the Cashu token in flight settles'() {
          const answer = heldMints.shift()
          answer?.()
          await settle()
          return !!answer
        },
        'Cashu settles but the reply is lost': redeem('is lost', async () => 1000),
        'Cashu never reaches the service': redeem('never comes', async () => 1000),
        'Cashu overpays': redeem('arrives', async () => 1001),
        'Cashu is refused': redeem('refuses', async () => 1000),
        'Cashu waits for a slow backend': slowly(redeem('arrives', async () => 1000)),
        'Cashu waits for a slow answer': answeredSlowly(redeem('arrives', async () => 1000)),
        'the wallet pays': pay(async () => { lightningPaid = true }),
        'the wallet says it paid, but the payment is late': pay(async () => {}),
        'the wallet gives an error, but pays': pay(async () => { lightningPaid = true; throw new Error('timed out') }),
        'the wallet gives an error': pay(async () => { throw new Error('cancelled') }),
        'the wallet stays open': pay(() => new Promise(() => {})),
        'the wallet waits for a slow backend': slowly(pay(async () => { lightningPaid = true })),
        'the wallet waits for a slow answer': answeredSlowly(pay(async () => { lightningPaid = true })),
        // From the wallet, or from a phone that scanned the QR code
        'the Lightning payment lands': async () => {
          return !lightningPaid && (lightningPaid = true)
        },
        async 'a tier is chosen'() {
          if (!tab.page || tab.away) return false
          changed = false
          if (tab.page.window.selectTier) tab.page.chooseTier()
          await settle()
          return changed
        },
        'the tier arrives': answerTier({ payment_url: '/invoice-status/other?token=other' }),
        'the tier fails': answerTier(undefined),
        async 'the page polls'() {
          if (!tab.page || tab.away) return false
          await poll()
          return true
        },
        'a poll waits for a slow backend': slowly(async () => {
          if (tab.page && !tab.away) await poll()
          return true
        }),
        async 'a poll is slow'() {
          if (!tab.page || tab.away) return false
          holdPoll = true
          await poll()
          holdPoll = false
          return heldPolls.length > 0
        },
        async 'the slow poll arrives'() {
          const answer = heldPolls.shift()
          answer?.()
          await settle()
          return !!answer
        },
        async 'the backend goes down or recovers'() { backendUp = !backendUp; return true },
        async 'the backend loses or finds the preimage'() { hasPreimage = !hasPreimage; return true },
        async 'the hourly cleanup runs'() {
          storage.pruneStaleRecords(0)
          return storage.pruneExpiredInvoices(0) > 0
        },
        async 'the page is reloaded'() {
          if (tab.away) return false
          await load(tab)
          return true
        },
        async 'the back button restores it'() {
          if (!tab.page) return false
          tab.away = false
          tab.page.onshow({ persisted: true })
          await settle()
          return true
        },
        // The page left open checks when the customer returns, but they may not wait for the answer
        async 'the customer uses another tab'() {
          tab.page?.turn('hidden')
          if (tabs.length === 1) await openTab()
          else {
            tab = tabs[1 - tabs.indexOf(tab)]
            holdPoll = true
            if (!tab.away) tab.page?.turn('visible')
            await settle()
            holdPoll = false
          }
          return true
        },
        async 'the customer pays another way'() {
          if (!tab.page?.shows('cashu-notice') || tab.away || tab.overruled) return false
          tab.page.agree = tab.overruled = true
          tab.page.window.payAnotherWay()
          return true
        },
      }

      await openTab()
      let happened = true
      for (const step of steps) {
        // Long enough for an unconfirmed redemption to be tried again
        vi.advanceTimersByTime(quick ? 1 : REDEEM_LEASE_MS + 1)
        for (const tab of tabs) {
          tab.tookOutageRisk = false
          if (tab.page) tab.page.agree = message => tab.tookOutageRisk = message.includes('cannot check for a Lightning payment')
        }
        happened = await events[step]() && happened
      }

      if (storage.isSettled(HASH) && storage.balance(HASH) !== 1000) problems.push('settled without the right credit')
      for (const tab of tabs) {
        const page = tab.page
        if (!page || tab.away || problems.length) continue
        const waiting = page.blocked
        backendUp = hasPreimage = true
        page.poll()
        await settle()
        const invoiceKept = storage.getInvoiceForStatus(HASH, STATUS_TOKEN) !== undefined
        if (invoiceKept && (lightningPaid || storage.isSettled(HASH))) {
          const shown = page.markup().match(/id="l402-token">([^<]*)</)?.[1]
          const proofs = [lightningPaid && PREIMAGE, storage.getSettlementSecret(HASH)]
          if (!proofs.some(proof => proof && shown === `mac:${proof}`)) problems.push('paid without showing a token that works')
        } else if (!page.paid && invoiceKept) {
          if (page.lightningHidden && !page.shows('cashu-notice') && !page.shows('wallet-notice')) problems.push('hid Lightning without saying why')
          if (!cashuSent && !tab!.knowsCashu && !tab!.walletPaid && !waiting && !page.shows('qr-wrap')) problems.push('offers no way to pay')
          if (cashuSent && !tab!.overruled && page.shows('qr-wrap')) problems.push('offers Lightning after a Cashu token')
        }
      }
      vi.clearAllTimers()
      return { happened, problems }
    }

    it('does not take a choice to pay another way for a Cashu token that another tab sent later', async () => {
      const { problems } = await play([
        'Cashu never reaches the service', 'the customer pays another way',
        'the customer uses another tab', 'Cashu is unconfirmed',
        'the customer uses another tab', 'the wallet pays',
      ])
      expect(problems).toEqual([])
    })

    it('pays nothing for a deleted invoice when an older answer arrives after the news', async () => {
      for (const payment of ['the wallet waits for a slow answer', 'Cashu waits for a slow answer'] as const) {
        for (const quick of [false, true]) {
          const { happened, problems } = await play([
            'a poll waits for a slow backend', payment, 'the hourly cleanup runs',
            'the slow poll arrives', 'the slow poll arrives',
          ], quick)
          expect({ happened, problems }).toEqual({ happened: true, problems: [] })
        }
      }
    })

    it('asks before it sends a Cashu token when an older answer arrives after news of an outage', async () => {
      for (const news of [
        ['Cashu waits for a slow answer', 'the backend goes down or recovers', 'the page polls'],
        ['a poll waits for a slow backend', 'Cashu waits for a slow answer', 'the backend goes down or recovers', 'the slow poll arrives'],
      ] as const) {
        for (const quick of [false, true]) {
          const { happened, problems } = await play([...news, 'the slow poll arrives'], quick)
          expect({ happened, problems }).toEqual({ happened: true, problems: [] })
        }
      }
    })

    /** Set SEQUENCE_DEPTH for longer sequences. Each step more takes about 20 times as long. */
    const depth = Number(process.env.SEQUENCE_DEPTH ?? 3)

    it.each(EVENTS)('starts no second payment for an invoice, starting when %s', async (first) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const failures: string[] = []
      async function explore(steps: Event[], quick: boolean) {
        const { happened, problems } = await play(steps, quick)
        if (problems.length) failures.push(`${quick ? 'quickly' : 'slowly'}, ${steps.join(', then ')}: ${problems.join('; ')}`)
        else if (happened && steps.length < depth) for (const event of EVENTS) await explore([...steps, event], quick)
      }
      await explore([first], false)
      await explore([first], true)
      log.mockRestore()
      warn.mockRestore()
      expect(failures).toEqual([])
    }, depth > 3 ? 3_600_000 : 30_000)
  })
})

describe('renderErrorPage', () => {
  it('renders error message with payment hash', () => {
    const html = renderErrorPage({
      paymentHash: 'abc123',
      message: 'This invoice was not found or has expired.',
    })

    expect(html).toContain('Invoice Not Found')
    expect(html).toContain('This invoice was not found or has expired.')
    expect(html).toContain('abc123')
  })

  it('escapes HTML in error messages', () => {
    const html = renderErrorPage({
      paymentHash: '<script>x</script>',
      message: '<img onerror=alert(1)>',
    })

    expect(html).not.toContain('<script>x</script>')
    expect(html).not.toContain('<img onerror=alert(1)>')
  })
})
