/* The cover's words can be typed on a phone — and are kept wherever they
 * are typed.
 *
 * The cover is drawn at the size it prints. Its title and subtitle were two
 * fields ON it, at that size: on a 375px phone a 28pt title is 11px type and
 * its subtitle under 6px. That is too small to read while typing, the
 * subtitle is too small to hit with a finger — and an iPhone zooms the whole
 * page in when a field under 16px takes the caret, and leaves it zoomed.
 *
 * So on a small screen the cover's words are typed where page text is
 * (checks/phonetext.js): in fields at the top of the page's area, at 16px,
 * one for each line, while the cover shows them arriving at their true size.
 *
 * On a 375x667 phone, every tap a finger, this checks that:
 *   - "+ Title" opens two fields in one row, on screen, in the upper half,
 *     at 16px, the caret in the first and most of the row with it, each
 *     saying which line it is, neither on top of the title; the cover does
 *     not move or resize; and the fields on the cover do not take the caret;
 *   - what is typed appears on the cover and is saved — including what is
 *     typed after the book has saved itself;
 *   - going from one field to the other does not put them away;
 *   - Enter does, and leaves the title selected with its tools;
 *   - a tap on the title brings them back with the caret after the last
 *     letter, and a tap on the subtitle — a strip a few px high — puts the
 *     caret in the subtitle's field;
 *   - the title can be dragged while it is being typed;
 *   - a save refused because the book changed somewhere else loses nothing
 *     that is in the fields, whether the typing goes on or stops;
 *   - a tap on the bare cover puts them away; a title with no words left is
 *     gone when it is let go; changing page keeps what was typed.
 * In the settings panel, which is the other place the cover's words are
 * typed, on the phone and on a laptop:
 *   - its fields are 16px on a phone too, and turning the title on puts the
 *     caret in the panel's own field (not in fields underneath the panel);
 *   - words typed after the book has saved itself are kept. They were not:
 *     the panel kept hold of the cover it opened on, a save swaps the layout
 *     for the server's copy, and everything after the first pause went into
 *     a cover that was no longer in the book — the field said "Samarqand",
 *     the cover and the server said "Sam". Sizes chosen there went the same
 *     way.
 * On a phone on its side, and on a small one (320x480): the two fields are
 * not on top of the title they are typing. They once were, stacked.
 * On a laptop: no fields — the title is typed on the cover as it always was,
 * and a click on it puts the caret after the last letter (it was before the
 * first).
 *
 *   node checks/covertype.js
 */
const { chromium } = require('playwright');
const { watchPage } = require('./_watch');

const BASE = 'http://127.0.0.1:8000/editor/';
const PHONE = { w: 375, h: 667 };
const SIDEWAYS = { w: 667, h: 375 };
const SMALL = { w: 320, h: 480 };
const TABLET = { w: 820, h: 1180 };
const DESK = { w: 1366, h: 768 };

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

/* A FINGER: touch events, then the mouse events a browser makes up after
   them. `click()` is a mouse from the start and shows none of what a tap
   does to the caret (see checks/phonetext.js). */
async function tap(locator) {
  try { await locator.tap({ timeout: 4000 }); return true; } catch (e) { return false; }
}

const nextSave = (page) => page.waitForResponse((r) => r.request().method() === 'PATCH'
  && /\/layout$/.test(new URL(r.url()).pathname), { timeout: 12000 }).then(() => true, () => false);
const nextFetch = (page) => page.waitForResponse((r) => r.request().method() === 'GET'
  && /\/api\/v1\/books\/[^/]+$/.test(new URL(r.url()).pathname), { timeout: 12000 }).then(() => true, () => false);

const saved = (page) => page.waitForFunction(
  () => document.getElementById('save-state').classList.contains('saved'),
  undefined, { timeout: 30000 });

/* What the SERVER holds for the cover — the book that would be printed. */
const stored = (page) => page.evaluate(async () => {
  const c = JSON.parse(localStorage.getItem('mb-book'));
  const r = await fetch(`/api/v1/books/${c.book_id}`, { headers: { 'X-Edit-Token': c.edit_token } });
  const cover = (await r.json()).layout.cover;
  return { title: cover.title, subtitle: cover.subtitle, y: cover.title_y_mm ?? null,
           size: cover.title_size_pt };
});

/* The same book saved from somewhere else, so that the editor's next save is
   refused as out of date. It changes a page this check never looks at. */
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

