/* Words on a page can be typed on a phone, and are one line everywhere.
 *
 * TWO THINGS WENT WRONG, in the same text box.
 *
 * 1. On a phone it could not be read while it was being typed. The page is
 *    drawn at the size it prints, so 14pt on a page shown 176px wide is
 *    letters under 6px tall, in near-black, at the foot of the page — which
 *    is the dark half of the photograph and, once the keyboard is up, under
 *    the keyboard.
 *
 * 2. Enter put a line break in it. Nothing downstream can draw one: the
 *    preview refused the whole book ("Preview failed — try again", and so no
 *    order), and the print file would have shown one line with an empty box
 *    where the break was.
 *
 * So on a small screen the words are typed in a field at the top of the
 * page's area, at 16px, and the page shows them arriving; new text is white
 * over a photograph and dark on paper; and a line break is a space wherever
 * it comes from. Enter means "done".
 *
 * On a 375x667 phone this checks that:
 *   - "+ Text" opens a field that has the focus, is on screen, is in the
 *     upper half (above any keyboard) and is set in type of 16px or more;
 *   - opening it does not move or resize the page;
 *   - what is typed appears on the page, in white over a photo and in dark
 *     ink on an empty page;
 *   - Enter closes the field, adds no line break, and leaves the text
 *     selected so it can be styled;
 *   - tapping the text again brings the field back, caret after the last
 *     word; the tick in the tool row puts it away and lets go;
 *   - selecting something else closes the field instead of leaving it
 *     typing into a box that is no longer selected;
 *   - a pasted line break is not stored;
 *   - words typed AFTER the book has saved itself are saved too. (The first
 *     version of the field kept hold of the text box it opened on; a save
 *     swaps the whole layout for the server's copy, and from then on the
 *     field typed into a box that was no longer in the book — the words
 *     showed in the field and vanished from the page a second later.)
 *   - a save refused because the book changed somewhere else loses nothing
 *     that is in the field, whether the typing then stops or goes on;
 *   - double-tapping the page opens the field and it STAYS open — in the
 *     middle of the page and at its edge — and one tap on bare paper puts
 *     it away. (It used to open and shut within the one tap.)
 * Every tap in the phone half is a finger, not a mouse: see `tap`.
 * On a laptop, with the same book:
 *   - the phone's words are there (they were saved);
 *   - there is no field: text is typed on the page as it always was;
 *   - Enter ends typing and leaves no line break, and nor does a paste;
 *   - beside a photo set to "fit", on the bare page its place leaves, new
 *     text is dark, and on the picture itself it is white (the ink goes by
 *     where the picture is drawn, not by the place it was given);
 *   - and the preview draws — which is the whole point of the second fault.
 *
 *   node checks/phonetext.js
 */
const { chromium } = require('playwright');
const path = require('path');
const { watchPage } = require('./_watch');

const BASE = 'http://127.0.0.1:8000/editor/';
const PHOTOS = Array.from({ length: 12 }, (_, i) =>
  path.join(__dirname, '..', 'fixtures', `photo${String(i).padStart(2, '0')}.jpg`));
const PHONE = { w: 375, h: 667 };
const WHITE = 'rgb(255, 255, 255)', DARK = 'rgb(26, 26, 26)';

let failed = 0;
function check(what, ok, detail) {
  console.log(`   ${ok ? 'ok  ' : 'FAIL'}  ${what}${detail ? `  ${detail}` : ''}`);
  if (!ok) failed++;
  return ok;
}

const settle = (page) => page.evaluate(() => new Promise((done) => {
  requestAnimationFrame(() => requestAnimationFrame(() => done()));
}));

async function goTo(page, index) {
  await page.evaluate((i) => {
    document.querySelector(`#filmstrip .film-item[data-page="${i}"]`).click();
  }, index);
  await settle(page);
}

