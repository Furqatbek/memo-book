/* Film 2 — how to work in the editor.
 *
 *   node record.js editor       ->  out/editor/        (then: assemble.py editor)
 *
 * One page of a finished book, and the things people ask how to do to one:
 * change its layout, put a photo in an empty place, take a photo off, upload
 * a new one, add a sticker. Under a minute, one sentence each.
 *
 * WHAT THE CAMERA DOES NOT SEE. The book is made before it starts — type,
 * size, cover, 33 uploads, auto-place — because that is the other film. Then
 * the film opens on its card, and CUTS into the book (Tape.cut): reopening
 * the editor and walking to page 20 is nobody's idea of a tutorial. Both are
 * listed in README.md, and assemble.py prints the cut with how long it hid.
 *
 * WHY THE PAGE ENDS UP AS IT DOES. Every step is the real control doing its
 * real thing to the same page, so each one inherits what the last one left:
 *
 *     page 20 to begin with      [ waterfall ]
 *     layout: two rows           [ waterfall | +      ]
 *     a photo from the tray      [ waterfall | stream ]
 *     the first one taken off    [ stream    | +      ]   (the editor closes the gap)
 *     a new upload, placed       [ stream    | valley ]
 *     a sticker, dragged         [ stream ♥  | valley ]
 *
 * Only the scenes live here. The camera, the finger and the clock they keep
 * time by are record.js, and are the same for every film.
 */
const fs = require('fs');

/* The page the film is about. A left-hand page: the layout menu drops from the
   right of the toolbar, so it covers the facing page and leaves this one in
   view. And a spread of two full-page photographs to begin with, so that
   "change the layout" has somewhere obvious to go. */
const PAGE = 20;

