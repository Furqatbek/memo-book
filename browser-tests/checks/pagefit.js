/* The page fits the space it is given, and the controls round it stay
 * reachable — on a phone first, and on a laptop too.
 *
 * WHAT WENT WRONG. The editor sized the page from a guess: "the window is
 * this tall, and everything that is not the page takes about 250px (430px on
 * a phone)". The real figure depends on the language, on whether a banner is
 * showing, on how many rows the top bar wrapped into and on whether a photo
 * is selected — on a 375px phone it was over 500px. Where the guess was
 * short, the page was drawn larger than its area and lay over the tool row
 * above it and the page strip below it. Measured on a 375x667 phone: the top
 * bar took 163px in four rows, the page had 62–136px to live in and was
 * drawn 252px tall, and a tap on "+ Text" landed on the photograph instead.
 * A 1366x768 laptop had the same fault in a smaller way: selecting a photo
 * wrapped the tools onto a second row, and the page covered most of that row.
 *
 * So this does not ask "does it look right". It measures, at the sizes
 * people hold, in all five languages:
 *
 *   - the page (and the facing page) lies inside the area it is given;
 *   - nothing outside the tool row sits on top of a tool;
 *   - selecting a photo does not move or resize the page — and does not do
 *     so half-way through a drag either, when it would pull the photo out
 *     from under the finger;
 *   - the way to take a selected photo off the page is on screen, not
 *     scrolled out of sight;
 *   - "Preview & order" is never clipped, in any language;
 *   - the editor is laid out as wide as the screen and no wider. (A phone
 *     does not clip a page that is too wide: it widens its idea of the window
 *     to match, shows the left-hand part and lets you pan. `innerWidth` then
 *     reports the widened figure, so a check that compares against
 *     `innerWidth` passes while the screen shows a third of the editor. This
 *     check did exactly that for one run; it compares against the size it
 *     asked for now.)
 *   - on a phone the page keeps a fair share of the screen;
 *   - text is the size the page says it is, the instant the view changes.
 *     (It was drawn from a measurement taken BEFORE the page changed width,
 *     so going from the cover to a spread left it at nearly twice its size
 *     until something else happened to redraw it.)
 *
 * Sizes are what the browser actually gives a page, not what the box says:
 * Safari on a 375x667 iPhone leaves 553px, on a 390x844 one about 664.
 *
 *   node checks/pagefit.js                    every size (what the suite runs)
 *   node checks/pagefit.js 375x667 1280x720   only these, while working on it
 */
const { chromium } = require('playwright');
const path = require('path');
const { watchPage } = require('./_watch');

const BASE = 'http://127.0.0.1:8000/editor/';
const PHOTOS = Array.from({ length: 12 }, (_, i) =>
  path.join(__dirname, '..', 'fixtures', `photo${String(i).padStart(2, '0')}.jpg`));
const LANGS = ['en', 'ru', 'uz', 'uz-cyrl', 'kaa'];

/* [width, height, what it is]. The first block is touch screens, the second
   a mouse. A phone lying on its side is in the list because people do turn
   them, and "unusable but not overlapping" is still better than both. */
const PHONES = [
  [320, 480, 'a small old phone'],
  [360, 640, 'a small Android'],
  [375, 553, 'an iPhone SE in Safari'],
  [375, 667, 'the same, full screen'],
  [390, 664, 'an iPhone 13 in Safari'],
  [412, 776, 'a large Android'],
  [430, 932, 'the size the tutorial films are shot at'],
  [768, 1024, 'a tablet, upright'],
  [667, 375, 'a phone on its side'],
];
const DESKTOPS = [
  [1024, 768, 'a small laptop window'],
  [1280, 720, 'a 720p laptop'],
  [1366, 768, 'the commonest laptop'],
  [1920, 1080, 'a desktop monitor'],
];

const ONLY = process.argv.slice(2);
const wanted = (sizes) => (ONLY.length
  ? sizes.filter(([w, h]) => ONLY.includes(`${w}x${h}`)) : sizes);

/* A page text box at 14pt is 14/72 in = 4.94mm tall on a page 154mm wide. */
const PT_MM = 25.4 / 72, CANVAS_W = 154;
const EPS = 0.75;      // sub-pixel layout: a page 181.3px wide is not a fault