/* A FINGER: touch events, and after them the mouse events a browser makes up
   for the sake of pages that only know about mice. That made-up mouse press
   is where the tap that opened the typing field used to shut it again — and
   `click()`, which this used to be, is a mouse from the start and showed
   none of it. (The laptop half below clicks, because a laptop does.) */
async function tap(locator) {
  try { await locator.tap({ timeout: 4000 }); return true; } catch (e) { return false; }
}

/* The next save to go and come back. Asked for BEFORE the typing that causes
   it, or a fast one is missed. Resolves to false if none goes: a save that
   never happens is a finding for the assertion after it, not a crash. */
const nextSave = (page) => page.waitForResponse((r) => r.request().method() === 'PATCH'
  && /\/layout$/.test(new URL(r.url()).pathname), { timeout: 12000 }).then(() => true, () => false);
/* The editor fetching the whole book again, which is what it does when a
   save is refused because the book has changed somewhere else. */
const nextFetch = (page) => page.waitForResponse((r) => r.request().method() === 'GET'
  && /\/api\/v1\/books\/[^/]+$/.test(new URL(r.url()).pathname), { timeout: 12000 }).then(() => true, () => false);

/* What the SERVER holds for a page's text — the book that would be printed,
   not what the screen is showing. */
const stored = (page, index) => page.evaluate(async (i) => {
  const c = JSON.parse(localStorage.getItem('mb-book'));
  const r = await fetch(`/api/v1/books/${c.book_id}`, { headers: { 'X-Edit-Token': c.edit_token } });
  return (await r.json()).layout.pages[i].texts.map((t) => t.content);
}, index);

/* The same book saved from somewhere else — another tab, a second phone —
   so that the editor's next save is refused as out of date. It changes a
   page this check never looks at. */
const elsewhere = (page) => page.evaluate(async () => {
  const c = JSON.parse(localStorage.getItem('mb-book'));
  const auth = { 'X-Edit-Token': c.edit_token };
  const b = await (await fetch(`/api/v1/books/${c.book_id}`, { headers: auth })).json();
  const p = b.layout.pages[9];
  p.bg_color = p.bg_color === '#fff8e7' ? '#f3f8ff' : '#fff8e7';
  const r = await fetch(`/api/v1/books/${c.book_id}/layout`, {
    method: 'PATCH',
    headers: { ...auth, 'If-Match': String(b.layout_version), 'Content-Type': 'application/json' },
    body: JSON.stringify(b.layout),
  });
  if (!r.ok) throw new Error(`the change from elsewhere was refused: ${r.status}`);
});

/* Everything about the typing field and the text on the page, at once. */
const look = (page, screen) => page.evaluate((screen) => {
  // An editor with no typing field at all is a failed check, not a crash.
  const field = document.getElementById('type-field') || document.createElement('input');
  const bar = document.getElementById('type-bar') || field;
  const b = field.getBoundingClientRect();
  const shown = bar.getClientRects().length > 0 && b.width > 0;
  const hit = shown ? document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2) : null;
  const boxes = [...document.querySelectorAll('#page-canvas .textbox')];
  const box = boxes.find((x) => x.classList.contains('sel')) || boxes[boxes.length - 1] || null;
  const content = box ? box.querySelector('.textbox-content') : null;
  const pg = document.getElementById('page-canvas').getBoundingClientRect();
  const active = document.activeElement;
  return {
    shown,
    focused: active === field,
    onScreen: shown && b.left >= -0.75 && b.right <= screen.w + 0.75
      && b.top >= -0.75 && b.bottom <= screen.h + 0.75,
    reachable: !!hit && (hit === field || field.contains(hit)),
    bottom: Math.round(b.bottom),
    fontPx: parseFloat(getComputedStyle(field).fontSize),
    value: field.value,
    caret: [field.selectionStart, field.selectionEnd],
    page: [pg.left, pg.top, pg.width, pg.height].map((n) => Math.round(n * 10) / 10).join(','),
    boxes: boxes.length,
    text: content ? content.textContent : null,
    inner: content ? content.innerText : null,
    html: content ? content.innerHTML : null,
    editable: content ? content.getAttribute('contenteditable') : null,
    ink: box ? getComputedStyle(box).color : null,
    typingOnPage: !!active && !!active.closest && !!active.closest('.textbox-content'),
    selected: !document.getElementById('sel-toolbar').classList.contains('hidden'),
    removeBtn: !!document.querySelector('#sel-toolbar .btn.danger'),
    textTools: !!document.querySelector('#sel-toolbar select'),
    addText: (() => {
      const el = document.getElementById('btn-add-text');
      return !!el && el.getClientRects().length > 0;
    })(),
  };
}, screen);