/* Everything about the typing fields and the words on the cover, at once. */
const look = (page, screen) => page.evaluate((screen) => {
  const none = document.createElement('input');   // an editor without the fields fails, not crashes
  const bar = document.getElementById('type-bar');
  const fields = ['type-field', 'type-field-2'].map((id) => {
    const el = document.getElementById(id) || none;
    const b = el.getBoundingClientRect();
    const shown = !!bar && bar.getClientRects().length > 0 && el.getClientRects().length > 0;
    const hit = shown ? document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2) : null;
    return {
      shown,
      reachable: shown && hit === el,
      onScreen: shown && b.left >= -0.75 && b.right <= screen.w + 0.75
        && b.top >= -0.75 && b.bottom <= screen.h + 0.75,
      left: Math.round(b.left), top: Math.round(b.top),
      right: Math.round(b.right), bottom: Math.round(b.bottom),
      fontPx: parseFloat(getComputedStyle(el).fontSize),
      value: el.value, says: el.placeholder,
    };
  });
  const active = document.activeElement;
  const typed = active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName);
  const line = (sel) => {
    const el = document.querySelector(`#page-canvas ${sel}`);
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return {
      value: el.value, says: el.placeholder, readOnly: el.readOnly, tabIndex: el.tabIndex,
      touchable: getComputedStyle(el).pointerEvents !== 'none',
      fontPx: Math.round(parseFloat(getComputedStyle(el).fontSize) * 10) / 10,
      left: b.left, top: b.top, right: b.right, bottom: b.bottom,
      x: b.left + b.width / 2, y: b.top + b.height / 2, h: Math.round(b.height * 10) / 10,
    };
  };
  const block = document.querySelector('#page-canvas .cover-titles');
  const blockBox = block ? block.getBoundingClientRect() : null;
  const pg = document.getElementById('page-canvas').getBoundingClientRect();
  const addTitle = document.getElementById('btn-add-title');
  return {
    fields,
    shown: fields[0].shown,
    both: fields[0].shown && fields[1].shown,
    // Which of the two has the caret: 0, 1, or -1 for neither.
    caretIn: fields.findIndex((f, i) => active && active.id === ['type-field', 'type-field-2'][i]),
    caret: typed && active.tagName === 'INPUT' ? [active.selectionStart, active.selectionEnd] : null,
    // Where the caret is, and in what size of type (what iOS goes by).
    caretOn: !typed ? 'nothing'
      : active.closest('#type-bar') ? 'the typing fields'
        : active.closest('#page-canvas') ? 'the cover'
          : active.closest('.cfg-pop') ? `the panel (#${active.id})` : (active.id || active.tagName),
    caretPx: typed ? parseFloat(getComputedStyle(active).fontSize) : null,
    title: line('.cover-title'),
    subtitle: line('.cover-subtitle'),
    block: !!block,
    blockTop: blockBox ? Math.round(blockBox.top) : null,
    selected: !!block && block.classList.contains('sel'),
    page: [pg.left, pg.top, pg.width, pg.height].map((n) => Math.round(n * 10) / 10).join(','),
    pageBox: { left: pg.left, top: pg.top, width: pg.width, height: pg.height },
    tools: !document.getElementById('sel-toolbar').classList.contains('hidden'),
    fontTool: !!document.querySelector('#sel-toolbar select'),
    removeTool: !!document.querySelector('#sel-toolbar .btn.danger'),
    // Offered at all (the row may be showing the selection's tools instead)…
    addTitleOffered: !addTitle.classList.contains('hidden'),
    // …and actually there to press.
    addTitleShown: addTitle.getClientRects().length > 0,
    titleColour: !!document.querySelector('#sel-toolbar .ctx-only'),
  };
}, screen);

const wide = (s, i) => s.fields[i].right - s.fields[i].left;
const says = (s) => `title ${JSON.stringify(s.title && s.title.value)}, subtitle ${JSON.stringify(s.subtitle && s.subtitle.value)}`;

/* Shut the settings panel the way a finger does: a tap on the bare stage
   beside the page. (Not just anywhere outside it — the top of a phone's
   screen is the Preview button.) True if that left the editor with no
   panel. */
async function shutPanel(page) {
  const beside = await page.evaluate(() => {
    const wrap = document.getElementById('canvas-wrap');
    const b = wrap.getBoundingClientRect();
    for (const x of [12, 20, 30, 40]) {
      for (const y of [b.top + b.height / 2, b.top + b.height * 0.75, b.top + b.height * 0.25]) {
        if (document.elementFromPoint(x, y) === wrap) return [x, y];
      }
    }
    return null;
  });
  if (!beside) return false;
  await page.touchscreen.tap(...beside);
  await settle(page);
  return page.evaluate(() => !document.querySelector('.cfg-pop')
    && document.getElementById('screen-editor').classList.contains('active'));
}

/* A tap that leaves the caret where it is.
 *
 * On an iPhone or an iPad a tap does not take the caret out of a field
 * unless it lands on another one: tap a button, or the bare page, and the
 * field being typed in keeps the caret, keyboard and all. Chromium moves the
 * caret on every tap, so this one is made by hand — the events a tap sends,
 * and nothing a browser would add. `target` is a selector or a point. */
