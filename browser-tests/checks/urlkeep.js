/* A picture already on the screen is not downloaded again because another one
 * arrived.
 *
 * The server signs a fresh address for every photo every time the list is
 * asked for, and to a browser a different address is a different file. The
 * editor asks for the list every second and a half while anything is
 * uploading, and redraws whenever a photo changes state — so each redraw sent
 * the browser back for every thumbnail in the tray, every thumbnail in the
 * page strip and both pages of the open spread, all of which it already had.
 * One round for every poll in which a photo had changed: on a phone
 * connection, where photos arrive one at a time, as many rounds as photos, on
 * the customer's mobile data, with every picture on the screen blinking out
 * and back each time.
 *
 * It was found on film. The tutorial about the editor adds one photo to a
 * finished book, and for a quarter of a second the whole book goes white.
 *
 * WHAT IS COUNTED. Not requests — bytes that crossed the network. A browser
 * that redraws an <img> from its own memory still reports a request; it just
 * says where the answer came from. So this listens to the browser's network
 * log directly and keeps only the loads that were NOT answered from a cache.
 * (It cannot use `page.route` to watch: turning interception on turns the
 * browser's cache off, and then everything is fetched every time and the
 * check proves nothing.)
 *
 *   node checks/urlkeep.js
 */
const { chromium } = require('playwright');
const { watchPage } = require('./_watch');
const path = require('path');
const BASE = 'http://127.0.0.1:8000';
const PHOTOS = [0, 1, 2, 3].map(
  (i) => path.join(__dirname, '..', 'fixtures', `photo0${i}.jpg`));
const LATER = [4, 5].map((i) => path.join(__dirname, '..', 'fixtures', `photo0${i}.jpg`));

const SIGNED = /[?&](Expires|X-Amz-Signature)=/;
/* The stored object an address points at: the address without its signature. */
const objectOf = (url) => { const u = new URL(url); return u.origin + u.pathname; };

let failed = 0;
function check(what, ok, detail) {
  console.log(`   ${ok ? 'ok  ' : 'FAIL'}  ${what}${detail ? `  ${detail}` : ''}`);
  if (!ok) failed++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  const errs = [];
  const noise = watchPage(page, errs);

  /* Every load of a signed address, and whether the network was involved. */
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  const loads = new Map();   // requestId -> { url, cached }
  cdp.on('Network.requestWillBeSent', (e) => {
    if (SIGNED.test(e.request.url)) loads.set(e.requestId, { url: e.request.url, cached: false });
  });
  cdp.on('Network.requestServedFromCache', (e) => { const l = loads.get(e.requestId); if (l) l.cached = true; });
  cdp.on('Network.responseReceived', (e) => {
    const l = loads.get(e.requestId);
    if (l && (e.response.fromDiskCache || e.response.fromPrefetchCache)) l.cached = true;
  });
  const fetched = () => [...loads.values()].filter((l) => !l.cached).map((l) => objectOf(l.url));

  const trayHas = (n) => page.waitForFunction(
    (k) => document.getElementById('tray-count').textContent.startsWith(`${k} `)
      && !document.querySelector('#tray-grid .spin'), n, { timeout: 180000 });
  /* Signed pictures on the page, and whether each actually drew. */
  const pictures = () => page.evaluate(() => [...document.querySelectorAll('img')]
    .filter((i) => /[?&](Expires|X-Amz-Signature)=/.test(i.getAttribute('src') || ''))
    .map((i) => ({ src: i.getAttribute('src'), shown: i.offsetParent !== null,
      drawn: i.complete && i.naturalWidth > 0 })));

  await page.goto(`${BASE}/editor/`);
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${BASE}/editor/`);
  await page.click('.btype[data-btype="memory"]');
  await page.waitForFunction(
    () => document.querySelector('[data-tier-pages]').textContent, undefined, { timeout: 30000 });
  await page.click('.tier[data-tier="16"]');
  await page.waitForSelector('#screen-editor.active, #design-step:not(.hidden)');
  if (await page.isVisible('#design-step')) await page.click('#design-skip');
  await page.waitForSelector('#screen-editor.active');
  await page.setInputFiles('#file-input', PHOTOS);
  await trayHas(PHOTOS.length);
  await page.click('#btn-autofill');
  await page.waitForFunction(
    () => document.getElementById('save-state').classList.contains('saved'), undefined, { timeout: 60000 });
  // Open the first spread, so that there are photographs on the pages as well
  // as in the tray and the page strip: all three are redrawn together.
  await page.click('#filmstrip .film-item:nth-child(3)');
  await page.waitForFunction(() => [...document.querySelectorAll('#canvas-wrap img')]
    .filter((i) => /[?&](Expires|X-Amz-Signature)=/.test(i.getAttribute('src') || ''))
    .some((i) => i.complete && i.naturalWidth > 0), undefined, { timeout: 30000 });
  await sleep(1500);   // let the last poll of the upload go by

  const before = await pictures();
  const had = new Set(before.filter((p) => p.drawn).map((p) => objectOf(p.src)));
  const onPages = await page.$$eval('#canvas-wrap img', (els) => els.length);
  console.log(`BEFORE: ${before.length} signed pictures on the page, ${had.size} different files, ${onPages} on the open pages`);
  check('there are pictures in the tray, the strip and on the pages to begin with',
    had.size >= PHOTOS.length && onPages >= 1, `${had.size} files, ${onPages} on pages`);

  console.log('TWO MORE PHOTOS ARRIVE');
  const mark = loads.size;
  await page.setInputFiles('#file-input', LATER);
  await trayHas(PHOTOS.length + LATER.length);
  await sleep(2500);   // …and the polls that follow the last of them

  const since = [...loads.values()].slice(mark).filter((l) => !l.cached).map((l) => objectOf(l.url));
  const again = since.filter((o) => had.has(o));
  check('no picture that was already drawn was fetched again', again.length === 0,
    again.length ? `${again.length} re-fetches of ${new Set(again).size} files it already had` : '');

  const counts = new Map();
  for (const o of fetched()) counts.set(o, (counts.get(o) || 0) + 1);
  const repeats = [...counts.values()].filter((n) => n > 1).length;
  check('no file was fetched over the network twice in the whole session', repeats === 0,
    repeats ? `${repeats} files, worst ${Math.max(...counts.values())} times` : `${counts.size} files, once each`);

  const after = await pictures();
  const broken = after.filter((p) => p.shown && !p.drawn);
  check('every visible picture is drawn', broken.length === 0, `${broken.length} broken of ${after.length}`);
  const fresh = new Set(after.filter((p) => p.drawn).map((p) => objectOf(p.src)));
  check('the new photos are there too', fresh.size > had.size, `${had.size} files -> ${fresh.size}`);

  if (noise.length) console.log(`   (${noise.length} resource-load line(s) ignored)`);
  console.log('errors:', errs.length ? errs : 'none');
  await browser.close();
  if (errs.length) throw new Error('page errors');
  if (failed) throw new Error(`${failed} check(s) failed`);
  console.log('URL KEEP CHECK PASSED');
})().catch((e) => { console.error('FAILED', e); process.exit(1); });