module.exports = {
  output: 'rspixel-editor-uz.mp4',
  cards: {
    intro: { address: 'rspixel.uz', typed: true,
      headline: 'Kitobni qanday tahrirlash mumkin?',
      sub: 'Maket, rasmlar va stikerlar — bir daqiqada.' },
    outro: { address: 'rspixel.uz', typed: true,
      headline: 'Kitobingizni bugun boshlang',
      sub: 'Chop etamiz va eshigingizgacha yetkazamiz.' },
  },

  needs({ PHOTOS, PHOTO_DIR, EXTRA }) {
    // Not "at least": auto-place has to fill the book exactly and leave one
    // photograph over, and the film is choreographed around which one.
    if (PHOTOS.length !== 32) {
      throw new Error(`this film's book has 32 pages and needs 32 photos; ${PHOTO_DIR} has ${PHOTOS.length} — run photos.py`);
    }
    for (const use of ['spare', 'new']) {
      if (!EXTRA[use] || !fs.existsSync(EXTRA[use])) {
        throw new Error(`no '${use}' photograph in ${PHOTO_DIR}/extra — run photos.py`);
      }
    }
  },

  async shoot({ page, tape, BASE, PHOTOS, EXTRA, COVER, sleep, begin, at, say,
    tap, tapAt, drag, pulse, openOnCard, closeOnCard }) {
    const strip = page.locator('#filmstrip .film-item');   // 0 is the cover, n is page n
    const cards = page.locator('#tray-grid .ph-card');
    const onPage = (n) => page.waitForFunction(
      (k) => document.querySelectorAll('#page-canvas .placement').length === k, n, { timeout: 10000 });
    /* `n` photographs in the tray, every one finished processing. */
    const inTray = async (n) => {
      await page.waitForFunction((k) => document.getElementById('tray-count').textContent.trim().startsWith(`${k} `),
        n, { timeout: 240000 });
      await page.waitForFunction(() => !document.querySelector('#tray-grid .spin'), undefined, { timeout: 240000 });
    };
    /* Every picture that is on the screen has arrived. (Not every picture in
       the document: the ones scrolled out of sight are not fetched until they
       are wanted, and would be waited for for ever.) */
    const painted = () => page.waitForFunction(() => [...document.images].every((i) => {
      const r = i.getBoundingClientRect();
      const seen = r.width > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
      return !seen || (i.complete && i.naturalWidth > 0);
    }), undefined, { timeout: 30000 });
    /* Which tray cards are on a page, in tray order. */
    const placed = () => cards.evaluateAll((els) => els.map((c) => !!c.querySelector('.badge.ok')));

    // ---- before the camera: a finished book, with one photograph to spare ----
    await page.goto(`${BASE}/uz/`);
    await page.goto(`${BASE}/editor/`);
    await page.waitForSelector('.btype:not([disabled])', { timeout: 20000 });
    await page.locator('.btype[data-btype="travel"]').tap();
    await page.waitForSelector('.tier:not([disabled])', { timeout: 15000 });
    await page.locator('.tier[data-tier="16"]').tap();
    await page.waitForSelector('#design-step:not(.hidden)', { timeout: 20000 });
    await page.locator(`.design-card[data-design="${COVER}"]`).tap();
    await page.waitForSelector('#screen-editor.active', { timeout: 25000 });
    await page.waitForFunction(() => document.querySelectorAll('#filmstrip .film-item').length > 2);
    await strip.nth(2).tap();
    /* The spare goes in first and by itself, and that is two things at once.
       The tray lists photographs in the order they were uploaded, so it is the
       first card — where a thumb goes for "one of the pictures below". And it
       is dated after every photograph in the album (photos.py), so auto-place,
       which fills a book oldest first and stops when the pages run out, leaves
       exactly this one in the tray. */
    await page.setInputFiles('#file-input', [EXTRA.spare]);
    await inTray(1);
    await page.setInputFiles('#file-input', PHOTOS);
    await inTray(1 + PHOTOS.length);
    await page.locator('#btn-autofill').tap();
    await page.waitForFunction(() => document.getElementById('save-state').classList.contains('saved'),
      undefined, { timeout: 30000 });
    console.log(`  the book is made: ${PHOTOS.length} pages filled, 1 photo to spare`);

    // ---- 1. the card ----
    await openOnCard();
    let L = await begin('E01', 500);
    say('1 intro card');
    await at(L.duration_ms + 250);

    // ---- into the book ----
    await tape.cut(async () => {
      await page.goto(`${BASE}/editor/`);
      await page.waitForSelector('#resume-card:not(.hidden)', { timeout: 15000 });
      await page.locator('#btn-resume').tap();
      await page.waitForSelector('#screen-editor.active', { timeout: 25000 });
      await page.waitForFunction((n) => document.querySelectorAll('#filmstrip .film-item img').length >= n,
        PHOTOS.length, { timeout: 30000 });
      await strip.nth(PAGE).tap();
      await onPage(1);
      await painted();
      // The film is choreographed around this exact state. If the editor ever
      // orders its tray or fills its pages differently, stop here, loudly,
      // rather than film a finger confidently tapping the wrong photograph.
      const state = await placed();
      if (state.length !== 1 + PHOTOS.length || state[0] || !state.slice(1).every(Boolean)) {
        throw new Error(`expected the spare photo first in the tray and the only one not on a page; got ${
          state.map((p) => (p ? '✓' : '·')).join('')}`);
      }
      await sleep(900);   // the page strip finishes sliding to page 20
      await painted();
    });

    // ---- 2. a different layout ----
    L = await begin('E02', 650);
    say('2 layout');
    const layout = page.locator('#btn-layout');
    await at(L.words.maket - 80);
    await pulse(page, layout, 880);
    await at(L.words.bosing - 150);
    await tap(page, layout, { label: 'Maket', within: ['E02', 'bosing', 'va'] });
    const twoRows = page.locator('.layout-pop .lay-item[aria-label="two-v"]');
    await twoRows.waitFor({ state: 'visible', timeout: 5000 });
    await at(L.words.yoqqanini - 40);
    await pulse(page, twoRows, 560);
    await at(L.words.tanlang - 200);
    await tap(page, twoRows, { label: 'two rows', within: ['E02', 'tanlang', 'end'] });
    const empty = page.locator('#page-canvas .slot-empty');
    await empty.waitFor({ state: 'visible', timeout: 5000 });
    await at(L.duration_ms + 250);

    // ---- 3. a photo into the empty place ----
    L = await begin('E03', 350);
    say('3 a photo in');
    await at(L.words["bo'sh"]);
    await pulse(page, empty, 1150);
    await at(L.words.pastdagi - 60);
    await pulse(page, cards.first(), 1000);
    await at(L.words.bosing - 150);
    await tap(page, cards.first(), { label: 'a photo below', within: ['E03', 'birini', 'end'] });
    await onPage(2);
    await at(L.duration_ms + 350);

    // ---- 4. a photo off the page ----
    L = await begin('E04', 350);
    say('4 a photo out');
    await at(L.words.uni - 240);
    await tap(page, page.locator('#page-canvas .placement').first(), { label: 'the photo', within: ['E04', 'avval', "so'ng"] });
    const remove = page.locator('#sel-toolbar .danger');
    await remove.waitFor({ state: 'visible', timeout: 5000 });
    await at(L.words.olib2 - 60);
    await pulse(page, remove, 900);
    await at(L.words.bosing - 150);
    await tap(page, remove, { label: 'Olib tashlash', within: ['E04', 'tugmasini', 'end'] });
    await onPage(1);
    await at(L.duration_ms + 350);

    // ---- 5. a new photo ----
    L = await begin('E05', 350);
    say('5 a new photo');
    const upload = page.locator('#upload-zone');
    await at(L.words.rasm2 - 80);
    await pulse(page, upload, 1000);
    await at(L.words.bosing - 150);
    // The tap opens the phone's photo picker, which is the phone's and not ours
    // to film; the photo is handed over where the picker would hand it.
    const picker = page.waitForEvent('filechooser');
    await tap(page, upload, { label: 'Rasm qoʻshish', within: ['E05', 'tugmasini', 'u'] });
    await (await picker).setFiles([EXTRA.new]);
    await tape.hurry(Number(process.env.TUT_UPLOAD_SPEED || 2), () => inTray(2 + PHOTOS.length));
    {
      // Last in the tray, and not on a page: that is the one just uploaded.
      const state = await placed();
      if (state.length !== 2 + PHOTOS.length || state[state.length - 1]) {
        throw new Error(`expected the new photo last in the tray and unplaced; got ${state.map((p) => (p ? '✓' : '·')).join('')}`);
      }
    }
    /* "It appears at the end of the list" — and the editor has already gone
       there: starting an upload scrolls the tray down to the card that is
       about to become the photo. The first cut of this film had to do that
       itself, with a finger drawn on the tray, because the card was shown at
       the front of the list and the photo arrived, out of sight, at the back.
       If this ever fails, that is what has come back — and
       checks/uploadshow.js will be failing with it. */
    const shown = await cards.last().evaluate((card) => {
      const pane = document.getElementById('tray-photos').getBoundingClientRect();
      const b = card.getBoundingClientRect();
      return b.top >= pane.top - 1 && b.bottom <= pane.bottom + 1;
    });
    if (!shown) throw new Error('the new photo is in the tray but not on screen: the editor did not scroll to it');
    await painted();
    await at(L.duration_ms + 150);
    await pulse(page, cards.last(), 700);
    await tape.rest(450);
    await tap(page, cards.last(), { label: 'the new photo' });
    await onPage(2);
    await tape.rest(750);

    // ---- 6. a sticker ----
    L = await begin('E06', 350);
    say('6 a sticker');
    const stickers = page.locator('#tab-stickers');
    await at(L.words.stikerlar - 60);
    await pulse(page, stickers, 900);
    await at(L.words.oching - 150);
    await tap(page, stickers, { label: 'Stikerlar', within: ['E06', 'oching', 'keraklisini'] });
    const hearts = page.locator('#sp-tabs .sp-tab').nth(3);   // flags, maps, travel, hearts, …
    await hearts.waitFor({ state: 'visible', timeout: 5000 });
    await at(L.words.keraklisini - 100);
    await tap(page, hearts, { settle: 200, label: 'hearts', within: ['E06', 'keraklisini', 'tanlang'] });
    /* A red heart, and not the aeroplane a travel book might suggest, because
       of how small a sticker is on a phone: 24 mm of page is 31 pixels of
       this screen. The grey-and-white ones are there on the photograph and
       cannot be found on the film. */
    const heart = page.locator('#sp-grid .sp-item:has(img[alt="heart"])');
    await heart.waitFor({ state: 'visible', timeout: 5000 });
    await at(L.words.tanlang + 100);
    await tap(page, heart, { settle: 200, label: 'the heart', within: ['E06', 'tanlang', 'va'] });
    await page.waitForSelector('#page-canvas .sticker.sel', { timeout: 5000 });
    await at(L.words["barmog'ingiz"] - 240);
    // Asked for now and not when it appeared, so that it is where the finger
    // will find it. (Selecting it used to open a second row of tools and push
    // the page — sticker and all — down the screen; the tools now share one
    // row and the page stays put, but "measure late" costs nothing.)
    const [from, sheet] = await page.evaluate(() => [document.querySelector('#page-canvas .sticker.sel'),
      document.getElementById('page-canvas')].map((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    }));
    /* Held by its middle — which is also well clear of the two handles a
       selected sticker grows, one at a corner and one beyond an edge, that
       resize and turn it rather than move it. */
    const grip = { x: from.x + from.w / 2, y: from.y + from.h / 2 };
    const drop = { x: sheet.x + sheet.w * 0.78, y: sheet.y + sheet.h * 0.15 };
    await drag(page, grip, drop, 1000, { label: 'the sticker', within: ['E06', "barmog'ingiz", 'suring'] });
    await at(L.duration_ms + 200);
    // A tap on the empty table around the page lets go of the sticker, and
    // the page is seen as it will print: no outline, no handles.
    const table = await page.locator('.canvas-wrap').boundingBox();
    await tapAt(page, table.x + table.width / 2, table.y + 14, { settle: 200 });
    await page.waitForSelector('#page-canvas .sticker.sel', { state: 'detached', timeout: 5000 });
    await tape.rest(350);

    // ---- 7. and the rest ----
    /* Text is named and not shown. When this was first filmed that was a
       fact about the product: a new text box was 14 pt in near-black, six
       pixels high on this screen and unreadable on a photograph. It is now a
       fact about the narration: text is typed in a field at the top of the
       page, in white where it lands on a photo (checks/phonetext.js), and
       could be shown — but the line that names it is one sentence long, and
       showing it means a new line recorded, not a longer hold on this one. */
    L = await begin('E07', 300);
    say('7 text, and done');
    await at(L.words.matn - 60);
    await pulse(page, page.locator('#btn-add-text'), 1000);
    await at(L.words["ko'rish"] - 60);
    await pulse(page, page.locator('#btn-preview'), 1250);
    await at(L.duration_ms + 250);

    // ---- 8. the address ----
    await closeOnCard('L10');
  },
};
