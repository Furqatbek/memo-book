/* A photo you add shows up where you can see it.
 *
 * WHAT WENT WRONG. The server lists a book's photos in the order they
 * arrived, so a new one belongs at the END of the tray. Its upload card was
 * drawn at the START. On a laptop, where the tray is a tall column, that
 * read as "it moved". On a phone the tray shows a row or two of a dozen
 * photos: a card appeared at the top, said "Processing…", vanished — and the
 * photo it had been was three rows below the edge of the tray. Nothing on
 * the screen had changed. It looked exactly like an upload that had not
 * worked, and the tutorial film had to scroll the tray by hand to show the
 * viewer that it had.
 *
 * Now the card is drawn where its photo will be, and starting an upload
 * scrolls the tray — the tray and nothing else — down to it, once.
 *
 * This holds a phone with a tray longer than its window and checks that:
 *
 *   - the upload card is the last card, and is on screen with no scrolling;
 *   - redrawing the tray while it uploads does not lose the place;
 *   - the tray is scrolled ONCE: someone who scrolls back up while their
 *     photos upload is not dragged down again;
 *   - when the upload is done the new photograph — told apart by its size —
 *     is the last card and is on screen;
 *   - of several added at once, the first is the one shown, so the rest
 *     follow it;
 *   - a file that is refused says so where the eye already is;
 *   - none of this scrolls the page or the editor, only the tray;
 *   - the same on a laptop;
 *   - and a photo that is still on its way is shown as on its way, not as
 *     FAILED. The phone here keeps Tashkent time, because the customers do
 *     and because that is where this went wrong: see `slowFinish`.
 *
 *   node checks/uploadshow.js
 */
const { chromium } = require('playwright');
const path = require('path');
const { watchPage } = require('./_watch');

const BASE = 'http://127.0.0.1:8000/editor/';
const fixture = (i) => path.join(__dirname, '..', 'fixtures', `photo${String(i).padStart(2, '0')}.jpg`);
const FIRST = Array.from({ length: 12 }, (_, i) => fixture(i));

let failed = 0;
function check(what, ok, detail) {
  console.log(`   ${ok ? 'ok  ' : 'FAIL'}  ${what}${detail ? `  ${detail}` : ''}`);
  if (!ok) failed++;
  return ok;
}

const settle = (page) => page.evaluate(() => new Promise((done) => {
  requestAnimationFrame(() => requestAnimationFrame(() => done()));
}));

/* A photograph nothing else in the book is the size of, so that its card
   can be told from the others: a card's tooltip is its photo's dimensions. */
async function oddPhoto(page, w, h, name) {
  const b64 = await page.evaluate(([cw, ch]) => {
    const c = document.createElement('canvas');
    c.width = cw; c.height = ch;
    const g = c.getContext('2d');
    const grad = g.createLinearGradient(0, 0, cw, ch);
    grad.addColorStop(0, '#103a8c'); grad.addColorStop(1, '#f2b705');
    g.fillStyle = grad; g.fillRect(0, 0, cw, ch);
    return c.toDataURL('image/jpeg', 0.9).split(',')[1];
  }, [w, h]);
  return { name, mimeType: 'image/jpeg', buffer: Buffer.from(b64, 'base64') };
}

/* Where one card is, measured against the tray's own window and the screen.
   `pick` is 'job' (the first upload card), 'last', or a photo's dimensions. */