/* The size the browser was asked for. NOT `innerWidth`/`innerHeight` read
   from the page: on a phone those grow when something makes the page too
   wide, which is the very thing being looked for. */
let SCREEN = { w: 0, h: 0 };

let failed = 0;
const failures = [];
/* Whether the Telegram reminder was there to be measured at all: it is only
   offered when the server has a bot, and "not on offer" must not pass for
   "on screen". Said at the end of the run. */
const offered = new Set();
function check(what, ok, detail) {
  if (!ok) {
    failed++;
    failures.push(`${what}${detail ? `  ${detail}` : ''}`);
  }
  return ok;
}
/* One line per size and language rather than one per measurement: there are
   several hundred of them, and a wall of "ok" hides the line that is not. */
function report(label, problems) {
  console.log(`   ${problems.length ? 'FAIL' : 'ok  '}  ${label}`);
  for (const p of problems) console.log(`           ${p}`);
}

const settle = (page) => page.evaluate(() => new Promise((done) => {
  requestAnimationFrame(() => requestAnimationFrame(() => done()));
}));

/* Everything the assertions need, in one round trip. */
const snap = (page) => page.evaluate((SCREEN) => {
  const q = (s) => document.querySelector(s);
  const rect = (el) => {
    if (!el || !el.getClientRects().length) return null;
    const b = el.getBoundingClientRect();
    return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height };
  };
  const wrap = q('#canvas-wrap');
  const cs = getComputedStyle(wrap);
  const wb = wrap.getBoundingClientRect();
  const area = {
    l: wb.left + parseFloat(cs.paddingLeft), t: wb.top + parseFloat(cs.paddingTop),
    r: wb.right - parseFloat(cs.paddingRight), b: wb.bottom - parseFloat(cs.paddingBottom),
  };
  const tools = q('.stage-toolbar');
  const tb = tools.getBoundingClientRect();
  /* A tool that something ELSE is lying on. A neighbour in the same row
     overlapping it is that row's own business (a button pinned to the end
     of a scrolling row sits on top of what scrolls under it, on purpose);
     what must never happen is the page, or anything else, covering it. */
  const covered = [];
  for (const el of tools.querySelectorAll('button, select')) {
    if (!el.getClientRects().length) continue;
    const b = el.getBoundingClientRect();
    const cx = (b.left + b.right) / 2, cy = (b.top + b.bottom) / 2;
    // Scrolled out of the row's window — or within a pixel of its edge. The
    // browser rounds the point it is asked about to a whole pixel, so the
    // middle of a button half off the end of the row (374.6 on a 375px
    // screen) is looked up at 375, which is off the screen, and comes back
    // as nothing at all. That is the row scrolling, not something lying on
    // the button.
    if (cx < Math.max(0, tb.left) + 1 || cx > Math.min(SCREEN.w, tb.right) - 1) continue;
    if (cy < 1 || cy > SCREEN.h - 1) continue;
    const hit = document.elementFromPoint(cx, cy);
    if (!hit || !tools.contains(hit)) {
      covered.push(`${el.id || el.textContent.trim().slice(0, 14)} is under `
        + `${hit ? (hit.id || hit.className || hit.tagName) : 'nothing'}`);
    }
  }
  const main = q('.ed-main');
  return {
    win: { w: innerWidth, h: innerHeight },
    bar: rect(q('.ed-bar')), tools: rect(tools), area,
    page: rect(q('#page-canvas')), facing: rect(q('#facing-canvas')),
    strip: rect(q('#filmstrip')), tray: rect(q('#tray')),
    covered,
    toolsOverflow: tools.scrollWidth - tools.clientWidth,
    mainOverflow: main.scrollHeight - main.clientHeight,
    docOverflow: document.documentElement.scrollWidth - SCREEN.w,
    label: q('#btn-preview').textContent.trim(),
  };
}, SCREEN);

/* Is this control on the screen and under the finger RIGHT NOW — no
   scrolling allowed? */
