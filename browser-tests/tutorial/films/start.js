/* Film 1 — how to reach rspixel.uz and start a photo book.
 *
 *   node record.js start        ->  out/start/         (then: assemble.py start)
 *
 * From a blank browser to a finished preview: the address, the site, the three
 * start screens (what kind of book, how big, which cover), the photos going
 * in, auto-place, a look through the pages, the preview.
 *
 * Only the scenes live here. The camera, the finger and the clock they keep
 * time by are record.js, and are the same for every film.
 */
module.exports = {
  output: 'rspixel-tutorial-uz.mp4',
  cards: {
    intro: { address: 'rspixel.uz', typed: false,
      headline: 'Fotokitobni qanday yaratish mumkin?',
      sub: 'Suratlaringizdan — qattiq muqovali haqiqiy kitob.' },
    outro: { address: 'rspixel.uz', typed: true,
      headline: 'Kitobingizni bugun boshlang',
      sub: 'Chop etamiz va eshigingizgacha yetkazamiz.' },
  },

  needs({ PHOTOS, PHOTO_DIR }) {
    if (PHOTOS.length < 8) throw new Error(`only ${PHOTOS.length} photos in ${PHOTO_DIR} — run photos.py`);
  },

  async shoot({ page, tape, BASE, PHOTOS, COVER, SLOW, begin, at, leftOf, say,
    tap, pulse, scroll, scrollTopFor, openOnCard, closeOnCard }) {
    // ---- 1. the address ----
    await openOnCard();
    let L = await begin('L01', 500);
    say('1 intro card');
    await at(L.words.brauzeringizda + 120);
    // Typed so that the address finishes as the voice finishes saying it.
    await page.evaluate(([t, ms]) => window.typeAddress(t, ms), ['rspixel.uz', L.words.saytini - L.words.brauzeringizda - 260]);
    await at(L.words.oching - 60);
    await tap(page, page.locator('#go'), { label: 'go', within: ['L01', 'oching', 'end'], act: async () => { await page.goto(`${BASE}/uz/`); } });
    await page.waitForLoadState('load');
    await at(L.duration_ms + 250);

    // ---- 2. the site ----
    L = await begin('L02', 520);
    say('2 landing');
    scroll(page, null, 330, 900);                       // a glance down the page…
    await at(L.words.kitob - 80);
    await pulse(page, page.locator('a.header-cta'), 1050);
    await at(L.words.bosing - 150);
    await tap(page, page.locator('a.header-cta'), { label: 'Kitob yaratish', within: ['L02', 'bosing', 'end'] });
    await page.waitForSelector('.btype:not([disabled])', { timeout: 20000 });
    await at(L.duration_ms + 200);

    /* Scenes 3 to 5 are the three start screens, and they are recorded slowly
       and played back at speed — see Tape.slowly for why, and for what that
       does and does not change. It ends the moment the cover is tapped: what
       follows is the app making a book, which takes as long as it takes. */
    await tape.slowly(SLOW, async () => {
      // ---- 3. what kind of book ----
      L = await begin('L03', 520);
      say('3 type');
      await at(L.words.sayohat - 320);
      await tap(page, page.locator('.btype[data-btype="travel"]'), { label: 'Sayohat kitobi', within: ['L03', 'masalan', 'end'] });
      await page.waitForSelector('.tier:not([disabled])', { timeout: 15000 });
      await at(L.duration_ms + 150);

      // ---- 4. how big ----
      L = await begin('L04', 420);
      say('4 size');
      scroll(page, '.start-body', await scrollTopFor(page, '.start-body', '#tier-grid', 0.52), 800);
      await at(L.words.eng + 150);
      await pulse(page, page.locator('.tier[data-tier="16"]'), L.words.degani_end - L.words.eng);
      await at(L.words.hajmni + 900);
      await tap(page, page.locator('.tier[data-tier="16"]'), { label: '16 varaq', within: ['L04', 'hajmni', 'end'] });
      await page.waitForSelector('#design-step:not(.hidden)', { timeout: 20000 });
      await page.waitForFunction(() => document.querySelectorAll('#design-grid img').length > 3);
      await at(L.duration_ms + 150);

      // ---- 5. the cover ----
      L = await begin('L05', 480);
      say('5 cover');
      // Stop with the button low on the screen and the last covers still above
      // it — not at the very bottom of the page, which is three cards further on
      // and about something else.
      const galleryEnd = await scrollTopFor(page, '.start-body', '#design-skip', 0.74);
      await at(L.words.tayyor - 500);
      // Down through the whole gallery while "choose one of the ready designs"…
      await scroll(page, '.start-body', galleryEnd, L.words.yoki - L.words.tayyor + 700);
      // …to the button the second half of the sentence is about.
      await pulse(page, page.locator('#design-skip'), 1250);
      await at(L.duration_ms + 150);
      const coverSel = `.design-card[data-design="${COVER}"]`;
      await scroll(page, '.start-body', await scrollTopFor(page, '.start-body', coverSel, 0.46), 1100);
      await tape.rest(260);
      await tap(page, page.locator(coverSel), { settle: 320, label: 'cover' });
    });
    await page.waitForSelector('#screen-editor.active', { timeout: 25000 });
    await page.waitForFunction(() => document.querySelectorAll('#filmstrip .film-item').length > 2);
    const film = page.locator('#filmstrip .film-item');   // 0 is the cover, n is page n
    /* The chosen cover gets a moment to be looked at, in silence — and then the
       book is opened to its first spread before anything is uploaded.

       Two reasons, and the second is not flattering. The good one: when
       auto-place runs, the viewer is watching empty pages fill rather than a
       cover that does not change. The other: on a phone the cover view is where
       the editor's layout is wrong — the page is sized from a fixed guess at
       how tall the toolbars are (`100dvh - 430px`), the toolbars have outgrown
       the guess, and the page overlaps the row of tools above it and the page
       strip below. Spreads are narrow enough not to. So the film spends under a
       second on the one view that shows it. That is choreography around a bug,
       not a fix for it; when the editor is fixed this pause can be as long as
       it likes. */
    await tape.rest(900);
    await tap(page, film.nth(2), { settle: 220, label: 'page 2' });
    await tape.rest(350);

    // ---- 6. photos in ----
    L = await begin('L06', 450);
    say('6 upload');
    await at(L.words.tugmasini - 120);
    // The tap opens the phone's photo picker, which is the phone's and not ours
    // to film; the photos are handed over where the picker would hand them.
    const picker = page.waitForEvent('filechooser');
    await tap(page, page.locator('#upload-zone'), { label: 'Rasm qoʻshish', within: ['L06', 'tugmasini', 'suratlaringizni'] });
    await (await picker).setFiles(PHOTOS);
    await tape.hurry(Number(process.env.TUT_UPLOAD_SPEED || 2), async () => {
      await page.waitForFunction((n) => document.getElementById('tray-count').textContent.trim().startsWith(`${n} `),
        PHOTOS.length, { timeout: 240000 });
      // …and every one of them finished processing, not merely listed.
      await page.waitForFunction(() => !document.querySelector('#tray-grid .spin'), undefined, { timeout: 240000 });
    });
    say(`   ${PHOTOS.length} photos in the tray`);
    await at(L.duration_ms + 350);

    // ---- 7. onto the pages ----
    L = await begin('L07', 350);
    say('7 auto-place');
    await at(L.words.avtojoylash + 60);
    await pulse(page, page.locator('#btn-autofill'), 900);
    await at(L.words.bosing - 140);
    await tap(page, page.locator('#btn-autofill'), { label: 'Avto-joylash', within: ['L07', 'bosing', 'va'] });
    await at(L.duration_ms + 250);

    // ---- 8. through the book ----
    L = await begin('L08', 300);
    say('8 pages');
    await at(120);
    await tap(page, film.nth(4), { settle: 200 });
    await at(1250);
    await tap(page, film.nth(6), { settle: 200 });
    await at(L.words.maketni - 60);
    await pulse(page, page.locator('#btn-layout'), 1050);
    await at(L.words.matn - 60);
    await pulse(page, page.locator('#btn-add-text'), 800);
    await at(L.words.stiker - 60);
    await pulse(page, page.locator('#tab-stickers'), 850);
    await at(L.duration_ms + 150);
    await tap(page, film.nth(8), { settle: 200 });
    await tape.rest(900);

    // ---- 9. look, then order ----
    L = await begin('L09', 300);
    say('9 preview');
    await at(L.words["ko'rish"] - 40);
    await pulse(page, page.locator('#btn-preview'), 950);
    await at(L.words.bosing - 140);
    await tap(page, page.locator('#btn-preview'), { label: 'Koʻrish va buyurtma', within: ['L09', 'bosing', 'biz'] });
    await page.waitForSelector('#screen-preview.active', { timeout: 30000 });
    await tape.hurry(Number(process.env.TUT_RENDER_SPEED || 3), async () => {
      await page.waitForFunction(() => document.querySelectorAll('#pv-grid .pv-page img').length > 3,
        undefined, { timeout: 180000 });
      await page.waitForFunction(() => [...document.querySelectorAll('#pv-grid .pv-page img')].slice(0, 4)
        .every((i) => i.complete && i.naturalWidth > 0), undefined, { timeout: 60000 });
    });
    await tape.rest(450);
    // Down the finished pages for as long as the sentence about printing them lasts.
    await scroll(page, '.pv-body', 1500, Math.max(2600, leftOf(L)));
    await at(L.duration_ms + 150);

    // ---- 10. the address again ----
    await closeOnCard('L10');
  },
};