const where = (page, pick, screen) => page.evaluate(([pick, screen]) => {
  const grid = document.getElementById('tray-grid');
  const cards = [...grid.querySelectorAll('.ph-card')];
  let el;
  if (pick === 'job') el = grid.querySelector('.ph-card.job');
  else if (pick === 'last') el = cards[cards.length - 1];
  else el = cards.find((c) => c.title === pick);
  const paneEl = document.getElementById('tray-photos');
  const out = {
    cards: cards.length, jobs: grid.querySelectorAll('.ph-card.job').length,
    paneTop: Math.round(paneEl.scrollTop),
    mainTop: Math.round(document.querySelector('.ed-main').scrollTop),
    pageTop: Math.round(window.scrollY + document.documentElement.scrollTop),
    paneShown: paneEl.getClientRects().length > 0,
  };
  if (!el) return { ...out, found: false };
  const pane = paneEl.getBoundingClientRect();
  const b = el.getBoundingClientRect();
  const hit = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2);
  return {
    ...out, found: true,
    last: el === cards[cards.length - 1], index: cards.indexOf(el),
    inPane: b.top >= pane.top - 0.75 && b.bottom <= pane.bottom + 0.75,
    // How much of its height is inside the tray's window, 0..1.
    share: Math.max(0, Math.min(b.bottom, pane.bottom) - Math.max(b.top, pane.top)) / b.height,
    onScreen: b.top >= -0.75 && b.bottom <= screen.h + 0.75
      && b.left >= -0.75 && b.right <= screen.w + 0.75,
    hit: !!hit && el.contains(hit),
    // The part of it inside the tray's window: is THAT on the screen, and is
    // it the card that a finger put there would touch? (A card cut off by
    // the bottom of the tray is still a card that can be seen.)
    shownOnScreen: Math.max(b.top, pane.top) >= -0.75
      && Math.min(b.bottom, pane.bottom) <= screen.h + 0.75
      && b.left >= -0.75 && b.right <= screen.w + 0.75,
    shownHit: (() => {
      const top = Math.max(b.top, pane.top), bottom = Math.min(b.bottom, pane.bottom);
      if (bottom <= top) return false;
      const at = document.elementFromPoint((b.left + b.right) / 2, (top + bottom) / 2);
      return !!at && el.contains(at);
    })(),
    box: `card ${Math.round(b.top)}..${Math.round(b.bottom)}, `
      + `tray window ${Math.round(pane.top)}..${Math.round(pane.bottom)}`,
    why: (el.querySelector('.ph-why') || {}).textContent || '',
    failedCard: el.classList.contains('failed'),
  };
}, [pick, screen]);

const seen = (w) => w.found && w.inPane && w.onScreen && w.hit;

const toTop = (page) => page.evaluate(() => { document.getElementById('tray-photos').scrollTop = 0; });

const idle = (page, n) => page.waitForFunction((count) => {
  const grid = document.getElementById('tray-grid');
  return !grid.querySelector('.spin') && !grid.querySelector('.ph-card.job:not(.failed)')
    && grid.querySelectorAll('.ph-card:not(.job) img').length === count;
}, n, { timeout: 90000 });