const onScreen = (page, selector) => page.evaluate(([sel, SCREEN]) => {
  const list = document.querySelectorAll(sel);
  const el = list[list.length - 1];
  if (!el || !el.getClientRects().length) return { found: false };
  const b = el.getBoundingClientRect();
  const inWindow = b.left >= -0.75 && b.right <= SCREEN.w + 0.75
    && b.top >= -0.75 && b.bottom <= SCREEN.h + 0.75;
  const hit = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2);
  return { found: true, inWindow, hit: !!hit && (el === hit || el.contains(hit)),
           box: [b.left, b.top, b.right, b.bottom].map(Math.round).join(',') };
}, [selector, SCREEN]);

/* Can a person get to it by scrolling what a person can scroll? */
const reachable = (page, selector) => page.evaluate(async ([sel, SCREEN]) => {
  const el = document.querySelector(sel);
  if (!el || !el.getClientRects().length) return { found: false };
  const userScrollable = (node) => {
    const o = getComputedStyle(node);
    return /auto|scroll/.test(o.overflowX) || /auto|scroll/.test(o.overflowY);
  };
  const before = [];
  for (let p = el.parentElement; p; p = p.parentElement) {
    before.push([p, p.scrollLeft, p.scrollTop]);
  }
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  for (const [p, x, y] of before) {
    if (p === document.body || p === document.documentElement) continue;
    if (!userScrollable(p)) { p.scrollLeft = x; p.scrollTop = y; }
  }
  await new Promise((r) => requestAnimationFrame(r));
  const b = el.getBoundingClientRect();
  const inWindow = b.left >= -0.75 && b.right <= SCREEN.w + 0.75
    && b.top >= -0.75 && b.bottom <= SCREEN.h + 0.75;
  const hit = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2);
  const ok = inWindow && !!hit && (el === hit || el.contains(hit));
  // Put everything back, so a control found by scrolling does not leave the
  // next measurement looking at a scrolled screen.
  for (const [p, x, y] of before) { p.scrollLeft = x; p.scrollTop = y; }
  return { found: true, ok, box: [b.left, b.top, b.right, b.bottom].map(Math.round).join(',') };
}, [selector, SCREEN]);

const inside = (r, a) => r.l >= a.l - EPS && r.t >= a.t - EPS
  && r.r <= a.r + EPS && r.b <= a.b + EPS;
const same = (a, b) => Math.abs(a.l - b.l) <= EPS && Math.abs(a.t - b.t) <= EPS
  && Math.abs(a.w - b.w) <= EPS && Math.abs(a.h - b.h) <= EPS;
const box = (r) => (r ? `${Math.round(r.l)},${Math.round(r.t)} ${Math.round(r.w)}x${Math.round(r.h)}` : 'none');

/* A real tap, which fails if something else is in the way — and says so as
   one failed measurement rather than ending the run. */
async function tap(locator) {
  try { await locator.click({ timeout: 4000 }); return true; } catch (e) { return false; }
}

async function goTo(page, index) {
  await page.evaluate((i) => {
    document.querySelector(`#filmstrip .film-item[data-page="${i}"]`).click();
  }, index);
  await settle(page);
}

async function buildBook(page) {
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
  // That upload scrolled the tray to the photos arriving (A109) — on the
  // smallest phone here, far enough to take "Add photos" out of the tray's
  // window — and this one page is then resized through every other size with
  // the tray still scrolled, which no real phone ever is. What follows
  // measures the layout with the tray at its top, the way the editor opens.
  // What an upload does to the tray is `uploadshow`'s business.
  await page.evaluate(() => { document.getElementById('tray-photos').scrollTop = 0; });
  // Not a tap: at the sizes this check exists for, the button may be under
  // the page. Whether it can be reached is asserted below, on its own.
  await page.evaluate(() => document.getElementById('btn-autofill').click());
  await page.waitForFunction(
    () => document.getElementById('save-state').classList.contains('saved'),
    undefined, { timeout: 60000 });
}