const tapKeepingCaret = (page, target) => page.evaluate((target) => {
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

async function newBook(page) {
  await page.goto(BASE);
  await page.waitForSelector('.btype:not([disabled])', { timeout: 20000 });
  await page.click('.btype[data-btype="travel"]');
  await page.waitForSelector('.tier:not([disabled])', { timeout: 15000 });
  await page.click('.tier[data-tier="16"]');
  await page.waitForSelector('#screen-editor.active, #design-step:not(.hidden)');
  if (await page.isVisible('#design-step')) await page.click('#design-skip');
  await page.waitForSelector('#screen-editor.active', { timeout: 20000 });
}

async function resume(page) {
  await page.goto(BASE);
  await page.waitForSelector('#btn-resume', { state: 'visible', timeout: 20000 });
  await page.click('#btn-resume');
  await page.waitForSelector('#screen-editor.active', { timeout: 20000 });
  await goTo(page, -1);
}

(async () => {
  const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
  const errors = [];

  // ------------------------------------------------------------ a phone
  const phoneCtx = await browser.newContext({
    viewport: { width: PHONE.w, height: PHONE.h },
    isMobile: true, hasTouch: true, deviceScaleFactor: 2,
  });
  const page = await phoneCtx.newPage();
  const noise = watchPage(page, errors);
  await newBook(page);
  await goTo(page, -1);

  /* A finger put down on the screen, moved and lifted — the one gesture
     Playwright's touchscreen does not have. */
  const cdp = await phoneCtx.newCDPSession(page);
  const finger = (type, x, y) => cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }],
  });
  const drag = async (x, y, dy) => {
    await finger('touchStart', x, y);
    for (let i = 1; i <= 8; i++) {
      await finger('touchMove', x, y + (dy * i) / 8);
      await page.waitForTimeout(16);
    }
    await finger('touchEnd', x, y + dy);
    await settle(page);
  };
  /* Bare cover: the foot of the page, clear of the title and of the fields. */
  const bareCover = (s) => [s.pageBox.left + s.pageBox.width / 2, s.pageBox.top + s.pageBox.height - 12];

  console.log(`ON A ${PHONE.w}x${PHONE.h} PHONE`);
  const before = await look(page, PHONE);
  check('a new book has no title, and "+ Title" is there to press',
    !before.block && before.addTitleShown);
  check('"+ Title" can be tapped', await tap(page.locator('#btn-add-title')));
  await settle(page);
  let s = await look(page, PHONE);
  check('two typing fields open, one for each line of the cover',
    s.both && s.fields[0].reachable && s.fields[1].reachable,
    s.both ? '' : `shown: ${s.fields.map((f) => f.shown).join(', ')}`);
  check('…the caret in the first, so the keyboard comes up on the title', s.caretIn === 0,
    `the caret is on ${s.caretOn}`);
  check('…both wholly on screen', s.fields[0].onScreen && s.fields[1].onScreen);
  check('…in one row, in the upper half of the screen, clear of a keyboard',
    s.both && s.fields[0].top === s.fields[1].top && s.fields[0].right <= s.fields[1].left
    && s.fields[1].bottom <= PHONE.h / 2, `at ${s.fields[0].left},${s.fields[0].top} and ${s.fields[1].left},${s.fields[1].top}, ending at ${s.fields[1].bottom}px of ${PHONE.h}`);
  check('…the one being typed in much the wider, the other still a finger wide',
    wide(s, 0) >= 2 * wide(s, 1) && wide(s, 1) >= 44 && wide(s, 0) >= 200,
    `${wide(s, 0)}px and ${wide(s, 1)}px`);
  check('…and neither on top of the title it is typing', s.both && !!s.title
    && s.title.top >= s.fields[0].bottom,
    s.title ? `the fields end at ${s.fields[0].bottom}px, the title starts at ${Math.round(s.title.top)}px` : 'no title');
  check('…both in type big enough to read, and to stop iOS zooming the page (16px)',
    s.fields[0].fontPx >= 16 && s.fields[1].fontPx >= 16,
    `${s.fields[0].fontPx}px and ${s.fields[1].fontPx}px`);
  check('…each saying which line it is', !!s.fields[0].says && !!s.fields[1].says
    && s.fields[0].says !== s.fields[1].says,
    `${JSON.stringify(s.fields[0].says)} / ${JSON.stringify(s.fields[1].says)}`);
  const coverSays = [s.fields[0].says, s.fields[1].says];
  check('opening them did not move or resize the cover', s.page === before.page,
    `${before.page} -> ${s.page}`);
  check('the fields on the cover show the words and do not take them',
    !!s.title && !!s.subtitle && s.title.readOnly && s.subtitle.readOnly
    && !s.title.touchable && !s.subtitle.touchable && s.title.tabIndex === -1 && s.subtitle.tabIndex === -1,
    s.title ? `title: readOnly ${s.title.readOnly}, takes a finger ${s.title.touchable}, tab order ${s.title.tabIndex}` : 'no title on the cover');
  check('"+ Title" is still on offer while there is no word yet', s.addTitleOffered && !s.titleColour);

  // In two halves with a pause between them, as people type: in the pause
  // the book saves itself.
  let went = nextSave(page);
  await page.keyboard.type('Sayohatimiz');
  await settle(page);
  s = await look(page, PHONE);
  check('the first letter took "+ Title" away and brought the title\'s colour',
    !s.addTitleOffered && s.titleColour);
  await went;
  await saved(page);
  await settle(page);
  went = nextSave(page);
  await page.keyboard.type(' 2024');
  await settle(page);
  s = await look(page, PHONE);
  check('what is typed is in the field', s.fields[0].value === 'Sayohatimiz 2024',
    JSON.stringify(s.fields[0].value));
  check('…and on the cover, at the size it prints', !!s.title && s.title.value === 'Sayohatimiz 2024'
    && s.title.fontPx < 16, s.title ? `${JSON.stringify(s.title.value)} at ${s.title.fontPx}px` : 'no title');
  await went;
  await saved(page);
  let kept = await stored(page);
  s = await look(page, PHONE);
  check('words typed after the book saved itself are in the saved book',
    s.caretIn === 0 && kept.title === 'Sayohatimiz 2024', JSON.stringify(kept.title));

  check('the second field can be tapped', await tap(page.locator('#type-field-2')));
  await settle(page);
  s = await look(page, PHONE);
  check('going from one field to the other does not put them away', s.both && s.caretIn === 1,
    s.both ? `the caret is on ${s.caretOn}` : 'the fields closed');
  check('…and the room goes with the caret', s.both && wide(s, 1) >= 2 * wide(s, 0) && wide(s, 0) >= 44
    && s.fields[0].onScreen && s.fields[1].onScreen, `${wide(s, 0)}px and ${wide(s, 1)}px`);
  went = nextSave(page);
  await page.keyboard.type('Samarqand va Buxoro');
  await settle(page);
  s = await look(page, PHONE);
  check('the subtitle is typed there', s.fields[1].value === 'Samarqand va Buxoro'
    && !!s.subtitle && s.subtitle.value === 'Samarqand va Buxoro'
    && s.fields[0].value === 'Sayohatimiz 2024' && s.title.value === 'Sayohatimiz 2024', says(s));
  await went;
  await saved(page);
  kept = await stored(page);
  check('…and saved', kept.title === 'Sayohatimiz 2024' && kept.subtitle === 'Samarqand va Buxoro',
    JSON.stringify(kept));

  await page.keyboard.press('Enter');
  await settle(page);
  s = await look(page, PHONE);
  check('Enter puts the fields away', !s.shown && s.caretIn === -1, `the caret is on ${s.caretOn}`);
  check('…and leaves the title selected, with its tools in the row',
    s.selected && s.tools && s.fontTool && s.removeTool);
  check('…and both lines on the cover', says(s) === 'title "Sayohatimiz 2024", subtitle "Samarqand va Buxoro"', says(s));

  console.log('TAPPING THE COVER');
  await page.touchscreen.tap(s.title.x, s.title.y);
  await settle(page);
  s = await look(page, PHONE);
  check('a tap on the title brings the fields back with their words', s.both
    && s.fields[0].value === 'Sayohatimiz 2024' && s.fields[1].value === 'Samarqand va Buxoro',
    s.both ? `${JSON.stringify(s.fields[0].value)} / ${JSON.stringify(s.fields[1].value)}` : 'no fields');
  check('…the caret after the last letter of the title', s.caretIn === 0 && !!s.caret
    && s.caret[0] === 16 && s.caret[1] === 16, `field ${s.caretIn}, caret at ${s.caret && s.caret.join('..')}`);
  check('…and never in anything smaller than 16px', s.caretPx >= 16, `${s.caretPx}px, on ${s.caretOn}`);
  const strip = s.subtitle.h;
  await page.touchscreen.tap(s.subtitle.x, s.subtitle.y);
  await settle(page);
  s = await look(page, PHONE);
  check(`a tap on the subtitle — a strip ${strip}px high — moves the caret to its field`,
    s.both && s.caretIn === 1 && !!s.caret && s.caret[0] === 19, `field ${s.caretIn}`);
  await page.keyboard.press('Enter');
  await settle(page);
  s = await look(page, PHONE);
  await page.touchscreen.tap(s.subtitle.x, s.subtitle.y);
  await settle(page);
  s = await look(page, PHONE);
  check('…and opens the fields there when they are shut', s.both && s.caretIn === 1, `field ${s.caretIn}`);

  // Dragged while it is being typed.
  check('the first field can be tapped', await tap(page.locator('#type-field')));
  await page.keyboard.press('End');     // (a tap puts the caret where the finger was)
  await settle(page);
  s = await look(page, PHONE);
  const from = s.blockTop;
  const y0 = (await stored(page)).y;
  went = nextSave(page);
  await drag(s.title.x, s.title.y, 44);
  s = await look(page, PHONE);
  check('the title can be dragged while its fields are open', s.blockTop !== null
    && Math.abs(s.blockTop - from - 44) <= 3, `it moved ${s.blockTop - from}px of 44`);
  check('…and they stay, with the caret', s.both && s.caretIn === 0, `the caret is on ${s.caretOn}`);
  await page.keyboard.type(' yil');
  await settle(page);
  s = await look(page, PHONE);
  check('…and go on typing', s.fields[0].value === 'Sayohatimiz 2024 yil'
    && s.title.value === 'Sayohatimiz 2024 yil', says(s));
  await went;
  await saved(page);
  kept = await stored(page);
  check('…and the new place is saved with the words', kept.title === 'Sayohatimiz 2024 yil'
    && typeof kept.y === 'number' && kept.y !== y0, `y ${y0} -> ${kept.y}, ${JSON.stringify(kept.title)}`);

  console.log('WHILE THE SAME BOOK IS CHANGED SOMEWHERE ELSE');
  await elsewhere(page);
  let fetched = nextFetch(page);
  await page.keyboard.type(' A');
  await fetched;
  await saved(page);
  await settle(page);
  s = await look(page, PHONE);
  kept = await stored(page);
  check('the fields are still open with every word in them', s.both && s.caretIn === 0
    && s.fields[0].value === 'Sayohatimiz 2024 yil A' && s.fields[1].value === 'Samarqand va Buxoro',
    JSON.stringify(s.fields[0].value));
  check('(the refused save really was refused)', kept.title === 'Sayohatimiz 2024 yil',
    JSON.stringify(kept.title));
  // A tap on the cover's other line, now: it moves the caret, and must not
  // fill the fields in again from a book that has never seen their words.
  await page.touchscreen.tap(s.subtitle.x, s.subtitle.y);
  await settle(page);
  s = await look(page, PHONE);
  check('a tap on the other line then moves the caret and leaves the words alone',
    s.both && s.caretIn === 1 && s.fields[0].value === 'Sayohatimiz 2024 yil A',
    `field ${s.caretIn}, ${JSON.stringify(s.fields[0].value)}`);
  await tap(page.locator('#type-field'));
  await page.keyboard.press('End');     // (a tap puts the caret where the finger was)
  await settle(page);
  went = nextSave(page);
  await page.keyboard.type('B');
  await went;
  await saved(page);
  kept = await stored(page);
  check('the keystroke after a refused save goes into the book that was fetched',
    kept.title === 'Sayohatimiz 2024 yil AB' && kept.subtitle === 'Samarqand va Buxoro', JSON.stringify(kept));
  await elsewhere(page);
  fetched = nextFetch(page);
  await page.keyboard.type('C');
  await fetched;
  await saved(page);
  await settle(page);
  went = nextSave(page);
  await page.keyboard.press('Enter');
  await went;
  await saved(page);
  kept = await stored(page);
  check('…and ending the typing instead puts the fields\' words into it',
    kept.title === 'Sayohatimiz 2024 yil ABC', JSON.stringify(kept.title));

  console.log('LETTING GO');
  s = await look(page, PHONE);
  await page.touchscreen.tap(s.title.x, s.title.y);
  await settle(page);
  s = await look(page, PHONE);
  const wasOpen = s.both;
  await page.touchscreen.tap(...bareCover(s));
  await settle(page);
  s = await look(page, PHONE);
  check('one tap on the bare cover puts the fields away and lets go of the title',
    wasOpen && !s.shown && s.block && !s.selected, wasOpen ? '' : 'the fields never opened');
  check('…and the words stay on the cover', says(s) === 'title "Sayohatimiz 2024 yil ABC", subtitle "Samarqand va Buxoro"', says(s));

  // Every word deleted: the block stays while it is being typed in, and is
  // gone when it is let go. A cover carries no words but the customer's own.
  await page.touchscreen.tap(s.title.x, s.title.y);
  await settle(page);
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Backspace');
  await tap(page.locator('#type-field-2'));
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Backspace');
  await settle(page);
  s = await look(page, PHONE);
  check('with the last word deleted the block is still there to type in',
    s.both && s.block && s.selected && s.fields[0].value === '' && s.fields[1].value === '',
    `${JSON.stringify(s.fields[0].value)} / ${JSON.stringify(s.fields[1].value)}`);
  check('…and "+ Title" is on offer again, the title\'s colour gone', s.addTitleOffered && !s.titleColour);
  await page.touchscreen.tap(...bareCover(s));
  await settle(page);
  await saved(page);
  s = await look(page, PHONE);
  kept = await stored(page);
  check('let go of, an empty title is not on the cover at all', !s.block && !s.shown && s.addTitleShown);
  check('…nor in the saved book', kept.title === '' && kept.subtitle === '', JSON.stringify(kept));

  console.log('IN THE SETTINGS PANEL, ON THE PHONE');
  check('the settings button can be tapped', await tap(page.locator('#btn-settings')));
  await page.waitForSelector('.cfg-pop', { timeout: 5000 }).catch(() => {});
  const panelPx = await page.evaluate(() => ['cfg-title', 'cfg-subtitle', 'cfg-font', 'cfg-size']
    .map((id) => parseFloat(getComputedStyle(document.getElementById(id)).fontSize)));
  check('its fields are 16px too', panelPx.every((px) => px >= 16), panelPx.join(', '));
  const panelNames = await page.evaluate(() => ['cfg-title', 'cfg-subtitle'].map((id) => {
    const row = document.getElementById(id).closest('.cfg-row');
    return row ? row.querySelector('.cfg-label').textContent.trim() : null;
  }));
  check('…and it names the two lines as the typing fields do', panelNames[0] === coverSays[0]
    && panelNames[1] === coverSays[1], `${JSON.stringify(panelNames)} / ${JSON.stringify(coverSays)}`);
  check('the title can be turned on there', await tap(page.locator('#cfg-title-on')));
  await settle(page);
  s = await look(page, PHONE);
  check('…which puts the caret in the panel\'s own title field', s.caretOn === 'the panel (#cfg-title)',
    `the caret is on ${s.caretOn}`);
  check('…not in typing fields underneath the panel', !s.shown);
  went = nextSave(page);
  await page.keyboard.type('Oi');
  await went;
  await saved(page);
  await settle(page);
  await page.waitForTimeout(300);
  went = nextSave(page);
  await page.keyboard.type('la');
  await settle(page);
  const inPanel = await page.$eval('#cfg-title', (el) => el.value);
  s = await look(page, PHONE);
  await went;
  await saved(page);
  kept = await stored(page);
  check('words typed there after the book saved itself are on the cover',
    inPanel === 'Oila' && !!s.title && s.title.value === 'Oila',
    `the panel says ${JSON.stringify(inPanel)}, the cover ${JSON.stringify(s.title && s.title.value)}`);
  check('…and in the saved book', kept.title === 'Oila', JSON.stringify(kept.title));
  check('a tap beside the page shuts the panel', await shutPanel(page));

  console.log('WHERE A TAP DOES NOT TAKE THE CARET (AN IPHONE)');
  s = await look(page, PHONE);
  await page.touchscreen.tap(s.title.x, s.title.y);
  await settle(page);
  s = await look(page, PHONE);
  const openFor = [s.both && s.caretIn === 0];
  await tapKeepingCaret(page, bareCover(s));
  await settle(page);
  s = await look(page, PHONE);
  check('a tap on the bare cover still puts the fields away and lets go of the title',
    openFor[0] && !s.shown && s.block && !s.selected, openFor[0] ? `shown ${s.shown}, selected ${s.selected}` : 'the fields never opened');
  check('…and does not leave the caret in a field that is out of sight', s.caretOn === 'nothing',
    `the caret is on ${s.caretOn}`);

  // "Preview", pressed that way, and straight back: the fields are not left
  // open behind the preview, nor standing open on the way back.
  await page.touchscreen.tap(s.title.x, s.title.y);
  await settle(page);
  s = await look(page, PHONE);
  openFor.push(s.both && s.caretIn === 0);
  const asked = page.waitForResponse((r) => r.request().method() === 'POST'
    && /\/preview$/.test(new URL(r.url()).pathname), { timeout: 20000 }).then(() => true, () => false);
  await tapKeepingCaret(page, '#btn-preview');
  const there = await page.evaluate(() => {
    const away = !document.getElementById('screen-editor').classList.contains('active');
    document.getElementById('pv-back').click();
    return { away, back: document.getElementById('screen-editor').classList.contains('active'),
             open: !document.getElementById('type-bar').classList.contains('hidden') };
  });
  check('"Preview" ends the typing: the fields are not standing open on the way back',
    openFor[1] && there.away && there.back && !there.open,
    openFor[1] ? `left the editor ${there.away}, back ${there.back}, fields open ${there.open}` : 'the fields never opened');
  await asked;
  await settle(page);
  await goTo(page, -1);
  await saved(page);
  s = await look(page, PHONE);

  // Leaving the cover that way, straight after a save was refused: the word
  // typed since the last save is in the fields and in nothing else.
  await page.touchscreen.tap(s.title.x, s.title.y);
  await settle(page);
  await elsewhere(page);
  fetched = nextFetch(page);
  await page.keyboard.type(' 2');
  await fetched;
  await saved(page);
  await settle(page);
  s = await look(page, PHONE);
  const held = s.both && s.caretIn === 0 && s.fields[0].value === 'Oila 2';
  went = nextSave(page);
  await tapKeepingCaret(page, '#filmstrip .film-item[data-page="0"]');
  await settle(page);
  await went;
  await saved(page);
  s = await look(page, PHONE);
  kept = await stored(page);
  check('leaving the cover straight after a refused save puts the fields away',
    held && !s.shown && s.caretOn === 'nothing',
    held ? `shown ${s.shown}, the caret is on ${s.caretOn}` : 'the word was never typed');
  check('…and their words go with the cover, whatever page is showing', kept.title === 'Oila 2',
    JSON.stringify(kept.title));
  await goTo(page, -1);

  s = await look(page, PHONE);
  await page.touchscreen.tap(s.title.x, s.title.y);
  await settle(page);
  await page.keyboard.type('!');
  await settle(page);
  s = await look(page, PHONE);
  openFor.push(s.both && s.caretIn === 0 && s.fields[0].value === 'Oila 2!');
  await tapKeepingCaret(page, '#sel-toolbar .btn.danger');
  await settle(page);
  await saved(page);
  s = await look(page, PHONE);
  kept = await stored(page);
  check('"Remove title", pressed while its fields are open, removes it',
    openFor[2] && !s.shown && !s.block && s.addTitleShown,
    openFor[2] ? `fields shown ${s.shown}, block ${s.block}` : 'the fields never opened');
  check('…from the saved book too — the fields\' words are not put back',
    kept.title === '' && kept.subtitle === '', JSON.stringify(kept));
  // A redraw shows what the book holds, whatever the page showed a moment ago.
  await goTo(page, 0);
  await goTo(page, -1);
  s = await look(page, PHONE);
  check('…and it is still gone when the cover is drawn again', !s.block, says(s));
  await tap(page.locator('#btn-add-title'));
  await settle(page);
  s = await look(page, PHONE);
  check('"+ Title" after that starts from empty fields', s.both && s.caretIn === 0
    && s.fields[0].value === '' && s.fields[1].value === '',
    s.both ? `${JSON.stringify(s.fields[0].value)} / ${JSON.stringify(s.fields[1].value)}` : 'no fields');
  went = nextSave(page);
  await page.keyboard.type('Oila');
  await page.keyboard.press('Enter');
  await went;
  await saved(page);

  console.log('ON ANOTHER PAGE');
  s = await look(page, PHONE);
  await page.touchscreen.tap(s.title.x, s.title.y);
  await settle(page);
  await page.keyboard.type(' albomi');
  await settle(page);
  s = await look(page, PHONE);
  const typedThere = s.both && s.fields[0].value === 'Oila albomi';
  check('page 1 can be tapped in the strip', await tap(page.locator('#filmstrip .film-item[data-page="0"]')));
  await settle(page);
  s = await look(page, PHONE);
  check('leaving the cover puts the fields away', typedThere && !s.shown && s.caretIn === -1,
    typedThere ? '' : 'the words were never typed');
  await saved(page);
  kept = await stored(page);
  check('…and keeps what was typed', kept.title === 'Oila albomi', JSON.stringify(kept.title));
  // The same bar types a page's text, one line of it: the cover's second
  // field must not be left standing there, nor the cover's words in the first.
  check('"+ Text" can be tapped on that page', await tap(page.locator('#btn-add-text')));
  await settle(page);
  s = await look(page, PHONE);
  check('text on a page is typed in one field, empty, that does not say "title"',
    s.fields[0].shown && !s.fields[1].shown && s.caretIn === 0 && s.fields[0].value === ''
    && !!s.fields[0].says && s.fields[0].says !== coverSays[0] && s.fields[0].says !== coverSays[1],
    `second field shown ${s.fields[1].shown}, the first says ${JSON.stringify(s.fields[0].says)} and holds ${JSON.stringify(s.fields[0].value)}`);
  await page.keyboard.type('Matn');
  await page.keyboard.press('Enter');
  await settle(page);
  await goTo(page, -1);
  s = await look(page, PHONE);
  await page.touchscreen.tap(s.title.x, s.title.y);
  await settle(page);
  s = await look(page, PHONE);
  check('…and back on the cover both fields return, with the cover\'s words',
    s.both && s.fields[0].value === 'Oila albomi' && s.fields[1].value === ''
    && s.fields[0].says === coverSays[0] && s.fields[1].says === coverSays[1],
    s.both ? `${JSON.stringify(s.fields[0].value)} / ${JSON.stringify(s.fields[1].value)}` : 'no fields');
  await page.keyboard.press('Enter');
  await settle(page);
  await saved(page);

  const state = await phoneCtx.storageState();
  await phoneCtx.close();

  // ------------------------------------------------- a phone on its side
  console.log(`\nON A PHONE ON ITS SIDE, ${SIDEWAYS.w}x${SIDEWAYS.h}`);
  const sideCtx = await browser.newContext({
    viewport: { width: SIDEWAYS.w, height: SIDEWAYS.h },
    isMobile: true, hasTouch: true, deviceScaleFactor: 2, storageState: state,
  });
  const side = await sideCtx.newPage();
  noise.push(...watchPage(side, errors));
  await resume(side);
  s = await look(side, SIDEWAYS);
  check('the title typed on the upright phone is on the cover', !!s.title && s.title.value === 'Oila albomi',
    JSON.stringify(s.title && s.title.value));
  if (s.title) await side.touchscreen.tap(s.title.x, s.title.y);
  await settle(side);
  s = await look(side, SIDEWAYS);
  check('the two fields open side by side', s.both && s.fields[0].top === s.fields[1].top
    && s.fields[0].right <= s.fields[1].left && s.fields[0].onScreen && s.fields[1].onScreen,
    s.both ? `at ${s.fields[0].left},${s.fields[0].top} and ${s.fields[1].left},${s.fields[1].top}` : 'no fields');
  check('…in equal halves, each wide enough to type in', s.both && Math.abs(wide(s, 0) - wide(s, 1)) <= 2
    && wide(s, 0) >= 240, `${wide(s, 0)}px and ${wide(s, 1)}px`);
  check('…and not on top of the title they are typing', s.both && !!s.title
    && s.title.top >= s.fields[0].bottom, s.title ? `the fields end at ${s.fields[0].bottom}px, the title starts at ${Math.round(s.title.top)}px` : '');
  await sideCtx.close();

  // ------------------------------------------------------- a small phone
  console.log(`\nON A SMALL PHONE, ${SMALL.w}x${SMALL.h}`);
  const smallCtx = await browser.newContext({
    viewport: { width: SMALL.w, height: SMALL.h },
    isMobile: true, hasTouch: true, deviceScaleFactor: 2, storageState: state,
  });
  const small = await smallCtx.newPage();
  noise.push(...watchPage(small, errors));
  await resume(small);
  s = await look(small, SMALL);
  if (s.title) await small.touchscreen.tap(s.title.x, s.title.y);
  await settle(small);
  s = await look(small, SMALL);
  check('the two fields open in one row, wholly on screen', s.both && s.caretIn === 0
    && s.fields[0].top === s.fields[1].top && s.fields[0].onScreen && s.fields[1].onScreen,
    s.both ? `at ${s.fields[0].left},${s.fields[0].top} and ${s.fields[1].left},${s.fields[1].top}` : 'no fields');
  check('…the one being typed in wide enough to read a title in, the other a finger wide',
    s.both && wide(s, 0) >= 200 && wide(s, 1) >= 44, `${wide(s, 0)}px and ${wide(s, 1)}px`);
  check('…and not on top of the title they are typing', s.both && !!s.title
    && s.title.top >= s.fields[0].bottom, s.title ? `the fields end at ${s.fields[0].bottom}px, the title starts at ${Math.round(s.title.top)}px` : '');
  await smallCtx.close();

  // ------------------------------------------------ a tablet held upright
  /* The one place the settings button and the typing fields are on screen
     together, and so the one place the panel can be opened while they are.

     The tool row is one row. When the page's buttons and the title's tools
     do not both fit, the title's tools take it, and the page's buttons —
     settings among them — are gone until the title is let go (fitTools() in
     app.js). A catalogue of cover designs puts one more button in that row,
     and with one the two sets fit side by side by 800px in English (not at
     768px), only at the full 860px in Karakalpak, and at no width the
     fields exist at in Russian or either Uzbek. So this is English at
     820px, an iPad Air held upright, where they fit with a catalogue and
     without.

     It ran at 768px, in whatever language the machine had, until the day it
     ran after checks that had filled the catalogue. */
  console.log(`\nON A TABLET HELD UPRIGHT, ${TABLET.w}x${TABLET.h}, IN ENGLISH`);
  const tabCtx = await browser.newContext({
    viewport: { width: TABLET.w, height: TABLET.h }, locale: 'en-US',
    isMobile: true, hasTouch: true, deviceScaleFactor: 2, storageState: state,
  });
  const tab = await tabCtx.newPage();
  noise.push(...watchPage(tab, errors));
  await resume(tab);
  s = await look(tab, TABLET);
  if (s.title) await tab.touchscreen.tap(s.title.x, s.title.y);
  await settle(tab);
  s = await look(tab, TABLET);
  check('the fields open here too', s.both && s.caretIn === 0 && s.fields[0].value === 'Oila albomi',
    s.both ? `the caret in field ${s.caretIn + 1}, saying ${JSON.stringify(s.fields[0].value)}` : 'no fields');
  const settings = await tab.evaluate(() => {
    const el = document.getElementById('btn-settings');
    const b = el.getBoundingClientRect();
    return {
      there: el.getClientRects().length > 0
        && document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2) === el,
      // Why not, if not: the title's tools have the row to themselves.
      crowdedOut: document.querySelector('.stage-toolbar').classList.contains('ctx'),
      says: el.textContent.trim(),
    };
  });
  check('…with the settings button still there to press', settings.there && settings.says === 'Settings',
    settings.there ? `"${settings.says}"`
      : settings.crowdedOut ? 'the title\'s tools have the whole row: the two sets of buttons no longer fit side by side here'
        : 'it is in the row, with something on top of it');
  await tapKeepingCaret(tab, '#btn-settings');
  await settle(tab);
  s = await look(tab, TABLET);
  const panelSays = await tab.evaluate(() => {
    const el = document.getElementById('cfg-title');
    return el ? el.value : null;
  });
  check('opening the settings panel ends the typing in the fields', !s.shown && panelSays === 'Oila albomi',
    `fields shown ${s.shown}, the panel says ${JSON.stringify(panelSays)}`);
  check('…and does not leave the caret in a field that is out of sight', s.caretOn === 'nothing',
    `the caret is on ${s.caretOn}`);
  check('a tap beside the page shuts the panel', await shutPanel(tab));
  await tabCtx.close();

  // ----------------------------------------------------------- a laptop
  console.log(`\nON A ${DESK.w}x${DESK.h} LAPTOP`);
  const deskCtx = await browser.newContext({
    viewport: { width: DESK.w, height: DESK.h }, storageState: state,
  });
  const desk = await deskCtx.newPage();
  noise.push(...watchPage(desk, errors));
  await resume(desk);
  s = await look(desk, DESK);
  check('the words typed on the phone were saved', !!s.title && s.title.value === 'Oila albomi',
    JSON.stringify(s.title && s.title.value));
  await desk.mouse.click(s.title.x, s.title.y);
  await settle(desk);
  s = await look(desk, DESK);
  check('there are no typing fields in a wide window', !s.shown);
  check('…the title is typed on the cover, as it always was', s.caretOn === 'the cover'
    && !!s.title && !s.title.readOnly && s.title.touchable, `the caret is on ${s.caretOn}`);
  await desk.keyboard.type('!');
  await settle(desk);
  s = await look(desk, DESK);
  check('…and a click on it puts the caret after the last letter', !!s.title && s.title.value === 'Oila albomi!',
    JSON.stringify(s.title && s.title.value));
  await saved(desk);

  console.log('IN THE SETTINGS PANEL, ON THE LAPTOP');
  await desk.click('#btn-settings');
  await desk.waitForSelector('.cfg-pop', { timeout: 5000 });
  await desk.click('#cfg-subtitle');
  went = nextSave(desk);
  await desk.keyboard.type('20');
  await went;
  await saved(desk);
  await settle(desk);
  await desk.waitForTimeout(300);
  went = nextSave(desk);
  await desk.keyboard.type('24');
  await went;
  await saved(desk);
  kept = await stored(desk);
  s = await look(desk, DESK);
  check('words typed there after the book saved itself are kept', kept.subtitle === '2024'
    && !!s.subtitle && s.subtitle.value === '2024',
    `the server says ${JSON.stringify(kept.subtitle)}, the cover ${JSON.stringify(s.subtitle && s.subtitle.value)}`);
  await desk.waitForTimeout(300);
  went = nextSave(desk);
  await desk.selectOption('#cfg-size', '36');
  await went;
  await saved(desk);
  kept = await stored(desk);
  check('…and so is a size chosen there after one', kept.size === 36, `${kept.size} pt`);
  await desk.keyboard.press('Escape');
  await settle(desk);

  // "+ Title" on a laptop: on the cover, as before.
  s = await look(desk, DESK);
  await desk.mouse.click(s.title.x, s.title.y);
  await settle(desk);
  await desk.click('#sel-toolbar .btn.danger');
  await settle(desk);
  s = await look(desk, DESK);
  const cleared = !s.block && s.addTitleShown;
  await desk.click('#btn-add-title');
  await settle(desk);
  await desk.keyboard.type('Yangi');
  await settle(desk);
  s = await look(desk, DESK);
  check('"+ Title" on a laptop puts the caret on the cover, with no fields', cleared && !s.shown
    && s.caretOn === 'the cover' && !!s.title && s.title.value === 'Yangi',
    cleared ? `the caret is on ${s.caretOn}, ${says(s)}` : 'the old title was not removed');
  await saved(desk);
  kept = await stored(desk);
  check('…and what is typed there is saved', kept.title === 'Yangi' && kept.subtitle === '',
    JSON.stringify(kept));
  await deskCtx.close();

  console.log('\nerrors:', errors.length ? errors : 'none');
  if (noise.length) console.log(`ignored ${noise.length} resource-load line(s) — see checks/_watch.js`);
  await browser.close();
  if (errors.length || failed) {
    console.error(`COVER TYPING CHECK FAILED (${failed} checks)`);
    process.exit(1);
  }
  console.log('COVER TYPING CHECK PASSED');
})().catch((e) => { console.error('FAILED', e); process.exit(1); });