async function scenario(page, screen, label, startCount, odd) {
  console.log(`\n${label}`);
  let count = startCount;
  // Two sizes nothing else in the book has — not even the photos the other
  // half of this check added to the same book.
  const [heldW, heldH] = odd[0], [aloneW, aloneH] = odd[1];
  const heldSize = `${heldW}×${heldH} px`, aloneSize = `${aloneW}×${aloneH} px`;

  // Without this the rest proves nothing: on a tray that already shows its
  // last card, a new one is on screen whatever the editor does.
  await toTop(page);
  await settle(page);
  const before = await where(page, 'last', screen);
  check(`the tray is longer than its window (${before.cards} photos, the last one out of sight)`,
    before.found && !before.inPane, before.box);
  const rest = { main: before.mainTop, page: before.pageTop };

  // --- one photo, held half-way so the upload card can be looked at
  hold.ms = 2600;
  await page.setInputFiles('#file-input', await oddPhoto(page, heldW, heldH, 'held.jpg'));
  await page.waitForSelector('#tray-grid .ph-card.job', { timeout: 10000 });
  await settle(page);
  let w = await where(page, 'job', screen);
  check('the upload card is the last card in the tray', w.found && w.last,
    w.found ? `card ${w.index + 1} of ${w.cards}` : 'no upload card');
  check('…and is on screen without anyone scrolling', seen(w), w.box);
  check('only the tray scrolled — not the editor, not the page',
    w.mainTop === rest.main && w.pageTop === rest.page,
    `editor ${rest.main} -> ${w.mainTop}, page ${rest.page} -> ${w.pageTop}`);

  // The tray is redrawn whole every time the photo list is polled (1.5s).
  await page.waitForTimeout(1900);
  w = await where(page, 'job', screen);
  check('it is still on screen after the tray was redrawn', seen(w), w.found ? w.box : 'gone');

  // Scroll back up, as someone picking a photo for the page would.
  await toTop(page);
  hold.ms = 0;
  count += 1;
  await idle(page, count);
  await settle(page);
  w = await where(page, heldSize, screen);
  check('the tray was scrolled once: scrolling back up during the upload is respected',
    w.paneTop === 0, `the tray is at ${w.paneTop}px`);
  check('the photo that arrived is the last one in the tray', w.found && w.last,
    w.found ? `card ${w.index + 1} of ${w.cards}` : 'not found by its size');

  // --- one photo, left alone: is the PHOTO on screen when it is done?
  await toTop(page);
  await page.setInputFiles('#file-input', await oddPhoto(page, aloneW, aloneH, 'alone.jpg'));
  count += 1;
  await idle(page, count);
  await settle(page);
  w = await where(page, aloneSize, screen);
  check('a photo added and left alone is on screen when it has arrived',
    seen(w) && w.last, w.found ? `${w.box}, card ${w.index + 1} of ${w.cards}` : 'not found');
  check('…and neither the editor nor the page moved to show it',
    w.mainTop === rest.main && w.pageTop === rest.page,
    `editor ${w.mainTop}, page ${w.pageTop}`);

  // --- several at once: the first of them is the one to show
  await toTop(page);
  hold.ms = 1500;
  await page.setInputFiles('#file-input', [fixture(12), fixture(13), fixture(14), fixture(15)]);
  await page.waitForSelector('#tray-grid .ph-card.job', { timeout: 10000 });
  await settle(page);
  w = await where(page, 'job', screen);
  check('of four added together, the first is on screen', seen(w),
    w.found ? `${w.box}; ${w.jobs} upload cards` : 'no upload card');
  check('…and it follows the photos already there', w.found && w.index === count,
    w.found ? `card ${w.index + 1}, after ${count} photos` : '');
  hold.ms = 0;
  count += 4;
  await idle(page, count);

  // --- a file the editor will not take
  await toTop(page);
  await page.setInputFiles('#file-input',
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not a photograph') });
  await page.waitForSelector('#tray-grid .ph-card.job.failed', { timeout: 10000 });
  await settle(page);
  w = await where(page, 'job', screen);
  check('a refused file says so on screen, at the end of the tray',
    seen(w) && w.last && w.failedCard, w.found ? w.box : 'no card');
  check('…and says why', w.why.trim().length > 3, JSON.stringify(w.why));
  // Take it away again, the way a person does, so the next part starts clean.
  await page.evaluate(() => document.querySelector('#tray-grid .ph-card.job.failed .ph-del').click());
  await settle(page);
  w = await where(page, 'last', screen);
  check('dismissing it leaves the photos as they were', w.jobs === 0 && w.cards === count,
    `${w.cards} cards, ${w.jobs} upload cards`);
  return count;
}

/* Holds the first step of an upload for `hold.ms`, so a card that exists for
   a tenth of a second on a local server can be measured. */
const hold = { ms: 0 };
async function slowUploads(page) {
  await page.route('**/photos/upload-url', async (route) => {
    if (hold.ms) await new Promise((r) => setTimeout(r, hold.ms));
    await route.continue();
  });
}

/* Holds the LAST step of an upload — telling the server the bytes are there —
   for `finish.ms`. Until that step the photo exists on the server as
   "pending", and the editor, which asks for the photo list every second and
   a half, shows it: a tile with a spinner.

   Or a red badge saying "Failed". The editor decides a photo has stalled when
   it has been pending for three minutes, counted from the server's
   `uploaded_at`. The dev server (SQLite) sent that time without a zone, a
   browser reads a time without a zone as its own local time, and in
   Tashkent — five hours ahead of the server's UTC — every photo caught on
   its way had "been stuck for five hours". Nothing in the suite saw it,
   because every browser in the suite kept the server's own time, and it was
   out of sight in the tray until new photos were moved to where they can be
   seen. The tutorial film, which does keep Tashkent time, showed it on the
   first re-shoot. */
const finish = { ms: 0 };
async function slowFinish(page) {
  await page.route('**/photos/*/complete', async (route) => {
    if (finish.ms) await new Promise((r) => setTimeout(r, finish.ms));
    await route.continue();
  });
}

(async () => {
  const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
  const errors = [];

  // --- a phone
  const PHONE = { w: 375, h: 667 };
  const phoneCtx = await browser.newContext({
    viewport: { width: PHONE.w, height: PHONE.h },
    isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    timezoneId: 'Asia/Tashkent',
  });
  const phone = await phoneCtx.newPage();
  const noise = watchPage(phone, errors);
  await slowUploads(phone);
  await slowFinish(phone);
  await phone.goto(BASE);
  await phone.waitForSelector('.btype:not([disabled])', { timeout: 20000 });
  await phone.click('.btype[data-btype="travel"]');
  await phone.waitForSelector('.tier:not([disabled])', { timeout: 15000 });
  await phone.click('.tier[data-tier="16"]');
  await phone.waitForSelector('#screen-editor.active, #design-step:not(.hidden)');
  if (await phone.isVisible('#design-step')) await phone.click('#design-skip');
  await phone.waitForSelector('#screen-editor.active', { timeout: 20000 });
  // The very first photos of a book. On a small phone the tray's window
  // holds the "Add photos" button, the count, and the top of one row.
  hold.ms = 1200;
  await phone.setInputFiles('#file-input', FIRST);
  await phone.waitForSelector('#tray-grid .ph-card.job', { timeout: 10000 });
  await settle(phone);
  console.log(`ON A ${PHONE.w}x${PHONE.h} PHONE — the first photos of a new book`);
  const first = await where(phone, 'job', PHONE);
  // At least half of the first card, and that half on the screen and not
  // under anything. Not the whole card: the tray's window on this phone is
  // one button, one line and the top of a row, and moving the row up to show
  // all of the card would scroll away the button it was just added with.
  check('they can be seen arriving',
    first.found && first.share >= 0.5 && first.shownOnScreen && first.shownHit,
    first.found ? `${Math.round(first.share * 100)}% of the first card showing; ${first.box}` : 'no card');
  const addBtn = await phone.evaluate(() => {
    const pane = document.getElementById('tray-photos').getBoundingClientRect();
    const r = document.getElementById('upload-zone').getBoundingClientRect();
    return { top: Math.round(r.top), bottom: Math.round(r.bottom),
             inPane: r.top >= pane.top - 0.75 && r.bottom <= pane.bottom + 0.75 };
  });
  check('…and the button they were added with has not been scrolled away',
    !!addBtn && addBtn.inPane, JSON.stringify(addBtn));
  hold.ms = 0;
  await idle(phone, FIRST.length);
  let count = await scenario(phone, PHONE, `ON A ${PHONE.w}x${PHONE.h} PHONE`, FIRST.length,
    [[1234, 987], [1111, 777]]);

  // --- a photo still on its way, on a phone that keeps Tashkent time
  console.log('\nWHILE A PHOTO IS STILL ON ITS WAY (this phone keeps Tashkent time)');
  const offset = await phone.evaluate(() => new Date().getTimezoneOffset());
  check('the phone is five hours ahead of the server', offset === -300, `${-offset / 60}h`);
  finish.ms = 4000;                       // two askings of the photo list go by
  await phone.setInputFiles('#file-input', await oddPhoto(phone, 1500, 1125, 'slow.jpg'));
  // The photo as the SERVER lists it — not the upload card, which is the
  // editor's own and never said "failed" for this.
  const pendingTile = () => {
    const tiles = [...document.querySelectorAll('#tray-grid .ph-card:not(.job)')];
    const tile = tiles.find((c) => !c.querySelector('img'));
    if (!tile) return null;
    const badge = tile.querySelector('.badge.err');
    return { spinner: !!tile.querySelector('.spin'), failed: !!badge,
             says: badge ? badge.textContent.trim() : '' };
  };
  await phone.waitForFunction(pendingTile, undefined, { timeout: 10000 }).catch(() => {});
  const onItsWay = await phone.evaluate(pendingTile);
  check('a photo the server is still waiting for has a tile in the tray', !!onItsWay);
  check('…which says it is on its way, not that it failed',
    !!onItsWay && onItsWay.spinner && !onItsWay.failed,
    onItsWay ? (onItsWay.failed ? `a red badge: "${onItsWay.says}"` : 'a spinner') : '');
  // Still true a poll later: "stalled" is three minutes, and this is seconds.
  await phone.waitForTimeout(1700);
  const later = await phone.evaluate(pendingTile);
  check('…and still says so after the list has been asked for again',
    !later || (later.spinner && !later.failed), later && later.failed ? `"${later.says}"` : '');
  finish.ms = 0;
  count += 1;
  await idle(phone, count);

  // --- the same book on a laptop
  const state = await phoneCtx.storageState();
  await phoneCtx.close();
  const DESK = { w: 1366, h: 768 };
  const deskCtx = await browser.newContext({
    viewport: { width: DESK.w, height: DESK.h }, storageState: state,
  });
  const desk = await deskCtx.newPage();
  noise.push(...watchPage(desk, errors));
  await slowUploads(desk);
  await desk.goto(BASE);
  await desk.waitForSelector('#btn-resume', { state: 'visible', timeout: 20000 });
  await desk.click('#btn-resume');
  await desk.waitForSelector('#screen-editor.active', { timeout: 20000 });
  await idle(desk, count);
  count = await scenario(desk, DESK, `ON A ${DESK.w}x${DESK.h} LAPTOP`, count,
    [[1320, 990], [1040, 780]]);
  await deskCtx.close();

  console.log('\nerrors:', errors.length ? errors : 'none');
  if (noise.length) console.log(`ignored ${noise.length} resource-load line(s) — see checks/_watch.js`);
  await browser.close();
  if (errors.length || failed) {
    console.error(`UPLOAD SHOW CHECK FAILED (${failed} checks)`);
    process.exit(1);
  }
  console.log('UPLOAD SHOW CHECK PASSED');
})().catch((e) => { console.error('FAILED', e); process.exit(1); });