/* One size, one language: every kind of page, with and without a selection. */
async function measure(page, { phone, w, h }) {
  const problems = [];
  const fail = (what, detail) => {
    check(what, false, detail);
    problems.push(`${what}${detail ? `  ${detail}` : ''}`);
  };
  const numbers = {};
  // The cover, a page that stands alone, a pair of facing pages, the back.
  for (const [name, index] of [['cover', -1], ['page 1', 0], ['pages 2-3', 1], ['back', -2]]) {
    await goTo(page, index);
    const s = await snap(page);
    if (name === 'cover') numbers.cover = s;
    if (name === 'pages 2-3') numbers.spread = s;

    if (!inside(s.page, s.area)) {
      fail(`${name}: the page is larger than its area`,
        `page ${box(s.page)}, area ${Math.round(s.area.l)},${Math.round(s.area.t)} `
        + `${Math.round(s.area.r - s.area.l)}x${Math.round(s.area.b - s.area.t)}`);
    }
    if (s.facing && !inside(s.facing, s.area)) {
      fail(`${name}: the facing page is larger than its area`, box(s.facing));
    }
    if (index === 1 && !s.facing) fail(`${name}: no facing page was drawn`);
    if (s.covered.length) fail(`${name}: something is lying on a tool`, s.covered.join('; '));
    if (s.win.w > w + 1) {
      fail(`${name}: the editor is laid out wider than the screen`,
        `${s.win.w}px on a ${w}px screen`);
    }
    if (s.docOverflow > 1) fail(`${name}: the screen scrolls sideways`, `${s.docOverflow}px`);

    const pv = await onScreen(page, '#btn-preview');
    if (!pv.found || !pv.inWindow || !pv.hit) {
      fail(`${name}: "Preview & order" is not wholly on screen`, pv.box);
    }

    // Select the photo on it. (The cover of a travel book is its design or a
    // colour; pages 1 and 2 hold a photo each after auto-place.)
    if (index >= 0) {
      const photo = page.locator('#page-canvas .placement').first();
      if (!(await photo.count())) { fail(`${name}: no photo to select`); continue; }
      if (!(await tap(photo))) { fail(`${name}: the photo cannot be tapped`); continue; }
      await settle(page);
      const sel = await snap(page);
      if (!same(sel.page, s.page)) {
        fail(`${name}: selecting a photo moved the page`,
          `${box(s.page)} -> ${box(sel.page)}`);
      }
      if (Math.abs(sel.tools.h - s.tools.h) > EPS) {
        fail(`${name}: selecting a photo changed the height of the tool row`,
          `${Math.round(s.tools.h)} -> ${Math.round(sel.tools.h)}px`);
      }
      if (!inside(sel.page, sel.area)) {
        fail(`${name}: with a photo selected the page is larger than its area`, box(sel.page));
      }
      if (sel.covered.length) {
        fail(`${name}: with a photo selected something is lying on a tool`,
          sel.covered.join('; '));
      }
      const rm = await onScreen(page, '#sel-toolbar .btn.danger');
      if (!rm.found || !rm.inWindow || !rm.hit) {
        fail(`${name}: the button that takes the photo off is not on screen`,
          rm.found ? rm.box : 'not drawn');
      }
      await goTo(page, index);      // tapping the page in the strip lets go of it
    }
  }

  // Controls in the top bar that are allowed to be a swipe away, but no more.
  for (const [label, sel] of [['auto-place', '#btn-autofill'],
    ['the page count', '#tier-select']]) {
    const r = await reachable(page, sel);
    if (!r.found || !r.ok) fail(`${label} cannot be reached`, r.box || 'not drawn');
  }
  // ...and a row that has been swiped stays where it was put. The bar is
  // fitted again after things that have nothing to do with it (a photo
  // deleted, the page count changed from this very row), and fitting takes
  // the row apart for a moment.
  const kept = await page.evaluate(async () => {
    const row = document.querySelector('.ed-more');
    const frames = () => new Promise((d) => requestAnimationFrame(() => requestAnimationFrame(() => d())));
    const max = row.scrollWidth - row.clientWidth;
    if (max < 40) return null;              // one row: nothing to swipe
    row.scrollLeft = 40;
    await frames();
    window.dispatchEvent(new Event('resize'));
    await frames();
    const after = row.scrollLeft;
    row.scrollLeft = 0;
    await frames();
    return after;
  });
  if (kept !== null && Math.abs(kept - 40) > 1) {
    fail('fitting the bar again threw away where its second row had been swiped to',
      `at 40px before, ${kept}px after`);
  }
  // The language is not one of those. Whoever needs it cannot read the label
  // on anything else in the row, so it is on screen as the editor opens — no
  // swipe. (It was once the LAST thing in that row: 828px along a 390px
  // screen, found by `editorlang`, which looks at one size in one language.)
  const lang = await onScreen(page, '#ed-lang-select');
  if (!lang.found || !lang.inWindow || !lang.hit) {
    fail('the language is not on screen without a swipe', lang.box || 'not drawn');
  }
  // Nor is the Telegram reminder, while it is on offer: it is for the person
  // about to close the tab, and behind a swipe it is not an offer. (Putting
  // the language first pushed it off a 390px screen — found by `tgremind`,
  // which also looks at one size in one language.)
  const remind = await onScreen(page, '#btn-tg-remind');
  if (remind.found && (!remind.inWindow || !remind.hit)) {
    fail('the Telegram reminder is not on screen without a swipe', remind.box);
  }
  offered.add(remind.found);

  const c = numbers.cover, sp = numbers.spread;
  const areaH = c.area.b - c.area.t;
  if (phone && h >= 550 && w < h) {
    // With the tray open — the state every book starts in.
    if (areaH < 0.28 * h) {
      fail('the page gets too little of the screen',
        `${Math.round(areaH)}px of ${h} (${Math.round(100 * areaH / h)}%)`);
    }
    if (c.mainOverflow > 1) {
      fail('the editor has to be scrolled to be seen whole', `${c.mainOverflow}px`);
    }
  }
  if (!phone && c.toolsOverflow > 1) {
    // Nothing selected, a mouse and a wide window: no tool may be hidden.
    fail('some of the page tools are off the end of their row', `${c.toolsOverflow}px`);
  }
  return {
    problems,
    line: `bar ${Math.round(c.bar.h)}  tools ${Math.round(c.tools.h)}  `
      + `area ${Math.round(areaH)}  cover ${Math.round(c.page.w)}x${Math.round(c.page.h)}  `
      + `spread 2x${Math.round(sp.page.w)}x${Math.round(sp.page.h)}`,
    label: c.label,
  };
}