const saved = (page) => page.waitForFunction(
  () => document.getElementById('save-state').classList.contains('saved'),
  undefined, { timeout: 30000 });

const noBreak = (s) => typeof s === 'string' && !/[\r\n\u2028\u2029]/.test(s);

(async () => {
  const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
  const errors = [];

  // ------------------------------------------------------------ a phone
  const phoneCtx = await browser.newContext({
    viewport: { width: PHONE.w, height: PHONE.h },
    isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await phoneCtx.newPage();
  const noise = watchPage(page, errors);
  await page.goto(BASE);
  await page.waitForSelector('.btype:not([disabled])', { timeout: 20000 });
  await page.click('.btype[data-btype="travel"]');
  await page.waitForSelector('.tier:not([disabled])', { timeout: 15000 });
  await page.click('.tier[data-tier="16"]');
  await page.waitForSelector('#screen-editor.active, #design-step:not(.hidden)');
  if (await page.isVisible('#design-step')) await page.click('#design-skip');
  await page.waitForSelector('#screen-editor.active', { timeout: 20000 });
  await page.setInputFiles('#file-input', PHOTOS);
  await page.waitForFunction((n) =>
    document.getElementById('tray-count').textContent.trim().startsWith(`${n} `)
    && !document.querySelector('#tray-grid .spin'), PHOTOS.length, { timeout: 180000 });
  await page.evaluate(() => document.getElementById('btn-autofill').click());
  await saved(page);

  console.log(`ON A ${PHONE.w}x${PHONE.h} PHONE`);
  await goTo(page, 1);                       // pages 2-3: a photo edge to edge
  const before = await look(page, PHONE);
  check('"+ Text" can be tapped', await tap(page.locator('#btn-add-text')));
  await settle(page);
  let s = await look(page, PHONE);
  check('a typing field opens', s.shown && s.reachable, s.shown ? '' : 'nothing appeared');
  check('…with the focus, so the keyboard comes up on it', s.focused);
  check('…wholly on screen', s.onScreen);
  check('…in the upper half of the screen, clear of a keyboard',
    s.shown && s.bottom <= PHONE.h / 2, `its foot is at ${s.bottom}px of ${PHONE.h}`);
  check('…in type big enough to read, and to stop iOS zooming the page (16px)',
    s.fontPx >= 16, `${s.fontPx}px`);
  check('opening it did not move or resize the page', s.page === before.page,
    `${before.page} -> ${s.page}`);
  check('the box on the page is not what is typed into', s.editable === 'false',
    `contenteditable="${s.editable}"`);
  check('new text over a photograph is white', s.ink === WHITE, s.ink);

  // Typed in two halves with a pause between them, as people type. In the
  // pause the book saves itself and takes the server's copy of the layout in
  // exchange for its own — and the field has to go on typing into THAT one.
  let went = nextSave(page);
  await page.keyboard.type('Samarqand,');
  await went;
  await saved(page);
  await settle(page);
  went = nextSave(page);
  await page.keyboard.type(' 2024');
  await settle(page);
  s = await look(page, PHONE);
  check('what is typed is in the field', s.value === 'Samarqand, 2024', JSON.stringify(s.value));
  check('…and on the page', s.text === 'Samarqand, 2024', JSON.stringify(s.text));
  await went;
  await saved(page);
  await settle(page);
  s = await look(page, PHONE);
  let kept = await stored(page, 1);
  check('words typed after the book saved itself are still on the page a save later',
    s.shown && s.focused && s.text === 'Samarqand, 2024', JSON.stringify(s.text));
  check('…and are in the saved book', kept.length === 1 && kept[0] === 'Samarqand, 2024',
    JSON.stringify(kept));

  await page.keyboard.press('Enter');
  await settle(page);
  s = await look(page, PHONE);
  check('Enter puts the field away', !s.shown && !s.focused);
  check('…adds no line break', s.text === 'Samarqand, 2024' && noBreak(s.inner),
    JSON.stringify(s.inner));
  check('…and leaves the text selected, with its tools in the row',
    s.selected && s.removeBtn && s.textTools);
  await saved(page);

  check('the text on the page can be tapped', await tap(page.locator('#page-canvas .textbox')));
  await settle(page);
  s = await look(page, PHONE);
  check('tapping it brings the field back with its words', s.shown && s.focused
    && s.value === 'Samarqand, 2024', JSON.stringify(s.value));
  check('…and the caret after the last of them', s.caret[0] === 15 && s.caret[1] === 15,
    `caret at ${s.caret.join('..')}`);
  await page.keyboard.type(' yil');
  await settle(page);
  s = await look(page, PHONE);
  check('more can be added', s.text === 'Samarqand, 2024 yil', JSON.stringify(s.text));
  await saved(page);

  console.log('WHILE THE SAME BOOK IS CHANGED SOMEWHERE ELSE');
  // The next save is refused as out of date and the editor fetches the book
  // again — whatever has the caret. The field is then holding a word the
  // fetched book has never seen.
  await elsewhere(page);
  let fetched = nextFetch(page);
  await page.keyboard.type(' A');
  await fetched;
  await saved(page);
  await settle(page);
  s = await look(page, PHONE);
  kept = await stored(page, 1);
  check('the field is still open with every word in it',
    s.shown && s.focused && s.value === 'Samarqand, 2024 yil A', JSON.stringify(s.value));
  check('(the refused save really was refused)', kept[0] === 'Samarqand, 2024 yil',
    JSON.stringify(kept));
  went = nextSave(page);
  await page.keyboard.press('Enter');
  await went;
  await saved(page);
  kept = await stored(page, 1);
  check('ending the typing puts the field\'s words into the book', kept[0] === 'Samarqand, 2024 yil A',
    JSON.stringify(kept));
  // And the same again, but going on typing instead of stopping.
  check('the text can be tapped once more', await tap(page.locator('#page-canvas .textbox')));
  await settle(page);
  await elsewhere(page);
  fetched = nextFetch(page);
  await page.keyboard.type('B');
  await fetched;
  await saved(page);
  await settle(page);
  went = nextSave(page);
  await page.keyboard.type('C');
  await went;
  await saved(page);
  s = await look(page, PHONE);
  kept = await stored(page, 1);
  check('the keystroke after a refused save goes into the book that was fetched',
    s.shown && s.focused && kept[0] === 'Samarqand, 2024 yil ABC', JSON.stringify(kept));

  // A paste with a line in it, the real way: the clipboard and the keys.
  await page.evaluate(() => navigator.clipboard.writeText(' —\nBuxoro\r\nXiva'));
  await page.keyboard.press('Control+V');
  await settle(page);
  s = await look(page, PHONE);
  check('a pasted line break is not stored', noBreak(s.text) && noBreak(s.value)
    && /Buxoro/.test(s.text || '') && /Xiva/.test(s.text || ''), JSON.stringify(s.text));
  check('…the words either side of it are kept apart', /Buxoro\s+Xiva/.test(s.text || ''),
    JSON.stringify(s.text));
  // Back to the words the laptop half looks for.
  await page.evaluate(() => {
    const f = document.getElementById('type-field');
    f.value = 'Samarqand, 2024 yil';
    f.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle(page);

  check('the tick in the tool row can be tapped', await tap(page.locator('.sel-done')));
  await settle(page);
  s = await look(page, PHONE);
  check('…it puts the field away and lets go of the text', !s.shown && !s.selected && s.addText);
  check('…and the words stay on the page', s.text === 'Samarqand, 2024 yil', JSON.stringify(s.text));
  await saved(page);

  // Something else selected while the field is open.
  check('the text can be tapped again', await tap(page.locator('#page-canvas .textbox')));
  await settle(page);
  s = await look(page, PHONE);
  const wasOpen = s.shown;
  // Mid-page: clear of the field at the top and the caption at the foot.
  const photo = await page.locator('#page-canvas .placement').first().boundingBox();
  await page.touchscreen.tap(photo.x + photo.width / 2, photo.y + photo.height * 0.55);
  await settle(page);
  s = await look(page, PHONE);
  check('selecting a photo instead closes the field', wasOpen && !s.shown && !s.focused,
    wasOpen ? '' : 'the field never opened');
  check('…and what is selected is the photo', s.selected && !s.textTools);
  await goTo(page, 1);

  // An empty page: paper, not a photograph.
  await goTo(page, 15);
  check('"+ Text" can be tapped on an empty page', await tap(page.locator('#btn-add-text')));
  await settle(page);
  await page.keyboard.type('Oq sahifa');
  await settle(page);
  s = await look(page, PHONE);
  check('new text on white paper is dark', s.ink === DARK && s.text === 'Oq sahifa',
    `${s.ink} ${JSON.stringify(s.text)}`);
  await page.keyboard.press('Enter');
  await settle(page);
  await saved(page);

  console.log('DOUBLE-TAPPING THE PAGE TO TYPE THERE');
  await goTo(page, 13);
  const sheet = await page.evaluate(() => {
    const r = document.getElementById('page-canvas').getBoundingClientRect();
    return { l: r.left, t: r.top, w: r.width, h: r.height,
             bare: !document.querySelector('#page-canvas .placement, #page-canvas .textbox') };
  });
  check('page 14 is bare paper', sheet.bare);
  const twice = async (x, y) => {
    await page.touchscreen.tap(x, y);
    await page.waitForTimeout(120);
    await page.touchscreen.tap(x, y);
    await settle(page);
    await page.waitForTimeout(200);          // every late event of the tap has landed
  };
  await twice(sheet.l + sheet.w / 2, sheet.t + sheet.h * 0.3);
  s = await look(page, PHONE);
  check('a double tap puts a text box there', s.boxes === 1, `${s.boxes} boxes`);
  check('…and the field is open, with the focus, once the tap is over', s.shown && s.focused,
    `shown ${s.shown}, focused ${s.focused}`);
  await page.keyboard.type('Shu yerda');
  await settle(page);
  s = await look(page, PHONE);
  check('…so what is typed next lands in it', s.text === 'Shu yerda', JSON.stringify(s.text));
  await page.keyboard.press('Enter');
  await settle(page);
  // At the very edge of the page the new box cannot be under the finger — it
  // is kept inside the margin — so the tap ends on bare paper, and a tap on
  // bare paper is what lets go of a selection.
  await twice(sheet.l + sheet.w * (2 / 154), sheet.t + sheet.h * 0.6);
  s = await look(page, PHONE);
  check('a double tap at the edge of the page opens the field too',
    s.boxes === 2 && s.shown && s.focused, `${s.boxes} boxes, shown ${s.shown}, focused ${s.focused}`);
  await page.keyboard.type('Chetda');
  await settle(page);
  s = await look(page, PHONE);
  check('…and takes what is typed', s.text === 'Chetda', JSON.stringify(s.text));
  // One tap on bare paper, clear of both boxes.
  await page.touchscreen.tap(sheet.l + sheet.w * 0.5, sheet.t + sheet.h * 0.9);
  await settle(page);
  await page.waitForTimeout(200);
  s = await look(page, PHONE);
  check('a tap on bare paper puts the field away and lets go of the text',
    !s.shown && !s.focused && !s.selected, `shown ${s.shown}, selected ${s.selected}`);
  await saved(page);
  kept = await stored(page, 13);
  check('both are in the saved book', kept.includes('Shu yerda') && kept.includes('Chetda'),
    JSON.stringify(kept));

  /* On an iPhone a tap does not take the caret out of a field unless it lands
     on another one: tap a button, or the bare page, and the field being typed
     in keeps the caret, keyboard and all. Chromium moves the caret on every
     tap, so these taps are made by hand — the events a tap sends, and nothing
     a browser would add. `target` is a selector or a point. */
  const tapKeepingCaret = (target) => page.evaluate((target) => {
    const el = typeof target === 'string' ? document.querySelector(target)
      : document.elementFromPoint(target[0], target[1]);
    const b = el.getBoundingClientRect();
    const [x, y] = typeof target === 'string' ? [b.left + b.width / 2, b.top + b.height / 2] : target;
    const at = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y };
    const touch = { ...at, pointerId: 7, pointerType: 'touch', isPrimary: true };
    el.dispatchEvent(new PointerEvent('pointerdown', touch));
    el.dispatchEvent(new PointerEvent('pointerup', touch));
    el.dispatchEvent(new MouseEvent('click', at));
  }, target);
  const boxOf = (words) => page.locator('#page-canvas .textbox', { hasText: words });

  console.log('WHERE A TAP DOES NOT TAKE THE CARET (AN IPHONE)');
  check('the first text can be tapped', await tap(boxOf('Shu yerda')));
  await settle(page);
  s = await look(page, PHONE);
  let open = s.shown && s.focused && s.value === 'Shu yerda';
  await tapKeepingCaret([sheet.l + sheet.w * 0.5, sheet.t + sheet.h * 0.9]);
  await settle(page);
  s = await look(page, PHONE);
  check('a tap on bare paper still puts the field away and lets go of the text',
    open && !s.shown && !s.focused && !s.selected,
    open ? `shown ${s.shown}, focused ${s.focused}, selected ${s.selected}` : 'the field never opened');

  // Leaving the page that way, straight after a save was refused: the word
  // typed since the last save is in the field and in nothing else.
  check('…and tapped again', await tap(boxOf('Shu yerda')));
  await settle(page);
  await elsewhere(page);
  fetched = nextFetch(page);
  await page.keyboard.type(' 1');
  await fetched;
  await saved(page);
  await settle(page);
  s = await look(page, PHONE);
  open = s.shown && s.focused && s.value === 'Shu yerda 1';
  went = nextSave(page);
  await tapKeepingCaret('#filmstrip .film-item[data-page="12"]');
  await settle(page);
  await went;
  await saved(page);
  s = await look(page, PHONE);
  kept = await stored(page, 13);
  check('leaving the page straight after a refused save puts the field away',
    open && !s.shown && !s.focused, open ? `shown ${s.shown}, focused ${s.focused}` : 'the field never opened');
  check('…and its words go with the page they were typed on', kept.includes('Shu yerda 1'),
    JSON.stringify(kept));
  await goTo(page, 13);

  check('the second text can be tapped', await tap(boxOf('Chetda')));
  await settle(page);
  s = await look(page, PHONE);
  open = s.shown && s.focused && s.value === 'Chetda';
  await tapKeepingCaret('#sel-toolbar .btn.danger');
  await settle(page);
  await saved(page);
  s = await look(page, PHONE);
  kept = await stored(page, 13);
  check('"Remove", pressed while the field is open, removes the text',
    open && !s.shown && !s.focused && s.boxes === 1, open ? `shown ${s.shown}, ${s.boxes} boxes` : 'the field never opened');
  check('…from the saved book too', kept.length === 1 && kept[0] === 'Shu yerda 1', JSON.stringify(kept));

  const state = await phoneCtx.storageState();
  await phoneCtx.close();

  // ----------------------------------------------------------- a laptop
  const DESK = { w: 1366, h: 768 };
  console.log(`\nON A ${DESK.w}x${DESK.h} LAPTOP`);
  const deskCtx = await browser.newContext({
    viewport: { width: DESK.w, height: DESK.h }, storageState: state,
  });
  const desk = await deskCtx.newPage();
  noise.push(...watchPage(desk, errors));
  await desk.goto(BASE);
  await desk.waitForSelector('#btn-resume', { state: 'visible', timeout: 20000 });
  await desk.click('#btn-resume');
  await desk.waitForSelector('#screen-editor.active', { timeout: 20000 });
  await desk.waitForFunction(() => !document.querySelector('#tray-grid .spin')
    && document.querySelectorAll('#tray-grid .ph-card img').length > 0,
    undefined, { timeout: 60000 });

  await goTo(desk, 1);
  s = await look(desk, DESK);
  check('the words typed on the phone were saved', s.text === 'Samarqand, 2024 yil'
    && s.ink === WHITE, `${JSON.stringify(s.text)} in ${s.ink}`);

  await goTo(desk, 3);                       // pages 4-5: another photo
  await desk.click('#btn-add-text');
  await settle(desk);
  s = await look(desk, DESK);
  check('there is no typing field in a wide window', !s.shown);
  check('…the text is typed on the page', s.editable === 'true' && s.typingOnPage,
    `contenteditable="${s.editable}"`);
  await desk.keyboard.type('Buxoro');
  await desk.keyboard.press('Enter');
  await settle(desk);
  await desk.keyboard.type('2024');          // typed after Enter: goes nowhere
  await settle(desk);
  s = await look(desk, DESK);
  check('Enter ends typing', !s.typingOnPage);
  check('…and leaves no line break', s.text === 'Buxoro' && noBreak(s.inner)
    && !/</.test(s.html || ''), `${JSON.stringify(s.inner)}  html ${JSON.stringify(s.html)}`);
  check('…with the text still selected', s.selected && s.textTools);

  // A paste carrying a line break, into the page's own text.
  await desk.click('#page-canvas .textbox.sel');
  await settle(desk);
  const pasted = await desk.evaluate(() => {
    const el = document.querySelector('#page-canvas .textbox.sel .textbox-content');
    if (document.activeElement !== el) return 'the text did not take the caret';
    const data = new DataTransfer();
    data.setData('text/plain', ' —\nXiva\r\nNukus');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    return null;
  });
  await settle(desk);
  s = await look(desk, DESK);
  check('a pasted line break is not stored there either', !pasted && noBreak(s.inner)
    && !/</.test(s.html || '') && /Xiva\s+Nukus/.test(s.text || ''),
    pasted || `${JSON.stringify(s.inner)}  html ${JSON.stringify(s.html)}`);
  await desk.keyboard.press('Enter');
  await saved(desk);

  /* New text takes its ink from what it LANDS on. A photo set to "fit" does
     not fill its place: above and below it (or beside it) the place shows
     bare page, and white ink there is white on white — words that were
     typed and cannot be seen. So the question is where the PICTURE is, which
     this works out from the picture itself, not from the editor's sums. */
  console.log('A PHOTO SET TO "FIT"');
  const alone = await desk.evaluate(async () => {
    const c = JSON.parse(localStorage.getItem('mb-book'));
    const r = await fetch(`/api/v1/books/${c.book_id}`, { headers: { 'X-Edit-Token': c.edit_token } });
    const pages = (await r.json()).layout.pages;
    // One whole photo and nothing typed; clear of the pages used above.
    return pages.findIndex((p, i) => i >= 4 && i !== 9 && p.placements.length === 1
      && !p.placements[0].spread_id && !p.texts.length
      && (!p.bg_color || /^#f{3}(f{3})?$/i.test(p.bg_color)));
  });
  check('there is a page with one photo on white paper to try it on', alone >= 4, `page index ${alone}`);
  if (alone >= 4) {
    await goTo(desk, alone);
    await desk.click('#page-canvas .placement', { timeout: 4000 }).catch(() => {});
    await settle(desk);
    await desk.locator('#sel-toolbar button', { hasText: /^Fit$/ })
      .click({ timeout: 4000 }).catch(() => {});
    await settle(desk);
  }
  const pic = alone < 4 ? null : await desk.evaluate(() => {
    const img = document.querySelector('#page-canvas .placement img');
    if (!img || !img.naturalWidth) return null;
    const b = img.getBoundingClientRect();
    const k = Math.min(b.width / img.naturalWidth, b.height / img.naturalHeight);
    const w = img.naturalWidth * k, h = img.naturalHeight * k;
    return { fit: getComputedStyle(img).objectFit, slotTop: b.top, slotBottom: b.bottom,
             l: b.left + (b.width - w) / 2, t: b.top + (b.height - h) / 2, w, h,
             mm: document.getElementById('page-canvas').getBoundingClientRect().width / 154 };
  });
  const band = pic ? pic.t - pic.slotTop : 0;          // bare page above the picture
  check('set to fit, the photo leaves bare page above it',
    !!pic && pic.fit === 'contain' && band > 30 * pic.mm,
    pic ? `object-fit ${pic.fit}, ${Math.round(band / pic.mm)}mm of page above the picture` : 'no picture');
  // Twice on one spot adds a text box there. The ink is judged where the
  // first line sits — 4.5mm above the spot — so both spots are well inside.
  const twiceAt = async (x, y) => {
    await desk.mouse.click(x, y);
    await desk.waitForTimeout(120);
    await desk.mouse.click(x, y);
    await settle(desk);
  };
  if (pic && band > 30 * pic.mm) {
    await twiceAt(pic.l + pic.w / 2, pic.slotTop + band / 2 + 4.5 * pic.mm);
    await desk.keyboard.type('Hoshiyada');
    await settle(desk);
    s = await look(desk, DESK);
    check('text put on the bare band is dark — it is on paper, whatever its place says',
      s.text === 'Hoshiyada' && s.ink === DARK, `${JSON.stringify(s.text)} in ${s.ink}`);
    await desk.keyboard.press('Enter');
    await twiceAt(pic.l + pic.w / 2, pic.t + pic.h / 2 + 4.5 * pic.mm);
    await desk.keyboard.type('Rasmda');
    await settle(desk);
    s = await look(desk, DESK);
    check('…and text put on the picture itself is white',
      s.text === 'Rasmda' && s.ink === WHITE, `${JSON.stringify(s.text)} in ${s.ink}`);
    await desk.keyboard.press('Enter');
    await saved(desk);
  }

  // The fault this half is about: a book with text in it has a preview.
  await desk.click('#btn-preview');
  const outcome = await Promise.race([
    desk.waitForSelector('#pv-grid .pv-page img', { timeout: 120000 }).then(() => 'drawn'),
    desk.waitForFunction(() => /fail|не удал|amalga oshmadi|амалга ошмади|sátsiz/i.test(
      document.getElementById('pv-status').textContent), undefined, { timeout: 120000 })
      .then(() => 'failed'),
  ]).catch(() => 'neither');
  const status = (await desk.textContent('#pv-status')).trim().slice(0, 80);
  check('the preview draws', outcome === 'drawn', outcome === 'drawn' ? '' : `${outcome}: ${JSON.stringify(status)}`);
  await deskCtx.close();

  console.log('\nerrors:', errors.length ? errors : 'none');
  if (noise.length) console.log(`ignored ${noise.length} resource-load line(s) — see checks/_watch.js`);
  await browser.close();
  if (errors.length || failed) {
    console.error(`PHONE TEXT CHECK FAILED (${failed} checks)`);
    process.exit(1);
  }
  console.log('PHONE TEXT CHECK PASSED');
})().catch((e) => { console.error('FAILED', e); process.exit(1); });
