/* A114: Riki Pay — a card transfer that confirms itself — on the ORDER PAGE.
 *
 * Riki Pay recognises a transfer by its exact amount inside a time limit.
 * So for the orders it is offered to, the order page shows Riki Pay's card,
 * that amount and a clock instead of the plain card; finds out by itself
 * when the money arrives; and falls back to the plain card the moment Riki
 * Pay has nothing to show.
 *
 * NOTHING HERE TALKS TO RIKI PAY. This check starts its own stand-in on
 * :9433, which is where the dev server points RIKIPAY_API_URL, and plays
 * Riki Pay's part itself: it answers the server's requests and sends the
 * signed callbacks. The stand-in was written from the same description the
 * integration was — so this proves the page and the server agree with that
 * description, and cannot prove the description is how the real service
 * behaves. Only a test shop can.
 *
 * The dev server offers Riki Pay to exactly one phone number
 * (RIKIPAY_TEST_PHONES), which is the one this check orders with. Every
 * other check orders with a different number and keeps the plain card —
 * `paycard` passing alongside this is the proof that the trial gate holds.
 *
 * Three parts:
 *
 *   1. one real order, walked through an outage, a request, a time-out, a
 *      second request and the money arriving — on a phone, because that is
 *      where people pay;
 *   2. the page alone, given answers a real order cannot be made to give
 *      quickly or at all (a clock at zero, no time limit, a refusal, an
 *      answer arriving late), in all five languages at two phone widths;
 *   3. what the operator sees.
 *
 * It does not care whether the server confirms orders at checkout (the live
 * pilot) or waits for the money: it reads which, and expects the right
 * thing for each.
 *
 * The customer status address allows twenty requests a minute and the page
 * itself uses all of them, so this check never calls it: it reads the
 * page's own polls, and asks the operator's side for the rest.
 *
 *   node checks/rikipay.js
 */
const { chromium } = require('playwright');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { watchPage } = require('./_watch');

const BASE = 'http://127.0.0.1:8000';
const SHOTS = path.join(__dirname, '..', 'shots');
const TOKEN = 'dev-admin';
// What backend/scripts/devserver.py sets. A key that opens nothing.
const PORT = 9433;
const SHOP = 7;
const KEY = 'dev-rikipay-key';
const PHONE = '+998 93 555 01 77';
const PHONE_SIZE = { width: 390, height: 844 };
const SMALL_PHONE = { width: 320, height: 640 };
const PHOTOS = Array.from({ length: 32 }, (_, i) =>
  path.join(__dirname, '..', 'fixtures', `photo${String(i % 16).padStart(2, '0')}.jpg`));
const LANGS = ['en', 'ru', 'uz', 'uz-cyrl', 'kaa'];

let failed = 0;
function check(what, ok, detail) {
  console.log(`   ${ok ? 'ok  ' : 'FAIL'}  ${what}${detail ? `  ${detail}` : ''}`);
  if (!ok) failed++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- the stand-in ---------- */

function standIn() {
  const state = {
    created: [], cancelled: [],
    // Never the same payment number twice, across runs too — as a real
    // service's are. The dev server keeps its database between runs, and it
    // refuses a number it has already seen for another order (rightly: this
    // check found that out by starting from the same number every time).
    nextId: Math.floor(Date.now() / 1000),
    bump: 1,            // soʼm added, as Riki Pay does to tell payments apart
    expiresIn: 900,
    delayMs: 0,
    cardAsObject: false,
    badCredentials: 0,
    pageVisits: [],     // who opened the stand-in's own page, and from where
  };
  const server = http.createServer((req, res) => {
    // Its own page for a payment, as the real service has at
    // /pay/{payment_id}. A page, not an API call: no shop key comes with it.
    const pageOf = req.method === 'GET' && /^\/pay\/(\d+)$/.exec(req.url);
    if (pageOf) {
      state.pageVisits.push({ id: Number(pageOf[1]),
                              referer: req.headers.referer });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><title>stand-in</title>'
        + `<h1>STAND-IN RIKI PAY PAGE</h1><p id="payment">${pageOf[1]}</p>`);
    }
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (e) { /* not JSON */ }
      const send = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (body.shop_id !== SHOP || body.shop_key !== KEY) {
        state.badCredentials += 1;
        return send(401, { detail: 'unknown shop' });
      }
      if (req.method === 'POST' && req.url === '/payment/create') {
        if (state.delayMs) await sleep(state.delayMs);
        state.nextId += 1;
        const id = state.nextId;
        const amount = body.amount + state.bump;
        state.created.push({ id, amount, requested: body.amount,
                             order_id: body.order_id,
                             return_url: body.return_url });
        // Both shapes the answer might have, across the run: the note says
        // only that there is a `card`.
        const card = state.cardAsObject
          ? { number: '9860 0101 0202 0303', holder: 'STAND IN SHOP' }
          : '9860 0101 0202 0303';
        return send(200, { payment_id: id, amount, card,
                           expires_in: state.expiresIn,
                           pay_url: `http://127.0.0.1:${PORT}/pay/${id}` });
      }
      if (req.method === 'POST' && req.url === '/payment/cancel') {
        state.cancelled.push(String(body.payment_id));
        return send(200, { ok: true });
      }
      return send(404, { detail: 'Not Found' });
    });
  });
  return {
    state,
    start: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(PORT, '127.0.0.1', resolve);
    }),
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}

/* A callback as the integration note describes it, signed as it says:
   HMAC-SHA256 over shop_id:payment_id:order_id:amount:status, in hex. */
async function callback(payment, status, sign) {
  const body = {
    shop_id: SHOP, payment_id: payment.id, order_id: payment.order_id,
    amount: payment.amount, requested_amount: payment.requested, status,
    reason: status === 'cancel' ? 'expired' : null,
    paid_at: new Date().toISOString(),
  };
  body.sign = sign || crypto.createHmac('sha256', KEY)
    .update(`${SHOP}:${payment.id}:${payment.order_id}:${payment.amount}:${status}`)
    .digest('hex');
  const resp = await fetch(`${BASE}/api/v1/payments/rikipay/webhook`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: resp.status, body: await resp.json().catch(() => null) };
}