/* The size of a text box's type against the page it sits on. */
const typeRatio = (page) => page.evaluate(() => {
  const tb = document.querySelector('#page-canvas .textbox');
  if (!tb) return null;
  return parseFloat(getComputedStyle(tb).fontSize)
    / document.getElementById('page-canvas').getBoundingClientRect().width;
});

async function textChecks(page, label) {
  const want = (14 * PT_MM) / CANVAS_W;
  const off = (got) => got === null || Math.abs(got / want - 1) > 0.03;
  const say = (got) => (got === null ? 'no text box'
    : `${(got * 100).toFixed(2)}% of the page width, should be ${(want * 100).toFixed(2)}%`);
  const problems = [];
  const fail = (what, detail) => { check(`${label}: ${what}`, false, detail); problems.push(`${what}  ${detail}`); };

  await goTo(page, 1);
  await page.evaluate(() => document.getElementById('btn-add-text').click());
  await page.keyboard.type('Samarqand, 2024');
  await settle(page);
  let got = await typeRatio(page);
  if (off(got)) fail('new text is not the size the page says', say(got));

  // The cover is one page wide, pages 2-3 are two: the page narrows as the
  // view changes, and the text has to narrow with it in the same breath.
  got = await page.evaluate(() => {
    document.querySelector('#filmstrip .film-item[data-page="-1"]').click();
    document.querySelector('#filmstrip .film-item[data-page="1"]').click();
    const tb = document.querySelector('#page-canvas .textbox');
    return tb ? parseFloat(getComputedStyle(tb).fontSize)
      / document.getElementById('page-canvas').getBoundingClientRect().width : null;
  });
  if (off(got)) fail('text is the wrong size straight after turning from the cover', say(got));

  const facing = await page.evaluate(() => {
    document.querySelector('#filmstrip .film-item[data-page="2"]').click();
    const tb = document.querySelector('#facing-canvas .textbox');
    return tb ? parseFloat(getComputedStyle(tb).fontSize)
      / document.getElementById('facing-canvas').getBoundingClientRect().width : null;
  });
  if (off(facing)) fail('text on the facing page is the wrong size', say(facing));

  // Take it off again so the pages are as the other measurements expect.
  await goTo(page, 1);
  await page.evaluate(() => {
    document.querySelector('#page-canvas .textbox').dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, clientX: 1, clientY: 1 }));
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  });
  await settle(page);
  const removed = await page.evaluate(() => {
    const rm = document.querySelector('#sel-toolbar .btn.danger');
    if (rm) rm.click();
    return !document.querySelector('#page-canvas .textbox');
  });
  if (!removed) fail('the text box could not be removed', '');
  await settle(page);
  return problems;
}

/* Dragging selects on the first few pixels of movement. If selecting changes
   the size of the page, it does so with the finger already down. */
async function dragCheck(page, label) {
  const problems = [];
  await goTo(page, 0);
  const before = await snap(page);
  const b = await page.locator('#page-canvas .placement').first().boundingBox();
  if (!b) return ['no photo to drag'];
  const x = b.x + b.width / 2, y = b.y + b.height * 0.3;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 7, y + 6, { steps: 3 });
  await settle(page);
  const during = await snap(page);
  await page.mouse.move(x, y, { steps: 2 });     // back where it was
  await page.mouse.up();
  await settle(page);
  if (!same(before.page, during.page)) {
    check(`${label}: the page changed size in the middle of a drag`, false,
      `${box(before.page)} -> ${box(during.page)}`);
    problems.push(`the page changed size in the middle of a drag  ${box(before.page)} -> ${box(during.page)}`);
  }
  await goTo(page, 0);
  return problems;
}

/* When the selection's tools take the whole tool row, there is a tick to
   hand the row back — and on a window wide enough for both, they simply sit
   side by side as they always did. */
async function tickCheck(page, label, { phone, w }) {
  const problems = [];
  const fail = (what, detail) => {
    check(`${label}: ${what}`, false, detail);
    problems.push(`${what}${detail ? `  ${detail}` : ''}`);
  };
  const state = () => page.evaluate(() => {
    const shown = (sel) => {
      const el = document.querySelector(sel);
      if (!el || !el.getClientRects().length) return false;
      const b = el.getBoundingClientRect();
      const hit = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2);
      return !!hit && (el === hit || el.contains(hit));
    };
    return {
      tick: shown('.sel-done'), addText: shown('#btn-add-text'),
      selected: !document.getElementById('sel-toolbar').classList.contains('hidden'),
    };
  });
  await goTo(page, 0);
  if (!(await tap(page.locator('#page-canvas .placement').first()))) {
    fail('the photo cannot be tapped'); return problems;
  }
  await settle(page);
  const sel = await state();
  if (!sel.selected) { fail('tapping the photo did not select it'); return problems; }
  if (phone && w < 600) {
    if (!sel.tick) fail('the selection has the tool row and there is no tick to give it back');
    else if (!(await tap(page.locator('.sel-done')))) fail('the tick cannot be tapped');
    else {
      await settle(page);
      const after = await state();
      if (after.selected) fail('the tick did not let go of the photo');
      if (!after.addText) fail('"+ Text" did not come back after the tick');
    }
  } else if (!phone && w >= 1900) {
    if (sel.tick) fail('on a wide window the tick is showing, so the page tools were hidden');
    if (!sel.addText) fail('on a wide window "+ Text" is hidden while a photo is selected');
  }
  await goTo(page, 0);
  return problems;
}

/* Folded, the tray is its row of tabs and the page has the rest of the
   screen; anything that needs the tray opens it again. */