/* ---------- the operator's side, for what is true on the server ---------- */

async function adminGet(pathname) {
  const r = await fetch(`${BASE}/api/v1/admin/${pathname}`,
    { headers: { 'X-Admin-Token': TOKEN } });
  if (!r.ok) throw new Error(`admin ${pathname}: HTTP ${r.status}`);
  return r.json();
}
const adminOrder = (ref) => adminGet(`orders/${ref}`);
const rikiTrouble = async () => (await adminGet('attention')).items
  .filter((i) => i.kind === 'payments');

/* ---------- the page ---------- */

async function placeOrder(page) {
  await page.goto(`${BASE}/editor/`);
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${BASE}/editor/`);
  await page.click('.btype[data-btype="memory"]');
  await page.waitForFunction(
    () => document.querySelector('[data-tier-pages]').textContent,
    undefined, { timeout: 30000 });
  await page.click('.tier[data-tier="16"]');
  await page.waitForSelector('#screen-editor.active, #design-step:not(.hidden)');
  if (await page.isVisible('#design-step')) await page.click('#design-skip');
  await page.waitForSelector('#screen-editor.active');
  await page.setInputFiles('#file-input', PHOTOS);
  await page.waitForFunction(
    () => document.getElementById('tray-count').textContent.startsWith('32 '),
    undefined, { timeout: 180000 });
  await page.click('#btn-autofill');
  await page.waitForFunction(
    () => document.getElementById('save-state').classList.contains('saved'),
    undefined, { timeout: 60000 });
  await page.click('#btn-preview');
  await page.waitForSelector('#screen-preview.active', { timeout: 30000 });
  await page.waitForFunction(
    () => document.querySelectorAll('#pv-grid figure').length > 0,
    undefined, { timeout: 240000 });
  await page.check('#pv-confirm');
  await page.waitForSelector('#pv-checkout:not([disabled])', { timeout: 30000 });
  await page.click('#pv-checkout');
  await page.waitForSelector('#screen-checkout.active', { timeout: 30000 });
  await page.fill('[name=name]', 'Riki Pay Probe');
  await page.fill('[name=phone]', PHONE);
  await page.fill('[name=address]', 'Tashkent, probe 114');
  const checkout = page.waitForResponse(
    (r) => r.url().includes('/checkout') && r.request().method() === 'POST',
    { timeout: 30000 });
  await page.click('#co-form button[type=submit]');
  const co = await checkout;
  if (!co.ok()) {
    const body = await co.json().catch(() => ({}));
    throw new Error(`checkout refused: HTTP ${co.status()} `
      + `${JSON.stringify(body.error || body)}`);
  }
  await page.waitForSelector('#screen-order.active', { timeout: 60000 });
  return co.json();
}

/* Every answer the page gets to "give me the payment details", as it
   arrives. Counted on the page's side, so a request the page never made
   cannot be mistaken for one it did. */
function watchAsks(page) {
  const asks = [];
  page.on('response', async (r) => {
    if (r.request().method() !== 'POST') return;
    if (!/\/api\/v1\/orders\/[^/]+\/pay$/.test(new URL(r.url()).pathname)) return;
    const entry = { status: r.status(), body: null };
    asks.push(entry);
    entry.body = await r.json().catch(() => null);
  });
  return asks;
}

/* The next of the page's OWN status polls that satisfies `want`. */
async function pageStatus(page, ref, want = () => true, timeout = 30000) {
  const resp = await page.waitForResponse(async (r) => {
    if (r.request().method() !== 'GET' || r.status() !== 200) return false;
    if (new URL(r.url()).pathname !== `/api/v1/orders/${ref}`) return false;
    try { return !!want(await r.json()); } catch (e) { return false; }
  }, { timeout });
  return resp.json();
}

const shown = (page, id) => page.evaluate((i) => {
  const el = document.getElementById(i);
  if (!el || el.classList.contains('hidden')) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}, id);

const text = (page, id) => page.$eval(`#${id}`,
  (el) => el.textContent.replace(/\s+/g, ' ').trim());

const waitShown = (page, id, timeout = 20000) => page.waitForFunction((i) => {
  const el = document.getElementById(i);
  return !!el && !el.classList.contains('hidden')
    && el.getBoundingClientRect().height > 0;
}, id, { timeout });

const waitHidden = (page, id, timeout = 20000) => page.waitForFunction((i) => {
  const el = document.getElementById(i);
  return !el || el.classList.contains('hidden')
    || el.getBoundingClientRect().height === 0;
}, id, { timeout });

const seconds = (clock) => {
  const m = clock.match(/(\d+):(\d\d)(?::(\d\d))?/);
  if (!m) return -1;
  return m[3] !== undefined ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2];
};

/* Does what is on the order screen fit a phone? Nothing wider than the
   screen, every button a thumb can press, no key printed instead of its
   text, no text spilling out of its own box, the card number whole and on
   one line. */