async function foldCheck(page, label, { h }) {
  const problems = [];
  const fail = (what, detail) => {
    check(`${label}: ${what}`, false, detail);
    problems.push(`${what}${detail ? `  ${detail}` : ''}`);
  };
  const paneShown = (id) => page.evaluate(
    (i) => document.getElementById(i).getClientRects().length > 0, id);
  const done = async (line) => {
    // However far it got: the tray open on its photos, as the next size expects.
    await page.evaluate(() => document.getElementById('tab-photos').click());
    await settle(page);
    await goTo(page, 0);
    return { problems, line };
  };
  await goTo(page, 0);
  const open = await snap(page);
  const fold = page.locator('#tray-fold');
  if (!(await fold.isVisible())) { fail('there is no way to fold the tray'); return done(''); }
  if (!(await tap(fold))) { fail('the fold button cannot be tapped'); return done(''); }
  await settle(page);
  const folded = await snap(page);
  const line = `folded: page ${Math.round(folded.page.w)}x${Math.round(folded.page.h)}`;
  // How much there is to gain depends on the screen: on a 480px-tall one the
  // open tray had already pushed the page down to its smallest, and folding
  // gives back what the screen has. What it must always do is give the page
  // visibly more, and leave nothing that has to be scrolled to be seen.
  const gained = (folded.area.b - folded.area.t) - (open.area.b - open.area.t);
  if (gained < 40) fail('folding the tray gave the page almost nothing', `${Math.round(gained)}px`);
  if (!inside(folded.page, folded.area)) fail('with the tray folded the page is larger than its area', box(folded.page));
  if (folded.page.w <= open.page.w) {
    fail('with the tray folded the page did not get bigger',
      `${Math.round(open.page.w)} -> ${Math.round(folded.page.w)}px wide`);
  }
  if (h >= 480 && folded.mainOverflow > 1) {
    fail('with the tray folded the editor still has to be scrolled', `${folded.mainOverflow}px`);
  }
  if (await paneShown('tray-photos')) fail('the tray is folded and its photos are still showing');

  // A tab opens it again…
  if (!(await tap(page.locator('#tab-stickers')))) { fail('"Stickers" cannot be tapped while the tray is folded'); return done(line); }
  await settle(page);
  if (!(await paneShown('tray-stickers'))) fail('tapping "Stickers" did not open the folded tray');
  const reopened = await snap(page);
  if (!same(reopened.page, open.page)) {
    fail('opening the tray again did not put the page back', `${box(open.page)} -> ${box(reopened.page)}`);
  }
  // …and so does an empty slot asking for a photo.
  if (!(await tap(fold))) { fail('the fold button cannot be tapped a second time'); return done(line); }
  await settle(page);
  await goTo(page, 15);                         // past the 12 photos: an empty page
  const slot = page.locator('#page-canvas .slot-empty').first();
  if (!(await slot.count())) fail('page 16 has no empty slot to tap');
  else if (!(await tap(slot))) fail('the empty slot cannot be tapped');
  else {
    await settle(page);
    if (!(await paneShown('tray-photos'))) fail('tapping an empty slot did not open the tray');
  }
  return done(line);
}

/* The tray holds photos or stickers. Which of the two is showing must not
   decide how big the page is. */
async function trayCheck(page, label, { w, h }) {
  const problems = [];
  await goTo(page, 1);
  const before = await snap(page);
  await page.evaluate(() => document.getElementById('tab-stickers').click());
  await settle(page);
  const stickers = await snap(page);
  await page.evaluate(() => document.getElementById('tab-photos').click());
  await settle(page);
  if (!same(before.page, stickers.page)) {
    check(`${label}: opening the stickers moved the page`, false,
      `${box(before.page)} -> ${box(stickers.page)}`);
    problems.push(`opening the stickers moved the page  ${box(before.page)} -> ${box(stickers.page)}`);
  }
  // On screen where the screen is tall enough to hold the editor; a swipe
  // away where it is not (a phone on its side) — but never out of reach.
  if (h >= 550 && w < h) {
    const up = await onScreen(page, '#upload-zone');
    if (!up.found || !up.inWindow || !up.hit) {
      check(`${label}: "Add photos" is not on screen`, false, up.box);
      problems.push(`"Add photos" is not on screen  ${up.box}`);
    }
  } else {
    const up = await reachable(page, '#upload-zone');
    if (!up.found || !up.ok) {
      check(`${label}: "Add photos" cannot be reached`, false, up.box);
      problems.push(`"Add photos" cannot be reached  ${up.box}`);
    }
  }
  return problems;
}

async function run(browser, sizes, phone, storageState) {
  const [w0, h0] = sizes[0];
  const context = await browser.newContext({
    viewport: { width: w0, height: h0 },
    ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
    ...(storageState ? { storageState } : {}),
  });
  const page = await context.newPage();
  const errors = [];
  const noise = watchPage(page, errors);

  if (storageState) {
    // The same book, picked up where the phone left it.
    await page.goto(BASE);
    await page.waitForSelector('#btn-resume', { state: 'visible', timeout: 20000 });
    await page.click('#btn-resume');
    await page.waitForSelector('#screen-editor.active', { timeout: 20000 });
    await page.waitForFunction(() => !document.querySelector('#tray-grid .spin')
      && document.querySelectorAll('#tray-grid .ph-card img').length > 0,
      undefined, { timeout: 60000 });
  } else {
    await buildBook(page);
  }

  const labels = new Set();
  for (const [w, h, what] of sizes) {
    SCREEN = { w, h };
    await page.setViewportSize({ width: w, height: h });
    await settle(page);
    console.log(`\n${w}x${h} — ${what}`);
    for (const lang of LANGS) {
      await page.selectOption('#ed-lang-select', lang);
      await settle(page);
      const m = await measure(page, { phone, w, h });
      labels.add(m.label);
      report(`${lang.padEnd(8)} ${m.line}`, m.problems);
    }
    // In the language the films are in; the three below do not depend on it.
    await page.selectOption('#ed-lang-select', 'uz');
    await settle(page);
    const size = `${w}x${h}`;
    const extra = [
      ...(await textChecks(page, size)),
      ...(await dragCheck(page, size)),
      ...(await tickCheck(page, size, { phone, w })),
      ...(phone ? await trayCheck(page, size, { w, h }) : []),
    ];
    let foldLine = '';
    if (phone && w < h) {
      const f = await foldCheck(page, size, { h });
      extra.push(...f.problems);
      if (f.line) foldLine = `   ${f.line}`;
    }
    report(`text size, dragging, the tick, the tray${foldLine}`, extra);
  }
  check('the language really changed between measurements', labels.size === LANGS.length,
    `${labels.size} different labels on the order button`);
  const state = await context.storageState();
  await context.close();
  return { errors, noise, state };
}

(async () => {
  const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });

  const phones = wanted(PHONES), desktops = wanted(DESKTOPS);
  if (!phones.length && !desktops.length) {
    console.error(`no such size: ${ONLY.join(' ')}. The sizes are `
      + [...PHONES, ...DESKTOPS].map(([w, h]) => `${w}x${h}`).join(' '));
    process.exit(1);
  }
  const none = { errors: [], noise: [], state: null };
  let phone = none, desk = none;
  if (phones.length) {
    console.log('ON A PHONE');
    phone = await run(browser, phones, true, null);
  }
  if (desktops.length) {
    console.log('\nWITH A MOUSE');
    // The book the phone made, picked up on a laptop; or, when only laptop
    // sizes were asked for, one of its own.
    desk = await run(browser, desktops, false, phone.state);
  }

  const errors = [...phone.errors, ...desk.errors];
  const noise = [...phone.noise, ...desk.noise];
  console.log('\nerrors:', errors.length ? errors : 'none');
  if (noise.length) {
    console.log(`ignored ${noise.length} resource-load line(s) — see checks/_watch.js`);
  }
  if (!offered.has(true)) {
    console.log('NOTE: the Telegram reminder was not on offer (this server has no bot), '
      + 'so whether it stays on screen was not measured.');
  }
  await browser.close();
  if (errors.length || failed) {
    console.log(`\n${failed} measurement(s) failed. The different kinds:`);
    const kinds = new Map();
    for (const f of failures) {
      const kind = f.split('  ')[0].replace(/^\S+x\S+: /, '').replace(/^(cover|page 1|pages 2-3|back): /, '');
      kinds.set(kind, (kinds.get(kind) || 0) + 1);
    }
    for (const [kind, n] of kinds) console.log(`   ${String(n).padStart(4)} x  ${kind}`);
    console.error(`PAGE FIT CHECK FAILED (${failed} checks)`);
    process.exit(1);
  }
  console.log('PAGE FIT CHECK PASSED');
})().catch((e) => { console.error('FAILED', e); process.exit(1); });