const fit = (page, ids) => page.evaluate((blockIds) => {
  const vw = window.innerWidth;
  const out = { vw, page: document.documentElement.scrollWidth, wide: [],
                small: [], raw: [], empty: [], cut: [], broken: [] };
  for (const id of blockIds) {
    const block = document.getElementById(id);
    const all = [block, ...block.querySelectorAll('*')];
    for (const el of all) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const name = el.id || `${el.tagName.toLowerCase()}.${el.className}`;
      if (r.right > vw + 0.5 || r.left < -0.5) {
        out.wide.push(`${name}: ${Math.round(r.left)}–${Math.round(r.right)}`);
      }
      if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0
          && getComputedStyle(el).display !== 'inline') {
        out.cut.push(`${name}: ${el.scrollWidth} in ${el.clientWidth}`);
      }
      // A card number on two lines is read as two numbers.
      if (el.classList.contains('bank-number')) {
        const size = parseFloat(getComputedStyle(el).fontSize);
        const range = document.createRange();
        range.selectNodeContents(el);
        const ink = range.getBoundingClientRect();
        const card = el.closest('.bank-card').getBoundingClientRect();
        if (r.height > size * 1.7) out.broken.push(`${name}: on ${Math.round(r.height / size)} lines`);
        if (ink.right > card.right - 8) {
          out.broken.push(`${name}: runs to ${Math.round(ink.right)}, the card ends at ${Math.round(card.right)}`);
        }
        if (size < 13) out.broken.push(`${name}: ${size}px is too small to read`);
      }
      const pressed = el.tagName === 'BUTTON'
        || (el.tagName === 'A' && el.classList.contains('btn'));
      if (pressed && (r.height < 40 || r.width < 44)) {
        out.small.push(`${name}: ${Math.round(r.width)}x${Math.round(r.height)}`);
      }
      const own = [...el.childNodes].filter((n) => n.nodeType === 3)
        .map((n) => n.textContent.trim()).join('');
      if (/^(pay|order|receipt)\.[a-zA-Z]+$/.test(own)) out.raw.push(own);
      if (el.hasAttribute('data-i18n') && !el.textContent.trim()) {
        out.empty.push(el.getAttribute('data-i18n'));
      }
    }
  }
  return out;
}, ids);

const fits = (f) => f.page <= f.vw && !f.wide.length && !f.small.length
  && !f.raw.length && !f.empty.length && !f.cut.length && !f.broken.length;
const fitDetail = (f) => (fits(f) ? '' : JSON.stringify(f));

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });

  // Is the server one that offers Riki Pay at all? A made-up callback is
  // refused for its signature (403) when it is, and as an unknown provider
  // (404) when it is not.
  const probe = await fetch(`${BASE}/api/v1/payments/rikipay/webhook`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ shop_id: SHOP, payment_id: 1, order_id: 'UB-NONE2',
                           amount: 1, status: 'paid', sign: 'x' }),
  });
  if (probe.status !== 403) {
    throw new Error('the dev server has no Riki Pay stand-in configured '
      + `(the callback address answered ${probe.status}, expected 403). `
      + 'Start it with scripts/devserver.py and no RIKIPAY_* overrides.');
  }

  const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
  const errors = [];

  /* ================= 1. one real order ================= */

  // The book is made on a laptop-sized screen — building it is not what
  // this check is about — and paid for on a phone.
  const desk = await browser.newContext({ viewport: { width: 1280, height: 950 } });
  const deskPage = await desk.newPage();
  watchPage(deskPage, errors);
  const deskAsks = watchAsks(deskPage);

  console.log('RIKI PAY IS DOWN: THE CUSTOMER GETS THE PLAIN CARD');
  // Nothing is listening on :9433 yet. That is the outage.
  const placed = await placeOrder(deskPage);
  const ref = placed.human_ref;
  const price = placed.amount_minor;
  for (let i = 0; i < 100 && !(deskAsks[0] && deskAsks[0].body); i++) await sleep(200);
  const outage = deskAsks[0] || {};
  check('the page asked for the payment details by itself, once',
    deskAsks.length === 1, `${deskAsks.length} asks`);
  check('and was told Riki Pay is unavailable',
    outage.status === 200 && !!outage.body && !!outage.body.pay_auto
      && outage.body.pay_auto.state === 'unavailable',
    JSON.stringify(outage));
  const atStart = await adminOrder(ref);
  const trustFirst = atStart.status !== 'pending_payment';
  console.log(`   order ${ref}, ${price / 100} soʼm, `
    + `${trustFirst ? 'confirmed at checkout (trust-first)' : 'waiting for the money'}`);
  check('the operator\'s side shows one request, failed',
    !!atStart.transfer && atStart.transfer.offered === true
      && atStart.transfer.attempts.length === 1
      && atStart.transfer.attempts[0].status === 'failed',
    JSON.stringify(atStart.transfer));
  check('and the attention panel says Riki Pay is not answering',
    (await rikiTrouble()).length === 1);
  await waitHidden(deskPage, 'or-payauto');
  check('the Riki Pay block is not shown', !await shown(deskPage, 'or-payauto'));
  const manualConfigured = await shown(deskPage, 'or-paycard');
  if (manualConfigured) {
    check('the plain card is shown instead, as before', true,
      await text(deskPage, 'pay-number'));
  } else {
    console.log('   (no PAY_CARD_NUMBER on this server: there is no plain card to show)');
  }
  check('the receipt box is still there', await shown(deskPage, 'or-receipt'));

  // Riki Pay comes back while the customer is still looking at the plain
  // card. The server is willing to ask again a few seconds after a failure
  // (two minutes in production) — and the page must NOT: one card swapped
  // for another under somebody copying its digits is how a transfer goes to
  // the wrong place.
  const riki = standIn();
  await riki.start();
  await pageStatus(deskPage, ref, (b) => b.pay_auto && b.pay_auto.state === 'none');
  await pageStatus(deskPage, ref);
  await sleep(600);
  check('Riki Pay coming back does not change the card on screen',
    deskAsks.length === 1 && riki.state.created.length === 0
      && !await shown(deskPage, 'or-payauto')
      && (!manualConfigured || await shown(deskPage, 'or-paycard')),
    `${deskAsks.length} asks, ${riki.state.created.length} requests opened`);
  const mbOrder = await deskPage.evaluate(() => localStorage.getItem('mb-order'));
  await desk.close();

  /* ---------- from here, on a phone ---------- */
  riki.state.delayMs = 1500;     // long enough to see "getting the details…"

  const ctx = await browser.newContext({
    viewport: PHONE_SIZE, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
  });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'],
                             { origin: BASE });
  const page = await ctx.newPage();
  const noise = watchPage(page, errors);
  const asks = watchAsks(page);
  await page.goto(`${BASE}/editor/`);
  await page.evaluate((o) => {
    localStorage.clear();
    localStorage.setItem('mb-order', o);
  }, mbOrder);

  console.log('THE NEXT TIME THE ORDER IS OPENED, RIKI PAY IS BACK');
  await page.goto(`${BASE}/editor/#order`);
  await page.waitForSelector('#screen-order.active', { timeout: 15000 });
  await waitShown(page, 'pa-preparing');
  check('the page says it is getting the details while it waits',
    await shown(page, 'pa-preparing'), await text(page, 'pa-preparing'));
  check('and shows no card yet — not the plain one either',
    !await shown(page, 'or-paycard') && !await shown(page, 'pa-open'));
  await waitShown(page, 'pa-open');
  riki.state.delayMs = 0;
  const one = riki.state.created[0];
  check('one request was opened at Riki Pay, for this order and its price',
    riki.state.created.length === 1 && one.order_id === ref
      && one.requested === price / 100,
    JSON.stringify(riki.state.created));
  check('with the shop\'s own id and key', riki.state.badCredentials === 0);
  const opened = await adminOrder(ref);
  check('the server recorded it: open, the price asked, one soʼm more to pay',
    opened.transfer.attempts[0].status === 'open'
      && opened.transfer.attempts[0].requested_minor === price
      && opened.transfer.attempts[0].amount_minor === price + 100,
    JSON.stringify(opened.transfer.attempts[0]));
  check('and the attention panel has gone quiet again',
    (await rikiTrouble()).length === 0);

  console.log('WHAT THE CUSTOMER IS ASKED TO DO');
  const amount = await text(page, 'pa-amount');
  check('the exact amount, one soʼm above the price',
    amount.replace(/\D/g, '') === String(price / 100 + 1), amount);
  check('and it is said why it is not the price',
    await shown(page, 'pa-extra') && /\b1\b/.test(await text(page, 'pa-extra')),
    await text(page, 'pa-extra'));
  check('the card Riki Pay named, in groups of four',
    await text(page, 'pa-number') === '9860 0101 0202 0303',
    await text(page, 'pa-number'));
  const clock1 = await text(page, 'pa-timer');
  check('a clock', await shown(page, 'pa-timer') && seconds(clock1) > 0, clock1);
  check('that starts inside Riki Pay\'s own limit, with a margin',
    seconds(clock1) > 800 && seconds(clock1) <= 870,
    `${seconds(clock1)} s shown of the 900 Riki Pay allows`);
  await sleep(2300);
  const clock2 = await text(page, 'pa-timer');
  check('and counts down',
    seconds(clock2) < seconds(clock1) && seconds(clock2) >= seconds(clock1) - 4,
    `${clock1} → ${clock2}`);
  check('the plain card is not shown beside it',
    !await shown(page, 'or-paycard') && !await shown(page, 'or-pay-note'));
  check('the receipt box is still offered', await shown(page, 'or-receipt'));
  check('nothing says the transfer has arrived', !await shown(page, 'or-confirmed'));

  await page.tap('#pa-copy-amount');
  check('"copy amount" copies the bare number a banking app takes',
    await page.evaluate(() => navigator.clipboard.readText())
      === String(price / 100 + 1));
  await page.tap('#pa-copy-card');
  check('"copy card" copies the bare digits',
    await page.evaluate(() => navigator.clipboard.readText())
      === '9860010102020303');
  const f0 = await fit(page, ['or-payauto']);
  check('it fits the phone, and a thumb can press every button',
    fits(f0), fitDetail(f0));
  await page.locator('#or-payauto').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(SHOTS, 'rikipay-open.png') });

  console.log('THE WAY TO RIKI PAY\'S OWN PAGE');
  const link = await page.$eval('#pa-link', (a) => ({
    href: a.getAttribute('href'), target: a.target, rel: a.rel,
    words: a.textContent.trim(),
    box: (({ width, height }) => ({ width, height }))(a.getBoundingClientRect()),
  }));
  check('a link to Riki Pay\'s own page for this same payment',
    await shown(page, 'pa-link')
      && link.href === `http://127.0.0.1:${PORT}/pay/${one.id}`
      && link.words.length > 0,
    JSON.stringify(link));
  check('that a thumb can press', link.box.height >= 40 && link.box.width >= 44,
    `${Math.round(link.box.width)}x${Math.round(link.box.height)}`);
  check('with a line saying it is the same payment, to be paid once',
    await shown(page, 'pa-link-note'), await text(page, 'pa-link-note'));
  check('it opens beside the order and carries nothing back about where it came from',
    link.target === '_blank' && /\bnoopener\b/.test(link.rel)
      && /\bnoreferrer\b/.test(link.rel), `${link.target} ${link.rel}`);
  const [tab] = await Promise.all([ctx.waitForEvent('page'),
                                   page.tap('#pa-link')]);
  await tab.waitForLoadState('domcontentloaded');
  const visit = riki.state.pageVisits[riki.state.pageVisits.length - 1];
  check('tapping it opens that page in a new tab',
    tab.url() === link.href
      && /STAND-IN RIKI PAY PAGE/.test(await tab.textContent('body'))
      && visit && visit.id === one.id, tab.url());
  check('Riki Pay is not told which page the customer came from',
    visit && visit.referer === undefined, String(visit && visit.referer));
  check('and the new tab cannot reach back into the order page',
    await tab.evaluate(() => window.opener === null));
  await tab.close();
  check('the order is still open behind it, with the same request',
    await shown(page, 'pa-open') && riki.state.created.length === 1
      && (await text(page, 'pa-amount')).replace(/\D/g, '') === String(price / 100 + 1));
  check('Riki Pay was told where to send the customer back: the order page',
    one.return_url === `${BASE}/editor/#order`, String(one.return_url));
  check('by an address that does not name the order',
    !String(one.return_url).includes(ref), String(one.return_url));
  // The way back, followed in the same browser. Its status calls are kept
  // off the server: the page being measured already spends the whole
  // allowance, and what is being asked here is only where the address lands.
  const back = await ctx.newPage();
  await back.route('**/api/v1/orders/**', (route) => route.abort());
  await back.goto(one.return_url);
  await back.waitForSelector('#screen-order.active', { timeout: 15000 });
  check('and that address opens this same order again',
    (await back.textContent('#or-ref')).trim() === ref,
    await back.textContent('#or-ref'));
  await back.close();
  // What Riki Pay adds to that address on the way back, if anything, is not
  // written down. Whichever way it is added, the customer lands on the order.
  for (const [how, address] of [
    ['put before the name', one.return_url.replace('#', '?payment_id=7&status=paid#')],
    ['hung on the end with "?"', `${one.return_url}?payment_id=7&status=paid`],
    ['hung on the end with "&"', `${one.return_url}&payment_id=7`],
  ]) {
    const again = await ctx.newPage();
    await again.route('**/api/v1/orders/**', (route) => route.abort());
    await again.goto(address);
    const landed = await again.waitForSelector('#screen-order.active',
      { timeout: 15000 }).then(() => true, () => false);
    check(`details ${how} do not lose the way back`,
      landed && (await again.textContent('#or-ref')).trim() === ref, address);
    await again.close();
  }
  const other = await ctx.newPage();
  await other.route('**/api/v1/orders/**', (route) => route.abort());
  await other.goto(`${BASE}/editor/#orders`);
  await other.waitForSelector('#screen-start.active, #screen-order.active',
    { timeout: 15000 }).catch(() => {});
  check('an address that only begins the same way is not taken for it',
    !await other.evaluate(() => document.querySelector('#screen-order')
      .classList.contains('active')));
  await other.close();

  await page.reload();
  await page.waitForSelector('#screen-order.active', { timeout: 15000 });
  await waitShown(page, 'pa-open');
  check('opening the order again shows the SAME request: none is opened twice',
    riki.state.created.length === 1 && asks.length === 1
      && (await text(page, 'pa-amount')).replace(/\D/g, '') === String(price / 100 + 1),
    `${riki.state.created.length} opened, ${asks.length} asks`);

  console.log('THE TIME RUNS OUT');
  const beforeCancel = await adminOrder(ref);
  const cancel = await callback(one, 'cancel');
  check('Riki Pay\'s "cancel" is accepted', cancel.status === 200,
    JSON.stringify(cancel));
  const afterCancel = await adminOrder(ref);
  check('it closes the REQUEST',
    afterCancel.transfer.attempts[0].status === 'closed',
    afterCancel.transfer.attempts[0].status);
  check('and leaves the ORDER exactly as it was',
    afterCancel.status === beforeCancel.status && afterCancel.status !== 'cancelled',
    `${beforeCancel.status} → ${afterCancel.status}`);
  await waitShown(page, 'pa-expired');
  check('the page says the time is up, and offers the details again',
    await shown(page, 'pa-again') && !await shown(page, 'pa-open'),
    await text(page, 'pa-expired'));
  check('it does not fall back to the plain card',
    !await shown(page, 'or-paycard'));
  check('and has not asked for a new request by itself', asks.length === 1);
  await page.locator('#or-payauto').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(SHOTS, 'rikipay-expired.png') });

  riki.state.cardAsObject = true;
  await page.tap('#pa-again');
  await waitShown(page, 'pa-open');
  const two = riki.state.created[1];
  check('"show again" opens a second request',
    riki.state.created.length === 2 && !!two && asks.length === 2);
  check('the card is read whichever way Riki Pay writes it',
    await text(page, 'pa-number') === '9860 0101 0202 0303'
      && await text(page, 'pa-holder') === 'STAND IN SHOP',
    `${await text(page, 'pa-number')} / ${await text(page, 'pa-holder')}`);

  console.log('THE MONEY ARRIVES');
  const beforePaid = await adminOrder(ref);
  const confirmedStatus = pageStatus(page, ref, (b) => !!b.transfer_confirmed_at, 120000);
  const paid = await callback(two, 'paid');
  check('Riki Pay\'s "paid" is accepted', paid.status === 200,
    JSON.stringify(paid));
  await waitShown(page, 'or-confirmed', 60000);
  check('the page says the transfer was received',
    await shown(page, 'or-confirmed'), await text(page, 'or-confirmed'));
  await waitHidden(page, 'or-payauto');
  check('and stops asking for money: no amount, no clock, no card',
    !await shown(page, 'or-payauto') && !await shown(page, 'or-paycard'));
  await waitHidden(page, 'or-receipt');
  check('and no longer asks for a receipt', !await shown(page, 'or-receipt'));
  const told = await confirmedStatus;
  check('because that is what the server told it',
    !!told.transfer_confirmed_at && !told.pay_auto && !told.pay_card
      && told.receipt_accepted === false,
    JSON.stringify({ confirmed: told.transfer_confirmed_at,
                     pay_auto: told.pay_auto || null,
                     pay_card: told.pay_card || null,
                     receipt_accepted: told.receipt_accepted }));
  check('the customer\'s status carries nothing of Riki Pay\'s but that',
    !/payment_id|shop_key|dev-rikipay|9860/.test(JSON.stringify(told)),
    Object.keys(told).join(','));
  const done = await adminOrder(ref);
  check('the operator\'s side: confirmed, for the amount that arrived',
    !!done.transfer.confirmed_at && done.transfer.confirmed_minor === price + 100
      && done.transfer.attempts[0].status === 'paid'
      && done.awaiting_payment_check === false,
    JSON.stringify({ confirmed_minor: done.transfer.confirmed_minor,
                     attempt: done.transfer.attempts[0].status,
                     awaiting: done.awaiting_payment_check }));
  if (trustFirst) {
    check('the order was already being made, and nothing about that changed',
      done.status === beforePaid.status && done.provider === beforePaid.provider,
      `${beforePaid.status} → ${done.status}`);
  } else {
    check('the order moved on by itself, paid through Riki Pay',
      done.status !== 'pending_payment' && done.provider === 'rikipay',
      `${beforePaid.status} → ${done.status}, provider ${done.provider}`);
    await page.waitForFunction(
      () => document.querySelectorAll('#or-timeline li.done').length >= 1,
      undefined, { timeout: 60000 });
    check('and the timeline on the page moved with it',
      await page.$$eval('#or-timeline li.done', (els) => els.length) >= 1);
  }
  check('the shop\'s key is in nothing the operator\'s side returns',
    !JSON.stringify(done).includes(KEY));
  await page.locator('#or-confirmed').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(SHOTS, 'rikipay-confirmed.png') });

  const replay = await callback(two, 'paid');
  check('the same "paid" again is accepted and changes nothing',
    replay.status === 200 && !!replay.body && replay.body.duplicate === true
      && (await adminOrder(ref)).status === done.status,
    JSON.stringify(replay));
  const forged = await callback(two, 'paid', '0'.repeat(64));
  check('a "paid" with a made-up signature is refused', forged.status === 403,
    String(forged.status));
  const lateCancel = await callback(two, 'cancel');
  check('a "cancel" for a payment already received is accepted and ignored',
    lateCancel.status === 200
      && (await adminOrder(ref)).transfer.attempts[0].status === 'paid',
    JSON.stringify(lateCancel));
  await ctx.close();

  /* ================= 2. the page alone ================= */

  console.log('THE PAGE, GIVEN ANSWERS A REAL ORDER CANNOT BE MADE TO GIVE QUICKLY');
  const lab = await browser.newContext({ viewport: PHONE_SIZE, isMobile: true,
                                         hasTouch: true });
  const labPage = await lab.newPage();
  watchPage(labPage, errors);
  const LAB = 'UB-LAB22';
  const open = (secondsLeft, extra = 0, holder = '', link = null) => ({
    state: 'open', amount_minor: 29900000 + extra, extra_minor: extra,
    seconds_left: secondsLeft,
    card: { number: '9860010102020303', holder },
    pay_url: link,
  });
  const linkHref = () => labPage.$eval('#pa-link', (a) => a.getAttribute('href'));
  const fake = {
    status: { human_ref: LAB, status: 'pending_payment', page_count: 16,
              amount_minor: 29900000, currency: 'UZS',
              created_at: new Date().toISOString(), paid_at: null,
              receipt_uploaded_at: null, receipt_accepted: true,
              transfer_confirmed_at: null,
              pay_card: { number: '8600 5555 6666 7777', holder: 'PLAIN CARD' },
              pay_auto: { state: 'none' } },
    pay: null,          // what "give me the details" answers
    asks: 0,
    polls: 0,
    hold: null,         // a promise the next status answers wait for
  };
  await labPage.route(`**/api/v1/orders/${LAB}/pay`, async (route) => {
    fake.asks += 1;
    if (fake.pay === 'fail') {
      return route.fulfill({ status: 502, body: 'bad gateway' });
    }
    if (fake.pay === 'throttled') {
      return route.fulfill({ status: 429, contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'slow down' } }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json',
                           body: JSON.stringify({ pay_auto: fake.pay }) });
  });
  await labPage.route(`**/api/v1/orders/${LAB}?*`, async (route) => {
    fake.polls += 1;
    // What the server knew when it was ASKED, delivered whenever it lands.
    const body = JSON.stringify(fake.status);
    if (fake.hold) await fake.hold;
    return route.fulfill({ status: 200, contentType: 'application/json', body })
      .catch(() => {});       // the page has moved on
  });
  const openLab = async (lang = 'en') => {
    await labPage.goto(`${BASE}/editor/`);
    await labPage.evaluate(({ l, r }) => {
      localStorage.clear();
      localStorage.setItem('sb-lang', l);
      localStorage.setItem('mb-order', JSON.stringify({
        ref: r, phone: '+998935550177', amount_minor: 29900000,
        currency: 'UZS', status: 'pending_payment', payment: null }));
    }, { l: lang, r: LAB });
    // Through a blank page, so that what follows is ONE fresh load: the
    // language is read at load, and going from /editor/ to /editor/#order
    // directly is not a load at all.
    await labPage.goto('about:blank');
    fake.asks = 0;
    fake.polls = 0;
    await labPage.goto(`${BASE}/editor/#order`);
    await labPage.waitForSelector('#screen-order.active', { timeout: 15000 });
  };
  const polls = async (n) => {
    const from = fake.polls;
    for (let i = 0; i < 200 && fake.polls < from + n; i++) await sleep(100);
    await sleep(400);         // …and time for the page to act on the last one
  };

  // The clock reaches zero between two polls.
  fake.status.pay_auto = open(2);
  await openLab();
  await waitShown(labPage, 'pa-open');
  check('no soʼm above the price: nothing is said about a difference',
    !await shown(labPage, 'pa-extra'));
  let release;
  fake.hold = new Promise((r) => { release = r; });   // no poll lands from here
  const struck = await waitShown(labPage, 'pa-expired', 8000)
    .then(() => true, () => false);
  check('at zero the page says the time is up, without waiting to be told',
    struck && !await shown(labPage, 'pa-open'));
  check('and asks for nothing by itself', fake.asks === 0, `${fake.asks} asks`);
  fake.hold = null;
  release();

  // No time limit known: no clock, and nothing pretending to be one.
  fake.status.pay_auto = open(null);
  await openLab();
  await waitShown(labPage, 'pa-open');
  check('with no time limit there is no clock at all',
    !await shown(labPage, 'pa-timer') && await shown(labPage, 'pa-amount'));

  // Under two minutes left: the clock says so in a different colour.
  fake.status.pay_auto = open(95);
  await openLab();
  await waitShown(labPage, 'pa-timer');
  check('the last two minutes are marked',
    await labPage.$eval('#pa-timer', (el) => el.classList.contains('low')),
    await text(labPage, 'pa-timer'));
  fake.status.pay_auto = open(4000);
  await openLab();
  await waitShown(labPage, 'pa-timer');
  check('a limit over an hour is written with its hours',
    /1:0[56]:\d\d/.test(await text(labPage, 'pa-timer'))
      && !await labPage.$eval('#pa-timer', (el) => el.classList.contains('low')),
    await text(labPage, 'pa-timer'));

  // The link to Riki Pay's own page: there when the server sent one, and
  // never a button that leads nowhere — or somewhere it should not.
  fake.status.pay_auto = open(600);
  await openLab();
  await waitShown(labPage, 'pa-open');
  check('a request without a link shows no link, and no line about one',
    !await shown(labPage, 'pa-link') && !await shown(labPage, 'pa-link-note')
      && await linkHref() === null);
  fake.status.pay_auto = open(600, 0, '', 'https://pay.example/pay/77');
  await polls(1);
  check('a link that arrives later appears with the next look',
    await shown(labPage, 'pa-link') && await shown(labPage, 'pa-link-note')
      && await linkHref() === 'https://pay.example/pay/77', await linkHref());
  fake.status.pay_auto = open(600);
  await polls(1);
  check('and one that is withdrawn goes, address and all',
    !await shown(labPage, 'pa-link') && !await shown(labPage, 'pa-link-note')
      && await linkHref() === null, String(await linkHref()));
  for (const bad of ['javascript:alert(1)', 'data:text/html,<p>x</p>',
                     '/pay/77', 'pay.example/pay/77', 'ftp://pay.example/77',
                     '', 77, { href: 'https://pay.example/pay/77' }]) {
    fake.status.pay_auto = open(600, 0, '', bad);
    await polls(1);
    check(`something that is not a web address is never made a link: ${JSON.stringify(bad)}`,
      !await shown(labPage, 'pa-link') && await linkHref() === null
        && await shown(labPage, 'pa-open'), String(await linkHref()));
  }
  fake.status.pay_auto = open(600, 0, '', 'https://pay.example/pay/77');
  await polls(1);
  fake.status.pay_auto = { state: 'expired' };
  await waitShown(labPage, 'pa-expired');
  check('when the time is up the link goes with the card',
    !await shown(labPage, 'pa-link') && !await shown(labPage, 'pa-open'));

  // The same page the way the live site serves it: over https. Everything
  // above ran over http, where a link to an http page is allowed — which is
  // the one place the rule against it cannot be seen. So the editor is
  // served here under an https address (every request for it is answered
  // from the dev server), with the made-up order's answers as before.
  console.log('THE SAME PAGE OVER HTTPS, AS ON THE LIVE SITE');
  const LIVE = 'https://shop.test';
  const live = await browser.newContext({ viewport: PHONE_SIZE, isMobile: true,
                                          hasTouch: true });
  await live.addInitScript((r) => {
    localStorage.setItem('sb-lang', 'en');
    localStorage.setItem('mb-order', JSON.stringify({
      ref: r, phone: '+998935550177', amount_minor: 29900000,
      currency: 'UZS', status: 'pending_payment', payment: null }));
  }, LAB);
  const livePage = await live.newPage();
  watchPage(livePage, errors);
  const liveSide = { link: 'http://pay.example/pay/77', polls: 0 };
  await livePage.route(`${LIVE}/**`, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const json = (body) => route.fulfill({ status: 200,
      contentType: 'application/json', body: JSON.stringify(body) })
      .catch(() => {});
    const auto = open(600, 0, '', liveSide.link);
    if (url.pathname === `/api/v1/orders/${LAB}/pay`) return json({ pay_auto: auto });
    if (url.pathname === `/api/v1/orders/${LAB}`) {
      liveSide.polls += 1;
      return json({ ...fake.status, pay_auto: auto });
    }
    const got = await live.request.fetch(BASE + url.pathname + url.search, {
      method: req.method(), data: req.postDataBuffer() || undefined,
      headers: req.postDataBuffer()
        ? { 'content-type': req.headers()['content-type'] || 'application/json' }
        : undefined,
    });
    return route.fulfill({ status: got.status(),
      contentType: got.headers()['content-type'], body: await got.body() })
      .catch(() => {});
  });
  const liveHref = () => livePage.$eval('#pa-link', (a) => a.getAttribute('href'));
  const livePolls = async (n) => {
    const from = liveSide.polls;
    for (let i = 0; i < 200 && liveSide.polls < from + n; i++) await sleep(100);
    await sleep(400);
  };
  await livePage.goto(`${LIVE}/editor/#order`);
  await waitShown(livePage, 'pa-open');
  check('the page is open over https, with the card and the amount',
    await livePage.evaluate(() => location.protocol) === 'https:'
      && (await text(livePage, 'pa-amount')).replace(/\D/g, '') === '299000',
    await livePage.evaluate(() => location.href));
  check('there, a link to a page that is not https is never made a link',
    !await shown(livePage, 'pa-link') && !await shown(livePage, 'pa-link-note')
      && await liveHref() === null, String(await liveHref()));
  liveSide.link = 'https://pay.example/pay/77';
  await livePolls(1);
  check('and an https one is',
    await shown(livePage, 'pa-link') && await liveHref() === liveSide.link,
    String(await liveHref()));
  liveSide.link = 'HTTP://pay.example/pay/77';
  await livePolls(1);
  check('however the "http" is spelt',
    !await shown(livePage, 'pa-link') && await liveHref() === null,
    String(await liveHref()));
  await live.close();

  // The page asks once, is refused, and falls back — for every refusal.
  for (const how of ['fail', 'throttled']) {
    fake.status.pay_auto = { state: 'none' };
    fake.pay = how;
    await openLab();
    await waitShown(labPage, 'or-paycard');
    check(`asking ${how === 'fail' ? 'failed' : 'was throttled'}: the plain card is shown`,
      await shown(labPage, 'or-paycard') && !await shown(labPage, 'or-payauto')
        && await text(labPage, 'pay-number') === '8600 5555 6666 7777');
    await polls(2);             // both still saying "nothing asked for yet"
    check('and it does not keep asking', fake.asks === 1, `${fake.asks} asks`);
  }

  // The server says "unavailable" outright — then changes its mind.
  fake.status.pay_auto = { state: 'unavailable' };
  fake.pay = open(600);
  await openLab();
  await waitShown(labPage, 'or-paycard');
  check('"unavailable" shows the plain card and asks for nothing',
    !await shown(labPage, 'or-payauto') && fake.asks === 0);
  fake.status.pay_auto = { state: 'none' };
  await polls(2);
  check('and the plain card STAYS when Riki Pay comes back a moment later',
    fake.asks === 0 && await shown(labPage, 'or-paycard')
      && !await shown(labPage, 'or-payauto'), `${fake.asks} asks`);
  await openLab();
  await waitShown(labPage, 'pa-open');
  check('the next opening of the order asks, and shows Riki Pay\'s details',
    fake.asks === 1 && !await shown(labPage, 'or-paycard'));

  // The answer to "show again" must not be painted over by an older status
  // that was already on its way.
  fake.status.pay_auto = { state: 'expired' };
  fake.pay = open(600);
  await openLab();
  await waitShown(labPage, 'pa-expired');
  fake.hold = new Promise((r) => { release = r; });
  const heldFrom = fake.polls;
  for (let i = 0; i < 100 && fake.polls === heldFrom; i++) await sleep(100);
  // A status that says "expired" is now in flight, and held.
  await labPage.tap('#pa-again');
  await waitShown(labPage, 'pa-open');
  fake.status.pay_auto = open(600);   // what the server says from now on
  fake.hold = null;
  release();                          // …and the stale "expired" lands
  await sleep(1500);
  check('a stale "expired" does not replace the fresh details',
    await shown(labPage, 'pa-open') && !await shown(labPage, 'pa-expired'));
  await polls(1);
  check('and the next status leaves them where they are',
    await shown(labPage, 'pa-open') && fake.asks === 1);

  // "Nothing to pay", said by the ask itself: the transfer was confirmed in
  // the moment between the status and the question.
  fake.status.pay_auto = { state: 'none' };
  fake.pay = null;
  await openLab();
  for (let i = 0; i < 100 && fake.asks === 0; i++) await sleep(100);
  await sleep(600);
  check('an answer of "nothing to pay" does not leave "getting the details…" up',
    fake.asks === 1 && !await shown(labPage, 'pa-preparing')
      && !await shown(labPage, 'pa-open'));

  console.log('ON A PHONE, IN FIVE LANGUAGES, AT TWO WIDTHS');
  const plain = { ...fake.status };
  const states = [
    ['open', () => {
      fake.status.pay_auto = open(754, 200, 'STAND IN SHOP LLC',
                                  'https://pay.example/pay/1797627662');
    }, 'pa-open', ['or-payauto']],
    ['expired', () => { fake.status.pay_auto = { state: 'expired' }; },
      'pa-expired', ['or-payauto']],
    // The plain card is drawn with the same card, so it is measured too.
    ['plain', () => { fake.status.pay_auto = undefined; },
      'or-paycard', ['or-paycard']],
    ['received', () => {
      fake.status.status = 'rendered';
      fake.status.pay_auto = undefined;
      fake.status.pay_card = undefined;
      fake.status.receipt_accepted = false;
      fake.status.transfer_confirmed_at = new Date().toISOString();
    }, 'or-confirmed', ['or-confirmed']],
  ];
  for (const lang of LANGS) {
    for (const [name, arrange, waitFor, blocks] of states) {
      Object.assign(fake.status, plain);
      arrange();
      const results = [];
      for (const size of [PHONE_SIZE, SMALL_PHONE]) {
        await labPage.setViewportSize(size);
        await openLab(lang);
        await waitShown(labPage, waitFor);
        if (name === 'open') {
          await waitShown(labPage, 'pa-timer');
          await waitShown(labPage, 'pa-link');
        }
        const f = await fit(labPage, blocks);
        results.push([size.width, f]);
        await labPage.locator(`#${blocks[0]}`).scrollIntoViewIfNeeded();
        await labPage.screenshot({
          path: path.join(SHOTS, `rikipay-${name}-${lang}-${size.width}.png`) });
        // The open request is taller than a small phone: the picture of the
        // screen stops above the link. A second picture is taken through a
        // window tall enough for the whole block, at the same width — the
        // width is what decides where the words break.
        if (name === 'open') {
          await labPage.setViewportSize({ width: size.width, height: 1500 });
          await labPage.locator(`#${blocks[0]}`).scrollIntoViewIfNeeded();
          await labPage.screenshot({
            path: path.join(SHOTS, `rikipay-open-${lang}-${size.width}-whole.png`) });
        }
      }
      const bad = results.filter(([, f]) => !fits(f));
      check(`${lang}, ${name}: fits 390 and 320, buttons thumb-sized, all text translated, card number on one line`,
        bad.length === 0,
        bad.map(([w, f]) => `${w}px ${JSON.stringify(f)}`).join(' | '));
    }
  }
  await lab.close();

  /* ================= 3. the operator ================= */

  console.log('THE OPERATOR SEES IT WITHOUT OPENING THE BANK');
  const adminCtx = await browser.newContext({ viewport: { width: 1360, height: 950 } });
  const admin = await adminCtx.newPage();
  watchPage(admin, errors);
  await admin.goto(`${BASE}/admin/`);
  await admin.fill('#login-token', TOKEN);
  await admin.click('#login-form button[type=submit]');
  await admin.waitForSelector('#screen-main.active', { timeout: 30000 });
  await admin.waitForSelector(`.order-row[data-ref="${ref}"]`, { timeout: 30000 });
  await admin.click(`.order-row[data-ref="${ref}"]`);
  await admin.waitForSelector('#order-detail:not(.hidden)');
  await admin.waitForSelector('#od-transfer:not(.hidden)', { timeout: 15000 });
  const line = (await admin.textContent('#od-transfer')).replace(/\s+/g, ' ').trim();
  check('the order says Riki Pay confirmed the transfer, and for how much',
    /Riki Pay/.test(line)
      && line.replace(/\D/g, '').includes(String(price / 100 + 1)), line);
  await admin.locator('#od-transfer').scrollIntoViewIfNeeded();
  await admin.screenshot({ path: path.join(SHOTS, 'rikipay-admin.png') });
  check('the attention panel does not report Riki Pay as failing',
    (await rikiTrouble()).length === 0);
  await adminCtx.close();

  await browser.close();
  await riki.stop();
  if (noise.length) console.log(`   (${noise.length} resource-load lines ignored)`);
  console.log('errors:', errors.length ? errors : 'none');
  if (errors.length) failed++;
  if (failed) {
    console.error(`FAILED — ${failed} problem(s)`);
    process.exit(1);
  }
  console.log('RIKI PAY CHECK PASSED');
})().catch((e) => { console.error('FAILED', e); process.exit(1); });
