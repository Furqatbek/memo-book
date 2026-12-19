/* Editor application. Screens: start -> editor -> preview -> checkout -> order.
   All geometry mirrors the backend (backend/app/domain/geometry.py):
   trim 148x210mm, bleed 3mm (canvas 154x216), safe margin 5mm inside trim.
   Coordinates are millimetres with the origin at the trim top-left. */
import * as api from './api.js?v=20261219a';
import { LANG_NAMES, applyStatic, fmtAmount, has, initLang, lang, setLang, t } from './i18n.js?v=20261219a';
import { STICKER_CATEGORIES, STICKERS } from './stickers.js?v=20260826';
import { DEFAULT_LAYOUT, LAYOUTS } from './layouts.js?v=20260826';
import { COVER_TEMPLATES, COVER_TEMPLATE_IDS, DEFAULT_COVER_TEMPLATE, FULL_COVER_RECT }
  from './cover-templates.js?v=20260824';
import { makeJobs, runJobs } from './upload.js?v=20261219a';

const BLEED = 3, TRIM_W = 148, TRIM_H = 210, SAFE = 5;
/* Every interior page is bound along one edge, and paper curves into the
   spine there — a face placed in this strip disappears into the fold.
   PLACEHOLDER: 5mm is a sane lay-flat allowance; replace it with the
   printer's own figure (docs/printer-questions.md, question 13). */
const GUTTER = 5;
const CANVAS_W = TRIM_W + 2 * BLEED, CANVAS_H = TRIM_H + 2 * BLEED;
const PT_MM = 25.4 / 72, MM_PER_INCH = 25.4;
const ORDER_FLOW = ['pending_payment', 'paid', 'rendering', 'rendered',
                    'sent_to_production', 'shipped', 'delivered'];
const USABLE = new Set(['ready', 'duplicate']);
const INGESTING = new Set(['pending', 'processing']);
// A photo still "processing" after this long is dead (lost job, crashed
// worker): show it as failed and stop polling for it.
const INGEST_STALL_MS = 3 * 60 * 1000;
/* The six print families — served as local woff2 (same files the renderer
   embeds), with system fallbacks while they load. */
const FONTS = {
  sans: "'DejaVu Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif",
  serif: "'DejaVu Serif', Georgia, 'Times New Roman', serif",
  mono: "'DejaVu Sans Mono', 'Courier New', Courier, monospace",
  inter: "'Inter', -apple-system, BlinkMacSystemFont, Arial, sans-serif",
  montserrat: "'Montserrat', -apple-system, Arial, sans-serif",
  notoserif: "'Noto Serif', Georgia, serif",
};
const FONT_LABELS = {
  sans: 'Sans', serif: 'Serif', mono: 'Mono',
  inter: 'Inter', montserrat: 'Montserrat', notoserif: 'Noto Serif',
};
const fontKey = (name) => (FONTS[String(name || '').toLowerCase()]
  ? String(name).toLowerCase() : 'sans');
const fontStack = (name) => FONTS[fontKey(name)];

const S = {
  creds: null, book: null, photos: [], uploads: [],
  page: -1, sel: null, locked: false, dragging: false,
  selecting: false, selected: new Set(),
  dirty: false, saving: false, saveQueued: false, saveTimer: null,
  photoTimer: null, orderTimer: null, previewTimer: null,
  pollIdle: 0, pendingSince: new Map(),
  order: null, prices: null, tiers: null, sidesPerSheet: 2, pricesConfirmed: true,
  bookType: null, devAvailable: null,
  // Ready-made covers: the gallery for this occasion, plus a lookup so
  // a resumed book can draw the artwork it was made with (A71).
  pendingPages: null, designs: [], designById: {},
  // The campaign window as the SERVER computed it (CR-003-7). Null means
  // there is no campaign, which is also what a failed request leaves it
  // as — silence rather than a guess.
  campaign: null,
  // Whether there is a Telegram bot to point at, as the SERVER answered.
  // Undefined until asked, and false is the safe reading: no offer is shown
  // until we know there is one to make.
  tgAvailable: false,
};

/* Occasion picked before the page-count step. Everything here is only a
   STARTING POINT — a prefilled cover title and colour the customer can
   change or delete. "memory" deliberately applies nothing. */
const BOOK_TYPES = {
  love: { emoji: '❤️', bg: '#7a2740', titleColor: '#ffffff' },
  travel: { emoji: '✈️', bg: '#1d4d85', titleColor: '#ffffff' },
  birthday: { emoji: '🎂', bg: '#5b2d86', titleColor: '#ffffff' },
  memory: { emoji: '📸' },
};

const $ = (id) => document.getElementById(id);

/* ---------- small helpers ---------- */

/* The close/remove cross, drawn rather than typed.
 *
 * NOT because a text "×" falls back — it does not. The tray is set in
 * --ui (Montserrat, the full font), which carries ×; only headings, prices
 * and the brand use the EB Garamond subset, which does not. The reason is
 * narrower: the off-switches beside the share and contributor buttons are
 * drawn as SVG, because those live in index.html and the font-coverage
 * scanner requires the display face to cover every text node there whether
 * or not that face renders it. Two close buttons in one UI drawn two
 * different ways is the kind of small inconsistency nobody files and
 * everybody notices, so this is the one shape both use.
 */
function cross(px = 10) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(px));
  svg.setAttribute('height', String(px));
  svg.setAttribute('viewBox', '0 0 10 10');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M1 1l8 8M9 1l-8 8');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.6');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke-linecap', 'round');
  svg.append(path);
  return svg;
}

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined) el.setAttribute(k, v);
  }
  for (const c of children) {
    if (c !== null && c !== undefined) {
      el.append(c.nodeType ? c : document.createTextNode(String(c)));
    }
  }
  return el;
}

function toast(msg, kind = 'info') {
  const el = h('div', { class: `toast ${kind}` }, msg);
  $('toasts').append(el);
  setTimeout(() => el.remove(), 4500);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function store(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch (e) { /* private mode */ }
}

function load(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch (e) { return null; }
}

function showScreen(name) {
  // Typing ends where the editor is left. On a phone whose buttons do not
  // take the caret (an iPhone) "Preview" would otherwise leave the type bar
  // open behind the next screen, caret, keyboard and all — and still open
  // on the way back.
  closeTypeBar();
  for (const s of document.querySelectorAll('.screen')) s.classList.remove('active');
  $(`screen-${name}`).classList.add('active');
  clearTimeout(S.orderTimer);
  clearTimeout(S.previewTimer);
}

function photoById(id) {
  return S.photos.find((p) => p.photo_id === id) || null;
}

function usableCount() {
  return S.photos.filter((p) => USABLE.has(p.status)).length;
}

function placedIds() {
  const ids = new Set();
  for (const page of S.book.layout.pages) {
    for (const pl of page.placements) ids.add(pl.photo_id);
  }
  return ids;
}

/* ---------- save engine ---------- */

function setSave(state) {
  const el = $('save-state');
  el.className = `save-state ${state}`;
  el.textContent = t(`save.${state}`);
}

function markDirty() {
  S.dirty = true;
  setSave('saving');
  clearTimeout(S.saveTimer);
  S.saveTimer = setTimeout(saveNow, 700);
}

async function saveNow() {
  if (S.saving) { S.saveQueued = true; return; }
  clearTimeout(S.saveTimer);
  if (!S.dirty) { setSave('saved'); return; }
  S.saving = true;
  S.dirty = false;
  const snapshot = JSON.parse(JSON.stringify(S.book.layout));
  try {
    const r = await api.patchLayout(S.creds, snapshot, S.book.layout_version);
    S.book.layout_version = r.layout_version;
    // Adopt the server's clamped document ONLY when nothing is mid-edit:
    // swapping the tree while a colour input, caret, or drag holds a
    // reference to the old objects would silently discard those edits.
    if (!S.dirty && !S.dragging && !canvasEditingFocus()) {
      S.book.layout = r.layout;
      renderCanvas();
      renderFilm();
    }
    setSave('saved');
  } catch (e) {
    await handleSaveError(e);
  }
  S.saving = false;
  if (S.saveQueued || S.dirty) { S.saveQueued = false; saveNow(); }
}

async function handleSaveError(e) {
  if (e.code === 'VERSION_CONFLICT') {
    await refetchBook();
    toast(t('err.synced'));
    setSave('saved');
  } else if (e.code === 'BOOK_LOCKED') {
    S.dirty = false;
    await refetchBook();
    toast(t('err.locked'));
  } else if (e.code === 'BOOK_EXPIRED' || e.status === 404) {
    handleGone();
  } else {
    S.dirty = true;
    setSave('error');
    S.saveTimer = setTimeout(saveNow, 3000);
  }
}

async function flushSave() {
  clearTimeout(S.saveTimer);
  for (let i = 0; i < 20 && (S.dirty || S.saving); i++) {
    if (!S.saving && S.dirty) await saveNow();
    else await sleep(150);
  }
  return !S.dirty;
}

function handleGone() {
  S.dirty = false;
  S.creds = null;
  store('mb-book', null);
  toast(t('err.expired'), 'warn');
  enterStart();
}

async function refetchBook() {
  const b = await api.getBook(S.creds);
  S.book = b;
  adoptPhotos(b.photos || []);
  S.dirty = false;
  S.locked = b.status !== 'draft';
  await loadCoverDesign();
  renderAll();
}

/* A resumed book knows its design only by id, so fetch the catalogue to get
   the artwork back — and to give the cover's design changer something to
   offer. A design retired since — or a catalogue that will not answer —
   simply means no artwork on screen; it still prints, because the renderer
   reads the artwork from storage, not from here (A71). */
async function loadCoverDesign() {
  if (!S.book || S.designs.length) return;
  try {
    const body = await api.coverDesigns(S.book.book_type || null);
    S.designs = body.designs || [];
    for (const d of S.designs) S.designById[d.design_id] = d;
  } catch {
    /* the cover just draws without its artwork */
  }
}

/* ---------- stale signed URLs (A99) ----------

   Every photo and every piece of cover artwork is shown from a presigned
   storage URL with a deadline baked into it (A98). The page asks for those
   URLs once, when the book loads, and then holds them — so a long enough
   sitting leaves the browser with credentials that aged out in its hand.
   Nothing fails server-side; the images simply stop loading, and the only
   thing on screen is a broken icon.

   A98 made that rare by giving the URLs a day. This makes it recoverable:
   when an image fails, ask for fresh URLs once and redraw.

   ONE listener covers every image on every screen, including ones rendered
   later, because `error` on an <img> does not bubble but does CAPTURE. */

const SIGNED_URL = /[?&](Expires|X-Amz-Signature)=/;
/* The guards exist because "an image failed" is not the same as "the URL
   expired". An object that is genuinely gone fails every time, and a
   refresh that fires on every failure would be an endless loop pointed at
   our own API — the exact shape this codebase keeps finding (A85/A90/A92).
   So: one refresh at a time, one a minute at most, and a hard ceiling per
   page. After that the images stay broken, which is honest. */
const URL_REFRESH_COOLDOWN_MS = 60 * 1000;
const URL_REFRESH_MAX = 5;

let urlRefreshDoneAt = 0;
let urlRefreshing = null;
let urlRefreshCount = 0;

function onAssetError(e) {
  const el = e.target;
  if (!el || el.tagName !== 'IMG') return;
  // Only our signed storage URLs. Stickers and the background drawing are
  // served from this origin and a refresh would do nothing for them.
  if (!SIGNED_URL.test(el.currentSrc || el.getAttribute('src') || '')) return;
  refreshSignedUrls();
}

function refreshSignedUrls() {
  if (!S.creds || !S.book) return;
  if (urlRefreshing) return;
  if (urlRefreshCount >= URL_REFRESH_MAX) return;
  if (Date.now() - urlRefreshDoneAt < URL_REFRESH_COOLDOWN_MS) return;
  urlRefreshCount += 1;
  urlRefreshing = doRefreshSignedUrls().finally(() => {
    urlRefreshing = null;
    // From when it FINISHED: a slow refresh must not let the next one fire
    // the moment it lands.
    urlRefreshDoneAt = Date.now();
  });
}

async function doRefreshSignedUrls() {
  let changed = false;
  try {
    const r = await api.listPhotos(S.creds);
    const fresh = new Map((r.photos || []).map((p) => [p.photo_id, p]));
    for (const photo of S.photos) {
      const f = fresh.get(photo.photo_id);
      if (!f) continue;
      // URLs and nothing else. This is a CREDENTIAL refresh, not a state
      // resync: a photo still uploading must not be dropped because it is
      // missing from this response, and nothing the customer has arranged
      // may move because a thumbnail expired.
      if (f.display_url) photo.display_url = f.display_url;
      if (f.thumb_url) photo.thumb_url = f.thumb_url;
      changed = true;
    }
  } catch {
    /* offline, or the book is gone — leave the page exactly as it is */
  }

  try {
    const body = await api.coverDesigns(S.book.book_type || null);
    for (const d of body.designs || []) {
      const known = S.designById[d.design_id];
      // Mutated in place, not replaced: `S.designs` holds the same objects,
      // and swapping one here would leave the gallery pointing at the old.
      if (!known) continue;
      known.thumb_url = d.thumb_url;
      known.display_url = d.display_url;
      known.back_display_url = d.back_display_url;
      changed = true;
    }
  } catch { /* the cover just draws without its artwork */ }

  if (!changed) return;
  renderTray();
  // No `force`: renderCanvas declines to redraw while the customer is
  // typing, and a caption in progress is worth more than a thumbnail that
  // will come back on the next redraw anyway.
  renderCanvas();
  renderFilm();
  // The preview grid is drawn straight from a poll response rather than
  // from stored state, so re-polling IS its refresh.
  if ($('screen-preview').classList.contains('active')) pollPreview();
}

/* ---------- …and signed URLs that have NOT gone stale ----------

   The other half of the same fact. The server signs every address afresh
   each time it is asked for the photo list, so two answers a second apart
   name the same thumbnail by two different URLs — and to a browser a
   different URL is a different file. It has no way to know better.

   The list is asked for every second and a half while anything is
   uploading, and the tray, the page strip and the open pages are redrawn
   whenever a photo changes state. Taken at its word, each redraw sent the
   browser back for every picture it was already showing — every thumbnail
   and both open pages, once for each poll in which a photo had changed. On
   a phone connection, where photos arrive one at a time, that is as many
   rounds as there are photos, paid for in the customer's data, with the
   whole screen blinking white and filling in again each time.
   (`photoFingerprint` kept it down to once per change. This is what makes
   a change cost nothing.)

   So a photo keeps the address it is already being shown from for as long
   as the new one points at the same stored file. Compared by FILE, not by
   photo: if the server ever stores a different rendition under a different
   key, that is a different picture and its new address is taken.

   The addresses kept here do expire, a day after they were signed. That is
   the half above: the first image to fail asks for fresh ones, and
   `doRefreshSignedUrls` writes those straight onto the photos without
   coming through here — which is right, because by then the old address is
   the thing that is broken. */

/* The stored file a signed address points at: the address without its
   signature. */
function storedFile(url) {
  try {
    const u = new URL(url, location.href);
    return u.origin + u.pathname;
  } catch {
    return url;
  }
}

/* Replace `S.photos` with the server's list. Every place that takes a photo
   list from the server takes it through here. */
function adoptPhotos(fresh) {
  const held = new Map(S.photos.map((p) => [p.photo_id, p]));
  for (const photo of fresh) {
    const was = held.get(photo.photo_id);
    if (!was) continue;
    for (const key of ['thumb_url', 'display_url']) {
      if (was[key] && photo[key] && storedFile(was[key]) === storedFile(photo[key])) {
        photo[key] = was[key];
      }
    }
  }
  S.photos = fresh;
}

/* ---------- start screen ---------- */

/* Prices live in the backend .env (PRICE_MINOR_*); the editor only
   displays what the API reports, so both always match. */
async function loadPrices() {
  try {
    const r = await api.prices();
    S.prices = r.prices;
    S.tiers = r.tiers || null;
    S.sidesPerSheet = r.sides_per_sheet || 2;
    // Absent on an older backend, which only ever ran with real prices —
    // treat a missing flag as confirmed rather than shutting the shop.
    S.pricesConfirmed = r.confirmed !== false;
  } catch (e) { S.prices = null; S.tiers = null; }
  renderPrices();
  const banner = $('prices-draft');
  if (banner) banner.classList.toggle('hidden', S.pricesConfirmed !== false);
}

/* The customer buys sheets of paper; each sheet is printed on both sides,
   so a 16-sheet book is 32 designed pages (A63). Page count stays the unit
   everything below the picker speaks in. */
const sheetsToPages = (sheets) => sheets * (S.sidesPerSheet || 2);
const pagesToSheets = (pages) => Math.round(pages / (S.sidesPerSheet || 2));

function priceForPages(pages) {
  if (!S.prices) return null;
  // Keyed by sheet tier; books made before sheet-counting fall back to their
  // own page count, exactly as the backend prices them.
  return S.prices[String(pagesToSheets(pages))] || S.prices[String(pages)] || null;
}

function renderPrices() {
  for (const card of document.querySelectorAll('.tier')) {
    const sheets = Number(card.dataset.tier);
    const tier = (S.tiers || []).find((x) => x.sheets === sheets);
    const pages = tier ? tier.pages : sheetsToPages(sheets);
    card.dataset.pages = String(pages);
    const priceEl = card.querySelector('[data-tier-price]');
    if (priceEl) {
      const minor = tier ? tier.price_minor : priceForPages(pages);
      priceEl.textContent = minor ? fmtAmount(minor) : '';
    }
    const pagesEl = card.querySelector('[data-tier-pages]');
    if (pagesEl) pagesEl.textContent = t('start.pagesEq', { n: pages });
  }
  // The header tier picker speaks sheets too, but carries page counts.
  const sel = $('tier-select');
  if (sel && S.tiers) {
    const keep = sel.value;
    sel.innerHTML = '';
    for (const tier of S.tiers) {
      sel.append(h('option', { value: String(tier.pages) },
                   t('start.sheetsShort', { n: tier.sheets })));
    }
    if (keep) sel.value = keep;
  }
  if (S.book) {
    const minor = priceForPages(S.book.page_count);
    $('pv-price').textContent = minor ? fmtAmount(minor) : '';
  }
}

/* The start screen is three questions in order: what kind of book, how big,
   and which ready-made cover (A71). Only one is on screen at a time. */
const START_STEPS = ['type-step', 'tier-step', 'design-step'];

function showStartStep(which) {
  for (const id of START_STEPS) {
    $(id).classList.toggle('hidden', id !== which);
  }
  // Mark the rail: everything before the current step is done, the current
  // one is on, the rest are still to come. The third step is skipped when
  // the catalogue is empty, and the rail hides with it rather than showing
  // a step nobody will ever reach.
  const at = START_STEPS.indexOf(which);
  const rail = $('start-steps');
  if (!rail) return;
  for (const li of rail.children) {
    const i = START_STEPS.indexOf(`${li.dataset.step}-step`);
    li.classList.toggle('done', i < at);
    li.classList.toggle('on', i === at);
  }
}

/* The cover step only exists when there are covers. Called once the
   catalogue answers. */
function setCoverStepOffered(offered) {
  const li = $('start-steps') && $('start-steps').querySelector('[data-step="design"]');
  if (li) li.classList.toggle('hidden', !offered);
}

function showTypeStep() {
  S.bookType = null;
  S.pendingPages = null;
  showStartStep('type-step');
}

function pickBookType(type) {
  S.bookType = type;
  $('type-chosen').textContent =
    `${BOOK_TYPES[type].emoji} ${t(`type.${type}`)}`;
  showStartStep('tier-step');
}

/* Step 3: covers already designed for this occasion. The customer picks one
   and the book opens finished; "my own photo" leaves the cover plain. The
   step is skipped entirely when the catalogue has nothing to offer — an
   empty shelf is worse than no shelf. */
async function pickTier(pageCount) {
  S.pendingPages = pageCount;
  $('design-chosen').textContent = t('start.sheetsShort',
    { n: pagesToSheets(pageCount) });
  let designs = [];
  try {
    designs = (await api.coverDesigns(S.bookType)).designs || [];
  } catch {
    designs = [];   // the catalogue is a nicety, never a gate
  }
  S.designs = designs;
  for (const d of designs) S.designById[d.design_id] = d;
  setCoverStepOffered(designs.length > 0);
  if (!designs.length) {
    await startNewBook(pageCount, null);
    return;
  }
  const grid = $('design-grid');
  grid.innerHTML = '';
  for (const d of designs) {
    grid.append(h('button', {
      class: 'design-card', type: 'button',
      'data-design': d.slug, 'aria-label': d.name || d.slug,
      onclick: () => startNewBook(pageCount, d),
    }, h('img', { src: d.thumb_url, alt: '', loading: 'lazy' }),
       h('span', {}, d.name || '')));
  }
  $('design-empty').classList.add('hidden');
  showStartStep('design-step');
}

async function enterStart() {
  showScreen('start');
  showTypeStep();
  const offline = !(await api.health());
  $('api-offline').classList.toggle('hidden', !offline);
  for (const b of document.querySelectorAll('.tier, .btype')) b.disabled = offline;
  if (!offline && !S.prices) loadPrices();
  const creds = load('mb-book');
  const card = $('resume-card');
  if (creds && !offline) {
    card.classList.remove('hidden');
    $('resume-info').textContent = '';
    api.getBook(creds).then((b) => {
      $('resume-info').textContent = t('start.resumeInfo', { pages: b.page_count });
    }).catch(() => {
      card.classList.add('hidden');
      store('mb-book', null);
    });
  } else {
    card.classList.add('hidden');
  }
}

async function startNewBook(tier, design = null) {
  try {
    const b = await api.createBook(tier, S.bookType);
    S.creds = { book_id: b.book_id, edit_token: b.edit_token };
    store('mb-book', S.creds);
    S.book = b;
    S.photos = [];
    S.uploads = [];
    S.page = -1;
    S.sel = null;
    S.locked = false;
    const cover = S.book.layout.cover;
    const theme = BOOK_TYPES[S.bookType];
    if (theme && theme.bg) {
      // Colours only. A book starts with NO text on its cover: the occasion
      // used to prefill a title like "Our love story", and words nobody
      // asked for are exactly what a customer then has to work out how to
      // remove (A104). The title colour is still set, so that a title added
      // later reads against this background from the first character.
      cover.bg_color = theme.bg;
      cover.title_color = theme.titleColor;
      markDirty();
    }
    // A chosen design brings its own colours, so it is applied last.
    if (design) applyCoverDesign(design);
    enterEditor();
  } catch (e) {
    toast(e.code === 'NETWORK' ? t('err.network') : t('err.generic'), 'warn');
  }
}

async function resumeBook() {
  S.creds = load('mb-book');
  if (!S.creds) return;
  try {
    await refetchBook();
    S.uploads = [];
    S.page = S.locked ? -1 : firstEmptyPage();
    S.sel = null;
    enterEditor();
  } catch (e) {
    if (e.code === 'BOOK_EXPIRED' || e.status === 404) handleGone();
    else toast(t('err.network'), 'warn');
  }
}

/* The first page that still needs the customer's attention.
   "Empty" is not the only way a page can be unfinished: a placement whose
   photo is gone counts too. The server now strips those when a photo is
   deleted (A80), but books made before that fix — where the tidy-up autosave
   never landed — still carry them, and for those the old version of this
   sent the customer to page 1 while checkout complained about page 7. */
function pageNeedsPhoto(page) {
  if (!page.placements.length) return true;
  return page.placements.some((pl) => !photoById(pl.photo_id));
}

function firstEmptyPage() {
  const i = S.book.layout.pages.findIndex(pageNeedsPhoto);
  return i === -1 ? 0 : i;
}

/* ---------- editor screen ---------- */

function enterEditor() {
  showScreen('editor');
  $('tier-select').value = String(S.book.page_count);
  renderAll();
  // Once more now that everything is drawn: the first fit ran while the
  // tray and the banners were still being filled in.
  fitChrome();
  schedulePhotoPoll();
  refreshTelegramOffer();
  // Not awaited: the countdown is worth having and is never worth making
  // somebody wait for their own book (CR-003-7).
  loadCampaign();
}

/* "Remind me in Telegram" (Change 2).
 *
 * The server decides whether there is anything to offer: with no bot
 * username configured it answers `available: false` and the button stays
 * hidden, because a recovery link that lands nowhere is worse than no
 * recovery link — the customer learns the product is broken at the exact
 * moment they were deciding whether to come back.
 *
 * Failure here is silent on purpose. This is an extra; an editor that
 * showed an error because an optional convenience could not be offered
 * would be trading a working book for a broken one.
 */
async function refreshTelegramOffer() {
  const btn = $('btn-tg-remind');
  const done = $('tg-linked');
  btn.classList.add('hidden');
  done.classList.add('hidden');
  if (!S.creds) return;
  try {
    const r = await api.telegramLink(S.creds);
    S.tgAvailable = !!r.available;
    if (!r.available) return;
    if (r.linked) { done.classList.remove('hidden'); return; }
    btn.href = r.deep_link;
    btn.classList.remove('hidden');
  } catch (e) { /* an optional convenience never breaks the editor */ }
}

/* Order updates on Telegram, offered on the ORDER screen.
 *
 * The same mechanism as the editor's recovery button — a deep link that
 * attaches this chat to this book — but a different moment and different
 * words, because it is answering a different question. In the editor it
 * means "we will remind you"; here it means "we will tell you when your
 * book is on the press". CR-003-2 built those three messages and they
 * reached almost nobody: the only door to them was a button about an
 * unfinished draft.
 *
 * Silent on failure, like the editor's. Nothing here is worth breaking the
 * screen that shows somebody their order.
 */
async function refreshOrderTelegramOffer() {
  const card = $('or-tg');
  const done = $('or-tg-linked');
  card.classList.add('hidden');
  done.classList.add('hidden');
  // A customer looking their order up on another device holds the reference
  // and their phone, not the edit token — and the link is minted behind
  // that token. Nothing to offer them here, so nothing is shown.
  if (!S.creds) return;
  try {
    const r = await api.telegramLink(S.creds);
    S.tgAvailable = !!r.available;
    if (!r.available) return;
    if (r.linked) { done.classList.remove('hidden'); return; }
    $('or-tg-link').href = r.deep_link;
    card.classList.remove('hidden');
  } catch (e) { /* never break the order screen over an extra */ }
}

/* The same offer on the PREVIEW screen. They have just looked through the
 * whole book and are deciding; the bar button behind them is framed as draft
 * recovery. Reuses the deep link the bar already fetched rather than asking
 * again — the token is reused until it expires, so a second call would return
 * the same string for no reason.
 */
function refreshPreviewTelegramOffer() {
  const link = $('pv-tg');
  const bar = $('btn-tg-remind');
  // Shown exactly when the bar is: same availability, same not-yet-linked
  // condition, same href. If the bar has nothing to offer, neither has this.
  const offer = S.tgAvailable && !bar.classList.contains('hidden');
  if (offer) link.href = bar.getAttribute('href') || '';
  link.classList.toggle('hidden', !offer);
}

/* The customer's way back to the review form (CR-003-9).
 *
 * Hidden unless the ask has already gone out, because the server mints
 * nothing here: the timing of that one request is deliberate, and a customer
 * tapping a link out of curiosity must not consume it.
 */
async function refreshReviewOffer() {
  const card = $('or-review');
  card.classList.add('hidden');
  if (!S.creds) return;          // a lookup on another device holds no token
  try {
    const r = await api.reviewLink(S.creds);
    if (!r.available) return;
    $('or-review-link').href = r.url;
    $('or-review-link').textContent =
      t(r.submitted ? 'review.orderBtnAgain' : 'review.orderBtn');
    card.classList.remove('hidden');
  } catch (e) { /* never break the order screen over an extra */ }
}

/* The customer taps the button, leaves for Telegram, presses Start, and
   comes BACK to this tab. Without this they return to a button still
   offering what they have just done — so the editor re-asks whenever the
   tab regains focus, which is exactly when the answer may have changed. */
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if ($('screen-editor').classList.contains('active')) refreshTelegramOffer();
  // Pressing the deep link hands the tab to Telegram. Whether they went
  // through with it is only knowable when they come back.
  if ($('screen-order').classList.contains('active')) {
    refreshOrderTelegramOffer();
  }
});

function renderAll() {
  // Before anything measures the page's room: the language may have changed,
  // and with it whether the top bar fits in one row.
  fitBar();
  setTrayOpen(trayOpen());    // its label, in the language now in use
  applyLocked();
  // Which links are live, so the off-switches follow the book rather than
  // only appearing in the tab that happened to mint one.
  renderLinkState();
  updatePageLabel();
  renderTray();
  renderCanvas();
  renderFilm();
  setSave(S.dirty || S.saving ? 'saving' : 'saved');
}

function applyLocked() {
  $('locked-banner').classList.toggle('hidden', !S.locked);
  $('btn-view-order').classList.toggle('hidden', !load('mb-order'));
  for (const id of ['tier-select', 'btn-autofill', 'btn-add-text', 'btn-layout',
                    'btn-settings', 'file-input']) {
    $(id).disabled = S.locked;
  }
  $('btn-preview').disabled = false;
  $('upload-zone').classList.toggle('disabled', S.locked);
}

function updatePageLabel() {
  $('page-label').textContent =
    S.page === -1 ? t('page.cover')
      : S.page === BACK ? t('page.back')
        : t('page.n', { n: S.page + 1 });
  // The cover is a single fixed frame — layouts belong to inside pages.
  $('btn-layout').classList.toggle('hidden', S.locked);
  // Neither of these is offered where it would do nothing — a button you
  // can press that does nothing is worse than one you cannot (A85).
  //
  // `+ Text` belongs to inside pages alone (A92). The cover's words are its
  // title and subtitle, a block that already moves, rotates and restyles;
  // the cover itself carries no `texts` at all — not in the schema, not in
  // the print PDF, not in the preview — so the button has never done
  // anything there, on the front cover or on the back.
  $('btn-add-text').classList.toggle('hidden', S.page < 0 || S.locked);
  // Stickers DO print on the cover, so that one stays there; the back is
  // photos only (A91).
  $('btn-add-sticker').classList.toggle('hidden', S.page === BACK || S.locked);
  // Changing your mind about a ready-made cover: only on the cover,
  // and only when there is a catalogue to change it to.
  $('btn-cover-design').classList.toggle(
    'hidden', S.page !== -1 || S.locked || !S.designs.length);
  // The settings panel is about the cover's text and colours, so it is
  // offered on the cover and nowhere else — same rule as everything above
  // it (A85). Closing it on the way out stops it hanging over a page it
  // does not describe.
  $('btn-settings').classList.toggle('hidden', S.page !== -1 || S.locked);
  if (S.page !== -1 || S.locked) closeSettingsPop();
  /* `+ Title` is the way back. A cover with no title now shows nothing at
     all where the title would be (A104), which is honest but would have
     left no way to add one by hand — you could only reach it through the
     settings panel. This is the cover's version of `+ Text`, and it appears
     for exactly as long as there is no title to add. */
  $('btn-add-title').classList.toggle(
    'hidden', S.page !== -1 || S.locked || coverHasTitle(S.book.layout.cover));
}

/* What is actually missing, counted the way the layout consumes photos: a
   grid page eats four, a photo across the fold fills two (A65). */
function bookProgress() {
  const pages = S.book.layout.pages;
  const used = new Set();
  for (const page of pages) {
    for (const pl of page.placements) used.add(pl.photo_id);
  }
  if (S.book.layout.cover.photo_id) used.add(S.book.layout.cover.photo_id);
  const empty = pages.filter((p) => !p.placements.length).length;
  const unplaced = S.photos.filter(
    (p) => USABLE.has(p.status) && !used.has(p.photo_id)).length;
  return { empty, unplaced, shortfall: Math.max(0, empty - unplaced) };
}

function updateEligibility() {
  const { empty, shortfall } = bookProgress();
  const el = $('elig-banner');
  el.classList.toggle('hidden', empty === 0);
  if (shortfall > 0) el.textContent = t('elig.need', { n: shortfall });
  else if (empty > 0) el.textContent = t('elig.place', { n: empty });
}

/* ---------- the campaign countdown (CR-003-7, CR-003-8) ---------- */

/* Fetched once per editor session and rendered from the SERVER's numbers.
 * Nothing here computes a date: "order within 6 days" is a promise about a
 * printer's schedule, and a browser's clock belongs to the browser.
 *
 * Silence is the default. No campaign configured, or a request that fails,
 * and the banner simply does not appear — it is never filled with a guess.
 */
async function loadCampaign() {
  let body;
  try {
    body = await api.campaign();
  } catch (e) {
    return;                       /* no banner rather than a wrong one */
  }
  S.campaign = body && body.campaign;
  /* Whether this deployment can make links that work outside it. Without
     PUBLIC_BASE_URL a share link is the text `/s/abc`, which is not a link
     in a chat window — so the buttons hide rather than hand somebody a
     broken one, exactly as the Telegram offer does (Change 2). */
  const sharing = body && body.sharing;
  if (sharing && sharing.available === false) {
    $('btn-share').classList.add('hidden');
    $('btn-contrib').classList.add('hidden');
  }
  renderCampaign();
}

function renderCampaign() {
  const el = $('campaign-banner');
  const c = S.campaign;
  if (!c) { el.classList.add('hidden'); return; }

  const parts = [];
  if (c.days_left === 0) parts.push(t('campaign.lastDay', { label: c.label }));
  else parts.push(t('campaign.days', { n: c.days_left, label: c.label }));

  /* Places remaining appears ONLY when the server sent a number. It is
     real paid orders against a ceiling somebody set after speaking to the
     printer; if there is no ceiling there is no number, and inventing one
     here would be the exact practice this product refuses. */
  if (typeof c.places_left === 'number') {
    parts.push(c.places_left > 0
      ? t('campaign.places', { n: c.places_left, of: c.capacity })
      : t('campaign.full', { label: c.label }));
  }
  el.textContent = parts.join(' · ');
  el.classList.toggle('warn', c.sold_out || c.days_left <= 2);
  el.classList.remove('hidden');
}

/* ---------- tray ---------- */

/* An upload's card as last drawn — the tray is redrawn whole each time, so
   this is how startUploads() finds the one to scroll to. */
const jobCards = new WeakMap();

function renderTray() {
  updateEligibility();
  $('tray-count').textContent = t('tray.count', { ready: usableCount() });
  const none = S.locked || S.photos.length === 0;
  $('btn-delete-all').classList.toggle('hidden', none || S.selecting);
  $('btn-select-mode').classList.toggle('hidden', none);
  $('btn-select-mode').classList.toggle('active', S.selecting);
  const delSel = $('btn-delete-sel');
  delSel.classList.toggle('hidden', !S.selecting);
  delSel.textContent = t('tray.deleteSel', { n: S.selected.size });
  delSel.disabled = S.selected.size === 0;
  const grid = $('tray-grid');
  grid.innerHTML = '';
  const placed = placedIds();
  const known = new Set(S.photos.map((p) => p.photo_id));

  // A job's card stands in for its photo only until the server lists that
  // photo. From then on the server's card IS the photo and the job is over —
  // so it is forgotten here, not merely skipped. Skipped, it waited behind
  // its photo for as long as the page stayed open, and the moment that photo
  // was deleted it stepped back out: a spinner saying "Processing…" where
  // the picture had been, with no × on it, until the next reload.
  S.uploads = S.uploads.filter((job) => !(job.photo_id && known.has(job.photo_id)));

  for (const p of S.photos) {
    const card = h('div', {
      class: 'ph-card' + (USABLE.has(p.status) ? '' : ' pending')
        + (S.selecting && S.selected.has(p.photo_id) ? ' picked' : ''),
      title: p.width && p.height ? `${p.width}×${p.height} px` : null,
      draggable: USABLE.has(p.status) && !S.locked && !S.selecting ? 'true' : null,
      ondragstart: (e) => e.dataTransfer.setData('text/mb-photo', p.photo_id),
      onclick: () => {
        if (S.locked) return;
        if (S.selecting) {
          if (S.selected.has(p.photo_id)) S.selected.delete(p.photo_id);
          else S.selected.add(p.photo_id);
          renderTray();
          return;
        }
        if (USABLE.has(p.status)) placePhoto(p);
      },
    });
    if (p.thumb_url) {
      card.append(h('img', { src: p.thumb_url, alt: '', loading: 'lazy' }));
    }
    if (p.status === 'failed' || ingestStuck(p)) {
      card.append(h('span', { class: 'badge err' }, t('tray.failed')));
      // `error` is a stable code from the ingest worker, translated here.
      // An unknown code says nothing rather than showing the customer a
      // raw identifier — a new server reason must never print as debris.
      const key = `photoerr.${p.error}`;
      if (p.error && has(key)) card.append(h('span', { class: 'ph-why' }, t(key)));
    } else if (INGESTING.has(p.status)) {
      card.append(h('span', { class: 'spin' }));
    } else {
      if (p.status === 'duplicate') card.append(h('span', { class: 'badge' }, t('tray.duplicate')));
      // The server badge asks "would this fill a whole page?", which is only
      // a warning about the biggest thing the photo could be asked to do —
      // hence "small", not "bad" (A68).
      if (p.resolution_status && p.resolution_status !== 'ok') {
        // A RAW file that came out small is a different story from a small
        // JPEG, and telling it the same way would be misleading: the sharp
        // version IS inside the file they gave us, in a form we cannot
        // decode. So the hint names the fix rather than blaming the photo.
        const raw = p.mime_original === 'image/x-adobe-dng';
        card.append(h('span', {
          class: 'badge warn',
          title: t(raw ? 'tray.rawPreviewHint' : 'tray.lowresHint'),
        }, t(raw ? 'tray.rawPreview' : 'tray.lowres')));
      }
      if (placed.has(p.photo_id)) card.append(h('span', { class: 'badge ok' }, '✓'));
    }
    // Somebody else's photograph (CR-003-6). Flagged wherever it appears,
    // because the owner is about to decide which pictures go in a book they
    // are paying for and needs to know which ones they did not take. The
    // name is whatever the contributor typed, and is shown as a title
    // rather than as a badge so a long one cannot break the tile.
    if (p.contributed) {
      card.append(h('span', {
        class: 'badge contrib',
        title: p.contributor_name
          ? t('contrib.fromNamed').replace('{name}', p.contributor_name)
          : t('contrib.from'),
      }, p.contributor_name || t('contrib.fromShort')));
    }
    if (!S.locked) {
      card.append(h('button', {
        class: 'ph-del', 'aria-label': t('tool.remove'),
        onclick: (e) => { e.stopPropagation(); removePhoto(p); },
      }, cross()));
    }
    grid.append(card);
  }

  // Uploads in progress, AFTER the photos: the server lists photos in the
  // order they arrived, so the end of the tray is where each of these is
  // about to turn into its photo. They used to be drawn first, so a card
  // appeared at the top, vanished, and the photo turned up at the bottom —
  // on a phone, below the edge of the tray, where a new photo looked like
  // one that had not arrived. startUploads() scrolls the tray down to them.
  for (const job of S.uploads) {
    const card = h('div', { class: `ph-card job ${job.status}` });
    if (job.status === 'failed') {
      card.append(h('span', { class: 'badge err' }, t('tray.failed')));
      // Why, not just that. A red card saying nothing is how somebody with
      // a .dng ends up asking whether the site is broken (A103).
      if (job.why) card.append(h('span', { class: 'ph-why' }, t(`upload.why.${job.why}`)));
      card.append(h('button', {
        class: 'ph-del', 'aria-label': t('tool.remove'),
        onclick: (e) => {
          e.stopPropagation();
          S.uploads = S.uploads.filter((j) => j !== job);
          renderTray();
        },
      }, cross()));
    } else {
      card.append(h('span', { class: 'spin' }), h('span', { class: 'badge' }, t('tray.processing')));
    }
    card.append(h('span', { class: 'ph-name' }, job.name));
    jobCards.set(job, card);
    grid.append(card);
  }
}

async function removePhoto(p) {
  if (!confirm(t('confirm.deletePhoto'))) return;
  try {
    await api.deletePhoto(S.creds, p.photo_id);
  } catch (e) {
    toast(t('err.generic'), 'warn');
    return;
  }
  S.photos = S.photos.filter((x) => x.photo_id !== p.photo_id);
  let touched = false;
  for (const page of S.book.layout.pages) {
    const before = page.placements.length;
    page.placements = page.placements.filter((pl) => pl.photo_id !== p.photo_id);
    touched = touched || page.placements.length !== before;
  }
  if (S.book.layout.cover.photo_id === p.photo_id) {
    S.book.layout.cover.photo_id = null;
    touched = true;
  }
  if (touched) markDirty();
  renderAll();
}

async function deletePhotoIds(ids, btn) {
  btn.disabled = true;
  const queue = [...ids];
  let failed = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (;;) {
      const id = queue.shift();
      if (!id) return;
      try {
        await api.deletePhoto(S.creds, id);
      } catch (e) {
        failed += 1;
      }
    }
  }));
  try {
    const r = await api.listPhotos(S.creds);
    adoptPhotos(r.photos);
  } catch (e) { /* keep local view; poll will catch up */ }
  const remaining = new Set(S.photos.map((p) => p.photo_id));
  let touched = false;
  for (const page of S.book.layout.pages) {
    const before = page.placements.length;
    page.placements = page.placements.filter((pl) => remaining.has(pl.photo_id));
    if (page.placements.length !== before) touched = true;
  }
  if (S.book.layout.cover.photo_id && !remaining.has(S.book.layout.cover.photo_id)) {
    S.book.layout.cover.photo_id = null;
    touched = true;
  }
  S.sel = null;
  S.selected.clear();
  S.selecting = false;
  if (touched) markDirty();
  btn.disabled = false;
  if (failed) toast(t('err.generic'), 'warn');
  renderAll();
}

async function deleteAllPhotos() {
  if (S.locked || !S.photos.length) return;
  if (!confirm(t('confirm.deleteAll'))) return;
  S.uploads = [];
  await deletePhotoIds(S.photos.map((p) => p.photo_id), $('btn-delete-all'));
}

async function deleteSelectedPhotos() {
  if (S.locked || !S.selected.size) return;
  if (!confirm(t('confirm.deleteSel', { n: S.selected.size }))) return;
  await deletePhotoIds([...S.selected], $('btn-delete-sel'));
}

function schedulePhotoPoll() {
  if (S.photoTimer) return;
  S.photoTimer = setTimeout(pollPhotos, 1500);
}

function ingestStuck(p) {
  return INGESTING.has(p.status)
    && Date.now() - (S.pendingSince.get(p.photo_id) || Date.now()) >= INGEST_STALL_MS;
}

// Statuses only — presigned thumb URLs differ on every response, so they
// must stay out of this or every poll would count as a change.
function photoFingerprint() {
  return S.photos.map((p) =>
    `${p.photo_id}:${p.status}:${p.resolution_status || ''}:${ingestStuck(p) ? 1 : 0}`).join('|');
}

async function pollPhotos() {
  S.photoTimer = null;
  if (!S.creds) return;
  const before = photoFingerprint();
  try {
    const r = await api.listPhotos(S.creds);
    adoptPhotos(r.photos);
  } catch (e) { /* transient; next poll retries */ }
  const now = Date.now();
  for (const p of S.photos) {
    if (!INGESTING.has(p.status)) {
      S.pendingSince.delete(p.photo_id);
    } else if (!S.pendingSince.has(p.photo_id)) {
      // Seed from the server timestamp so photos that stalled before this
      // page load are flagged immediately, not 3 minutes from now.
      const started = Date.parse(p.uploaded_at || '');
      S.pendingSince.set(p.photo_id, Number.isFinite(started) ? started : now);
    }
  }
  // Re-render only on real change. (It used to cost a re-fetch of every
  // thumbnail as well, when each list brought fresh addresses with it —
  // see `adoptPhotos`. Rebuilding the tray is still not free.)
  if (photoFingerprint() !== before) {
    S.pollIdle = 0;
    if ($('screen-editor').classList.contains('active')) {
      renderTray();
      renderFilm();
      renderCanvas();
    }
  } else {
    S.pollIdle += 1;
  }
  const busy = S.photos.some((p) => INGESTING.has(p.status) && !ingestStuck(p))
    || S.uploads.some((j) => j.status === 'queued' || j.status === 'uploading');
  if (busy) {
    // Back off while nothing changes: 1.5s -> 3s -> ... -> 10s max.
    S.photoTimer = setTimeout(pollPhotos, Math.min(1500 * (S.pollIdle + 1), 10000));
  }
}

function startUploads(files) {
  if (S.locked || !files || !files.length) return;
  const jobs = makeJobs([...files]);
  S.uploads.push(...jobs);
  setTrayTab('photos');       // the cards about to appear are in it
  renderTray();
  // Once, now. Not on every redraw while they upload: someone who scrolls
  // back up to pick a photo must not be dragged down again.
  const first = jobCards.get(jobs[0]);
  if (first) revealInPane($('tray-photos'), first);
  runJobs(jobs, S.creds, () => { renderTray(); schedulePhotoPoll(); })
    .then(() => schedulePhotoPoll());
  schedulePhotoPoll();
}

/* ---------- placing ---------- */

function placePhoto(p) {
  if (S.page === -1) {
    S.book.layout.cover.photo_id = p.photo_id;
    markDirty();
    renderCanvas();
    renderTray();
    return;
  }
  placeOnPage(p.photo_id, S.page, true);
}

function placeOnPage(photoId, index, advance, slotIdx = null) {
  const page = pageDoc(index);
  const slots = pageSlots(page);
  const wasEmpty = page.placements.length === 0;
  const shot = (slot) => ({ photo_id: photoId, ...slot, rotation: 0, fit: 'cover' });
  if (slotIdx !== null && slotIdx < page.placements.length) {
    page.placements[slotIdx] = shot(slots[slotIdx]);          // replace that photo
  } else if (page.placements.length < slots.length) {
    page.placements.push(shot(slots[page.placements.length])); // next empty slot
  } else {
    // Page is full: replace the selected photo, else the last one.
    const target = S.sel && S.sel.kind === 'placement' ? S.sel.idx : slots.length - 1;
    page.placements[target] = shot(slots[target]);
  }
  markDirty();
  // Only move on once this page has nothing left to fill.
  // Never advance off the back cover: it is the end of the book, and the
  // search below would wrap round to page 1.
  if (advance && index >= 0 && wasEmpty && page.placements.length >= slots.length) {
    const next = S.book.layout.pages.findIndex(
      (pg, i) => i > index && pg.placements.length === 0);
    if (next !== -1) S.page = next;
  }
  S.sel = null;
  updatePageLabel();
  renderCanvas();
  renderFilm();
  renderTray();
}


/* ---------- spreads: two facing pages ---------- */

/* Bound, page 1 stands alone on the right; after that pages pair up
   (2,3), (4,5)... In zero-based indices page 0 is alone, then (1,2),
   (3,4)... A photo may run across the fold of any real pair (A65). */
/* The back cover sits after the last page in the filmstrip (A91). Negative
   like the cover, so "is this a real page?" stays `index >= 0` everywhere. */
const BACK = -2;
const NOTHING = Object.freeze([]);

/* The back panel, shaped like a page so every page-level function works on
   it unchanged. A live VIEW, not a copy: `placements` is the real array, and
   the colour reads and writes the cover's own, because the back and the
   front are one printed sheet in one colour.

   `texts` and `stickers` are frozen empties — the back holds photos only,
   and freezing means a stray push throws here rather than being silently
   dropped on the way to the server. */
function backAsPage() {
  const cover = S.book.layout.cover;
  if (!cover.back) cover.back = { layout: 'full', placements: [] };
  if (!cover.back.placements) cover.back.placements = [];
  const back = cover.back;
  return {
    index: BACK,
    get bg_color() { return cover.bg_color || '#ffffff'; },
    set bg_color(v) { cover.bg_color = v; },
    get layout() { return back.layout || 'full'; },
    set layout(v) { back.layout = v; },
    get placements() { return back.placements; },
    set placements(v) { back.placements = v; },
    get texts() { return NOTHING; },
    get stickers() { return NOTHING; },
  };
}

/* The page-like document at a filmstrip index. */
function pageDoc(index = S.page) {
  return index === BACK ? backAsPage() : S.book.layout.pages[index];
}

function facingPage(index) {
  if (index < 1) return -1;                     // page 1 has no partner
  const partner = index % 2 === 1 ? index + 1 : index - 1;
  return partner < S.book.layout.pages.length ? partner : -1;
}

const isLeftPage = (index) => index % 2 === 1;

/* Page 1 is a right-hand page bound on its left; left-hand pages are bound
   on the right. The strip covers the bleed plus the gutter allowance. */
function gutterGuide(index) {
  // The back cover hinges on its RIGHT edge — the spine sits between it and
  // the front panel. Inside pages alternate; the back never does.
  const boundRight = index === BACK ? true : isLeftPage(index);
  return h('div', {
    class: 'guide gutter ' + (boundRight ? 'bound-right' : 'bound-left'),
    style: `width:${pct(BLEED + GUTTER, CANVAS_W)}`,
  });
}

/* The full-spread rectangle as this page sees it: the photo starts at the
   left page's bleed edge, so the right page holds the same rectangle
   shifted back by one trim width. */
function spreadRect(index) {
  return {
    x_mm: isLeftPage(index) ? -BLEED : -BLEED - TRIM_W,
    y_mm: -BLEED,
    w_mm: 2 * TRIM_W + 2 * BLEED,
    h_mm: TRIM_H + 2 * BLEED,
  };
}

const spreadHalf = (page, id) =>
  (page ? page.placements.find((pl) => pl.spread_id === id) : null) || null;

/* Make the selected photo run across the fold: both pages carry the same
   photo, cropped as one, each showing the half that falls on it. */
function spanAcrossFold(pl) {
  const partnerIdx = facingPage(S.page);
  if (partnerIdx === -1 || S.locked) return;
  const page = S.book.layout.pages[S.page];
  const partner = S.book.layout.pages[partnerIdx];
  const id = `sp${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const shared = {
    photo_id: pl.photo_id, rotation: 0, fit: 'cover',
    zoom: pl.zoom || 1, focus_x: pl.focus_x ?? 0.5, focus_y: pl.focus_y ?? 0.5,
    spread_id: id,
  };
  // A spread photo owns both pages outright.
  page.layout = 'full';
  partner.layout = 'full';
  page.placements = [{ ...shared, ...spreadRect(S.page) }];
  partner.placements = [{ ...shared, ...spreadRect(partnerIdx) }];
  S.sel = { kind: 'placement', idx: 0 };
  markDirty();
  renderCanvas(true);
  renderFilm();
  renderTray();
}

/* Back to a photo on this page alone; the facing page is left empty. */
function unspanFold(pl) {
  const partnerIdx = facingPage(S.page);
  const partner = partnerIdx === -1 ? null : S.book.layout.pages[partnerIdx];
  const other = spreadHalf(partner, pl.spread_id);
  if (other) partner.placements.splice(partner.placements.indexOf(other), 1);
  const page = S.book.layout.pages[S.page];
  pl.spread_id = null;
  Object.assign(pl, pageSlots(page)[0]);
  markDirty();
  renderCanvas(true);
  renderFilm();
  renderTray();
}

/* Keep the far half of a spread photo in step with the one being edited. */
function syncSpreadHalf(pl) {
  if (!pl.spread_id) return;
  const partnerIdx = facingPage(S.page);
  if (partnerIdx === -1) return;
  const other = spreadHalf(S.book.layout.pages[partnerIdx], pl.spread_id);
  if (!other) return;
  other.zoom = pl.zoom;
  other.focus_x = pl.focus_x;
  other.focus_y = pl.focus_y;
  other.photo_id = pl.photo_id;
  Object.assign(other, spreadRect(partnerIdx));
}

/* ---------- canvas ---------- */

const pct = (mm, total) => `${((mm) / total) * 100}%`;

function canvasScale() {   // px per mm
  return $('page-canvas').clientWidth / CANVAS_W;
}

/* ---------- fitting the editor to the window ---------- */

/* How wide the page is drawn: as wide as the room between the tool row and
   the page strip allows — MEASURED.

   It used to be a guess written in the stylesheet: the window's height less
   250px for everything that is not the page (430px on a phone). The real
   figure is not a constant. It depends on the language, on whether a banner
   is up, on how the top bar wrapped and on what is selected; on a 375px
   phone it was past 500. Wherever the guess fell short the page was drawn
   bigger than its area and lay on top of the tools above it and the page
   strip below — on that phone, a tap on "+ Text" landed on the photograph.

   So the area is measured and the page is told its width, as `--page-w` on
   the area itself. Nothing about the area depends on the page (it is a flex
   item with a zero basis and no minimum), so this cannot chase its own
   tail.

   `--mm` goes with it: one millimetre of page, in px. Photos, stickers and
   guides are placed in percentages of the page and need no telling; type is
   the one thing sized in absolute units, and `ptSize()` writes it in terms
   of `--mm` — so when the page changes width the type follows in the same
   layout pass, with nothing redrawn and nothing left behind at the old
   size. (It used to be px worked out from a measurement taken while the
   page was drawn — before the facing page was added and the page halved —
   and stayed nearly twice too big until something else redrew it.) */
let fittedPageW = 0;

function fitPage() {
  const wrap = $('canvas-wrap');
  const box = wrap.getBoundingClientRect();
  const cs = getComputedStyle(wrap);
  const w = box.width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const hgt = box.height - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  if (!(w > 0 && hgt > 0)) return;          // the editor is not on screen
  const across = wrap.classList.contains('spread') ? 2 : 1;
  // Whole px: a page 181.4px wide would put every guide on a blurred edge.
  const pageW = Math.max(1, Math.floor(Math.min(w / across, (hgt * CANVAS_W) / CANVAS_H)));
  if (pageW === fittedPageW) return;
  fittedPageW = pageW;
  wrap.style.setProperty('--page-w', `${pageW}px`);
  wrap.style.setProperty('--mm', `${pageW / CANVAS_W}px`);
}

/* Type on the page, in the page's own millimetres (see `fitPage`). */
const ptSize = (pt) => `calc(var(--mm) * ${Math.round(pt * PT_MM * 1e4) / 1e4})`;

/* The top bar: one row where one row holds it, two where it does not.

   On a phone it never does, and it used to wrap into as many rows as it
   took — four, 163px of a 667px screen, before the page got anything. On a
   laptop it did not wrap at all: it scrolled sideways, so in Russian at
   1280px "Preview & order" hung off the right-hand edge, the one button
   that must never be half-visible.

   Measured rather than switched at a width, because whether it fits depends
   on the language and on which buttons this book has. The save indicator is
   left out of the sum on purpose (it has a fixed minimum and gives way
   first): otherwise "Saving…" turning into "Saved" could flip the bar
   between one row and two at exactly the wrong width, and the page would
   jump every time the book was saved. */
function fitBar() {
  const bar = document.querySelector('.ed-bar');
  if (!bar.getClientRects().length) return;
  const lang = $('ed-lang-select');
  const more = bar.querySelector('.ed-more');
  const swipedTo = more.scrollLeft;
  lang.style.width = '';                   // its own width while this decides
  bar.classList.remove('tight', 'rows2');
  const tooMuch = () => bar.scrollWidth > bar.clientWidth + 1;
  if (tooMuch()) {
    bar.classList.add('tight');            // closer together, no brand name
    if (tooMuch()) {
      bar.classList.remove('tight');       // two rows have room for both
      bar.classList.add('rows2');
      fitLangSelect(lang);
    }
  }
  // Deciding takes the second row apart for a moment, and this runs after
  // things that have nothing to do with the bar (a photo deleted, the page
  // count changed from this very row). Chromium hands the row back where it
  // had been swiped to; nothing promises that every browser does.
  if (more.scrollLeft !== swipedTo) more.scrollLeft = swipedTo;
  hintScroll(more);
}

/* On the two-row bar the language picker is as wide as the language it is
   showing. Left alone a <select> is as wide as its LONGEST option, so the
   one saying "English" was 131px wide on account of "Qaraqalpaqsha" — and in
   a row that has to keep the language and the Telegram reminder on a phone's
   screen, those 50px are whether auto-place is on it too or a swipe away.

   Measured with a one-option copy of itself, put where the real one is so
   that the same rules style it: nothing else knows how wide this browser
   draws a select and its arrow. (The stylesheet caps the result; see
   .rows2 #ed-lang-select.) */
function fitLangSelect(sel) {
  const chosen = sel.options[sel.selectedIndex];
  if (!chosen) return;
  const one = document.createElement('select');
  one.className = sel.className;
  one.tabIndex = -1;
  one.setAttribute('aria-hidden', 'true');
  one.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none';
  one.append(new Option(chosen.text));
  sel.after(one);
  const w = one.getBoundingClientRect().width;
  one.remove();
  if (w > 0) sel.style.width = `${Math.ceil(w)}px`;
}

/* The tool row is ONE row, always, and always the same height.

   It used to wrap. Select a photo and its tools arrived as a second row —
   a third in Russian — and every row came out of the page's room. With the
   page sized by guess it simply covered them; with the page fitted to its
   room it would shrink instead, and it would do so the moment a drag began
   (dragging selects), pulling the photo out from under the finger. A row
   whose height never changes makes the question go away.

   So when the page's tools and the selection's tools do not both fit:
   first the colour buttons lose their labels (.tight); if that is not
   enough, the selection's tools take the row (.ctx) with a tick to hand it
   back, and the row scrolls sideways if even they are too many. On a wide
   window nothing changes — both sets sit side by side as they always did. */
function fitTools() {
  const row = document.querySelector('.stage-toolbar');
  row.classList.remove('tight', 'ctx');
  const tooMany = () => row.scrollWidth > row.clientWidth + 1;
  if (!tooMany()) return;
  row.classList.add('tight');
  if (!$('sel-toolbar').classList.contains('hidden') && tooMany()) row.classList.add('ctx');
}

/* A row that scrolls sideways says so, by fading at the end that has more.
   Without it a row that happens to end between two buttons looks complete,
   and whatever is past the edge might as well not exist. */
function hintScroll(el) {
  if (!el) return;
  const max = el.scrollWidth - el.clientWidth;
  el.classList.toggle('more-left', el.scrollLeft > 2);
  el.classList.toggle('more-right', el.scrollLeft < max - 2);
}

/* Bring `item` into view inside a sideways-scrolling `row` — and nothing
   else. `scrollIntoView` would also scroll every ancestor that can scroll,
   which now includes the editor's main area on a screen too short to hold
   it all. */
function revealInRow(row, item) {
  const r = row.getBoundingClientRect(), i = item.getBoundingClientRect();
  if (i.left < r.left) row.scrollLeft -= r.left - i.left + 8;
  else if (i.right > r.right) row.scrollLeft += i.right - r.right + 8;
}

/* The same for a pane that scrolls up and down. An item that is at least
   half in view is left where it is: it can be seen, and moving it would
   scroll away whatever is above it — for the first photos of a new book,
   that is the "Add photos" button they were just added with. One that has
   to move goes to the top, so that what comes after it shows as well. */
function revealInPane(pane, item) {
  const p = pane.getBoundingClientRect(), i = item.getBoundingClientRect();
  const showing = Math.min(i.bottom, p.bottom) - Math.max(i.top, p.top);
  if (showing >= i.height / 2) return;
  pane.scrollTop += i.top - p.top - 6;
}

function fitChrome() {
  if (!$('screen-editor').classList.contains('active')) return;
  if (typing && !compact()) closeTypeBar();     // turned on its side mid-word
  fitBar();
  fitTools();
  fitPage();
}

function watchLayout() {
  window.addEventListener('resize', fitChrome);
  // The interface font arrives after the first paint and is not the width
  // of the one that stood in for it: whatever was measured before then —
  // whether the bar fits in a row, how wide the language picker is — was
  // measured in the wrong letters.
  if (document.fonts && document.fonts.addEventListener) {
    document.fonts.addEventListener('loadingdone', fitChrome);
  }
  const more = document.querySelector('.ed-more');
  more.addEventListener('scroll', () => hintScroll(more), { passive: true });
  // A mouse wheel turns these rows too. A trackpad or a finger already can;
  // a plain wheel only scrolls down, and there is no down to scroll.
  for (const row of [more, document.querySelector('.stage-toolbar')]) {
    row.addEventListener('wheel', (e) => {
      if (row.scrollWidth <= row.clientWidth || e.shiftKey) return;
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      row.scrollLeft += e.deltaY;
      e.preventDefault();
    }, { passive: false });
  }
  if (!('ResizeObserver' in window)) return;   // window resizes still fit
  // The page's room changes without the window changing: a banner arrives,
  // the bar goes to two rows. Only the page is fitted from here — it is
  // inside the area being watched, so the watch cannot set itself off.
  new ResizeObserver(() => {
    if (S.dragging) {
      // Not under a finger. Fit when it lifts.
      window.addEventListener('pointerup', fitPage, { once: true });
      window.addEventListener('pointercancel', fitPage, { once: true });
      return;
    }
    fitPage();
  }).observe($('canvas-wrap'));
  // The bar's own contents change after the page loads (the Telegram button
  // appears, a link is switched off). While it is one row the group is as
  // wide as what is in it, so this fires when that grows. Next frame, not
  // now: re-laying out the thing being watched from inside its own watch is
  // what the browser calls a loop.
  new ResizeObserver(() => requestAnimationFrame(() => {
    if ($('screen-editor').classList.contains('active')) { fitBar(); }
  })).observe(more);
}

/* Pointer event -> trim-origin mm coordinates on the page canvas. */
function evToMM(e) {
  const r = $('page-canvas').getBoundingClientRect();
  const s = r.width / CANVAS_W;
  return { x: (e.clientX - r.left) / s - BLEED, y: (e.clientY - r.top) / s - BLEED };
}

function focusSelText() {
  // Synchronous: the box exists as soon as renderCanvas returns, and typing
  // may start immediately after the tap that created it.
  if (compact()) { openTypeBar(); return; }
  const el = document.querySelector('.textbox.sel .textbox-content');
  if (!el) return;
  el.focus();
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

function canvasEditingFocus() {
  const a = document.activeElement;
  if (!a) return false;
  // Canvas text/caret, colour tools, and the selection toolbar all hold live
  // references into the layout tree — don't rebuild under them. The type bar
  // is the same thing by another route: on a phone it is where the caret is
  // while page text is being typed.
  return ['page-canvas', 'page-tools', 'sel-toolbar', 'type-bar']
    .some((id) => $(id).contains(a));
}

function renderCanvas(force) {
  if (!force && canvasEditingFocus()) return;   // don't yank the caret mid-typing
  const canvas = $('page-canvas');
  canvas.innerHTML = '';
  updatePageLabel();
  if (S.page === -1) renderCover(canvas);
  else renderPage(canvas);        // the back panel included: it is page-shaped
  renderFacingPage();
  renderPageTools();
  renderSelToolbar();
}

/* The facing page, shown beside the one being edited so the spread reads as
   the customer will hold it. It is a picture, not an editor: tapping it
   moves editing there. */
function renderFacingPage() {
  const wrap = $('canvas-wrap');
  const partnerIdx = S.page < 0 ? -1 : facingPage(S.page);
  wrap.classList.toggle('spread', partnerIdx !== -1);
  if (partnerIdx !== -1) wrap.classList.toggle('flip', !isLeftPage(S.page));
  // One page or two has just been decided, and with it how wide a page is.
  // Now, not when the browser next gets round to telling us: whatever reads
  // the page's size in the rest of this turn must read the new one.
  fitPage();
  const old = $('facing-canvas');
  if (old) old.remove();
  if (partnerIdx === -1) return;

  const el = h('div', { class: 'page-canvas facing', id: 'facing-canvas',
                        title: t('spread.goFacing') });
  el.style.background = S.book.layout.pages[partnerIdx].bg_color || '#ffffff';
  el.addEventListener('click', () => {
    S.page = partnerIdx;
    S.sel = null;
    renderCanvas(true);
    renderFilm();
  });
  wrap.append(el);
  renderStaticPage(el, S.book.layout.pages[partnerIdx]);
  el.append(h('div', { class: 'facing-label' },
              t('spread.page', { n: partnerIdx + 1 })));
}

/* Draw a page's content with no handles and no handlers — used for the
   facing page, whose job is to show the join, not to be edited. */
function renderStaticPage(el, page) {
  el.append(gutterGuide(page.index));
  for (const pl of page.placements) {
    const box = h('div', { class: 'placement' });
    placeRect(box, pl);
    const photo = photoById(pl.photo_id);
    if (photo && photo.display_url) {
      box.append(h('img', { src: photo.display_url, alt: '', draggable: 'false' }));
    }
    el.append(box);
    applyCrop(box, pl);
  }
  for (const st of page.stickers || []) {
    const sticker = h('div', { class: 'sticker' });
    sticker.style.left = pct(st.x_mm + BLEED - st.w_mm / 2, CANVAS_W);
    sticker.style.top = pct(st.y_mm + BLEED - st.w_mm / 2, CANVAS_H);
    sticker.style.width = pct(st.w_mm, CANVAS_W);
    if (st.rotation) sticker.style.transform = `rotate(${st.rotation}deg)`;
    sticker.append(h('img', { src: `stickers/${st.sticker_id}.png`, alt: '' }));
    el.append(sticker);
  }
  for (const tb of page.texts) {
    el.append(h('div', {
      class: 'textbox static',
      style: `left:${pct(tb.x_mm + BLEED, CANVAS_W)};top:${pct(tb.y_mm + BLEED, CANVAS_H)};`
        + `width:${pct(tb.w_mm, CANVAS_W)};font-size:${ptSize(tb.size_pt)};`
        + `text-align:${tb.align};color:${tb.color};font-family:${fontStack(tb.font)}`
        + (tb.rotation ? `;transform:rotate(${tb.rotation}deg)` : ''),
    }, h('div', { class: 'textbox-content' }, tb.content)));
  }
}

/* Always-available colour controls for the current page / the cover. */
function renderPageTools() {
  const box = $('page-tools');
  box.innerHTML = '';
  if (S.locked) return;
  const colorInput = (value, label, oninput, onchange) => colorControl(
    value, label, (colour) => { oninput(colour); if (onchange) onchange(colour); });
  if (S.page === -1) {
    const cover = S.book.layout.cover;
    box.append(colorInput(cover.bg_color || '#ffffff', t('tool.coverColor'), (v) => {
      cover.bg_color = v;
      $('page-canvas').style.background = v;
      markDirty();
    }, () => renderCanvas()));
    // Only where there is a title to colour. Offering it on a cover with no
    // text is a button you can press that does nothing (A85); the settings
    // panel is where you turn the title back on.
    if (coverHasTitle(cover)) {
      box.append(colorInput(cover.title_color || (cover.photo_id ? '#ffffff' : '#1a1a1a'),
                          t('tool.titleColor'), (v) => {
        cover.title_color = v;
        for (const inp of document.querySelectorAll('.cover-titles input')) {
          inp.style.color = v;
        }
        markDirty();
      }));
    }
  } else {
    const page = pageDoc();
    // On the back this writes the cover's colour, which is the same sheet.
    const label = S.page === BACK ? t('tool.coverColor') : t('tool.pageColor');
    box.append(colorInput(page.bg_color || '#ffffff', label, (v) => {
      page.bg_color = v;
      $('page-canvas').style.background = v;
      markDirty();
    }, () => renderFilm()));
  }
}

/* ---------- cover templates (A70) ---------- */

/* Where this cover's photo goes. A cover made before templates existed has
   no rectangle and means the whole front panel — which is exactly what was
   drawn for it. */
function coverPhotoRect() {
  return S.book.layout.cover.photo_rect || FULL_COVER_RECT;
}

/* The same rule both renderers use: a rectangle that reaches a trim edge
   bleeds off it. Here the overhang is the 3mm of bleed this canvas already
   shows, which is also what the preview does — so the editor, the preview
   and the printed front agree on the framing. Returned in canvas mm. */
function coverPhotoBox(r) {
  const left = r.x_mm <= 0 ? 0 : r.x_mm + BLEED;
  const top = r.y_mm <= 0 ? 0 : r.y_mm + BLEED;
  const right = r.x_mm + r.w_mm >= TRIM_W ? CANVAS_W : r.x_mm + r.w_mm + BLEED;
  const bottom = r.y_mm + r.h_mm >= TRIM_H ? CANVAS_H : r.y_mm + r.h_mm + BLEED;
  return { x_mm: left - BLEED, y_mm: top - BLEED,
           w_mm: right - left, h_mm: bottom - top };
}

/* The cover photo dressed as a placement, so the frame, the crop arithmetic
   and the print-sharpness warning are the very same code the pages use. */
function coverPlacement() {
  const cover = S.book.layout.cover;
  return {
    ...coverPhotoBox(coverPhotoRect()),
    photo_id: cover.photo_id, rotation: 0, fit: 'cover',
    zoom: cover.photo_zoom || 1,
    focus_x: cover.photo_focus_x ?? 0.5,
    focus_y: cover.photo_focus_y ?? 0.5,
  };
}

/* Put a ready-made design on the cover (A71). Unlike a composition
   template, a design IS the look: it brings artwork, the colour for the
   back and spine, and where the title goes. The customer's words and photo
   are untouched, and everything it writes stays editable. */
function applyCoverDesign(design) {
  const cover = S.book.layout.cover;
  cover.design_id = design ? design.design_id : null;
  if (design) {
    S.designById[design.design_id] = design;
    cover.photo_rect = design.photo_rect ? { ...design.photo_rect } : null;
    cover.template = design.photo_rect ? cover.template : DEFAULT_COVER_TEMPLATE;
    if (design.title) {
      cover.title_x_mm = design.title.x_mm;
      cover.title_y_mm = design.title.y_mm;
      if (design.title.size_pt) cover.title_size_pt = design.title.size_pt;
    }
    cover.title_color = design.title_color || null;
    if (design.bg_color) cover.bg_color = design.bg_color;
    cover.photo_focus_x = 0.5;
    cover.photo_focus_y = 0.5;
  }
  markDirty();
}

/* Swap the cover design after the fact. Reuses the layout popover so the
   cover has one kind of picker, not two shapes of the same thing. */
function openDesignPop(btn) {
  if (document.querySelector('.layout-pop')) { closeLayoutPop(); return; }
  const current = S.book.layout.cover.design_id || '';
  const pop = h('div', { class: 'layout-pop design-pop' });
  const card = (id, label, thumb) => {
    const el = h('button', {
      class: 'lay-item' + (id === current ? ' active' : ''),
      type: 'button', 'aria-label': id || 'none',
      onclick: () => {
        applyCoverDesign(id ? S.designById[id] : null);
        closeLayoutPop();
        renderCanvas(true);
        renderFilm();
      },
    });
    el.append(thumb, h('span', { class: 'lay-name' }, label));
    return el;
  };
  pop.append(card('', t('cover.designNone'), h('div', { class: 'lay-thumb' })));
  for (const d of S.designs) {
    pop.append(card(d.design_id, d.name || d.slug,
                    h('img', { class: 'lay-thumb', src: d.thumb_url, alt: '' })));
  }
  positionLayoutPop(pop, btn);
}

/* The artwork behind the current cover, once its design has been fetched. */
function coverDesign() {
  const id = S.book && S.book.layout.cover.design_id;
  return id ? S.designById[id] : undefined;
}

/* Apply a template: geometry only. The photo, the words, the fonts and
   every colour the customer picked survive — mirrors
   backend/app/domain/cover_templates.py:apply_cover_template. */
function applyCoverTemplate(id) {
  const tpl = COVER_TEMPLATES[id];
  if (S.locked || !tpl) return;
  const cover = S.book.layout.cover;
  cover.template = id;
  cover.photo_rect = { ...tpl.photo_rect };
  cover.title_x_mm = tpl.title.x_mm;
  cover.title_y_mm = tpl.title.y_mm;
  cover.title_size_pt = tpl.title.size_pt;
  // A new frame is a new shape: an old crop would show the wrong part.
  cover.photo_focus_x = 0.5;
  cover.photo_focus_y = 0.5;
  markDirty();
  renderCanvas(true);
  renderFilm();
}

/* Does the title block sit on top of the photo? Pure geometry, so it stays
   right when the customer drags the title off the picture. Mirrors
   backend/app/domain/cover_templates.py:title_on_photo. */
/* Does this cover carry a title at all?
 *
 * The same predicate both renderers use — `cover.py` and `preview.py` each
 * return early when the title and subtitle are both blank — so there is no
 * fourth opinion about it and no flag to keep in step. Deleting the text IS
 * removing the title, which is why the settings panel's switch does exactly
 * that and nothing else (A104). */
function coverHasTitle(cover) {
  return !!((cover.title || '').trim() || (cover.subtitle || '').trim());
}

function titleOnCoverPhoto(cover) {
  const r = coverPhotoRect();
  const cx = cover.title_x_mm ?? TRIM_W / 2;
  const cy = cover.title_y_mm ?? 122;
  return cx >= r.x_mm && cx <= r.x_mm + r.w_mm
      && cy >= r.y_mm && cy <= r.y_mm + r.h_mm;
}

/* Readable ink for a background the customer chose — a flat dark grey
   vanished on the dark cover colours the occasion themes set. */
function autoTitleColor(bg) {
  const m = /^#([0-9a-f]{6})$/i.exec(bg || '#ffffff');
  if (!m) return '#1a1a1a';
  const n = parseInt(m[1], 16);
  const r = n >> 16, g = (n >> 8) & 255, b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) > 140 ? '#1a1a1a' : '#ffffff';
}

/* Miniature drawn from the very geometry it applies, like layout thumbs. */
function coverThumb(id) {
  const tpl = COVER_TEMPLATES[id];
  const box = h('div', { class: 'lay-thumb' });
  const r = coverPhotoBox(tpl.photo_rect);
  box.append(h('div', {
    class: 'lay-cell',
    style: `left:${pct(r.x_mm + BLEED, CANVAS_W)};top:${pct(r.y_mm + BLEED, CANVAS_H)};`
         + `width:${pct(r.w_mm, CANVAS_W)};height:${pct(r.h_mm, CANVAS_H)}`,
  }));
  box.append(h('div', {
    class: 'lay-title',
    style: `top:${pct(tpl.title.y_mm + BLEED, CANVAS_H)}`,
  }));
  return box;
}

function renderCover(canvas) {
  canvas.className = 'page-canvas cover-mode';
  const cover = S.book.layout.cover;
  canvas.style.background = cover.bg_color || '#eceff4';
  // A ready-made design's artwork sits behind everything, filling the panel
  // exactly as it will print (A71).
  const design = coverDesign();
  if (design && design.display_url) {
    canvas.append(h('img', { class: 'cover-art', src: design.display_url,
                             alt: '', draggable: 'false' }));
  }
  const photo = cover.photo_id ? photoById(cover.photo_id) : null;
  if (photo && photo.display_url) {
    const pl = coverPlacement();
    const frame = h('div', {
      class: 'cover-frame',
      onclick: (e) => { e.stopPropagation(); select({ kind: 'cover' }); },
    }, h('img', { src: photo.display_url, alt: '', draggable: 'false' }));
    canvas.append(frame);
    placeRect(frame, pl);                 // also crops the photo inside it
    const res = placementResolution(pl);
    if (res !== 'ok') {
      frame.append(h('span', { class: `pl-soft ${res}` }, t(`res.${res}`)));
    }
  }
  // White only where the title really lands on the photo; contrasting ink
  // otherwise — the same rule both renderers use (A70).
  const onPhoto = !!photo && titleOnCoverPhoto(cover);
  const textColor = cover.title_color
    || (onPhoto ? '#ffffff' : autoTitleColor(cover.bg_color));
  const cx = cover.title_x_mm ?? TRIM_W / 2;
  const cy = cover.title_y_mm ?? 122;
  const rot = cover.title_rotation || 0;
  const selected = S.sel && S.sel.kind === 'cover';

  const titles = buildCoverTitles(cover, textColor, selected);

  for (const st of cover.stickers || []) {
    canvas.append(makeSticker(st, cover.stickers));
  }
  if (titles) canvas.append(titles);
}

/* The cover's title block as a detached element, or null when this cover
 * has none. Built apart from `renderCover` so that "no title" can mean no
 * element at all rather than an invisible one. */
function buildCoverTitles(cover, textColor, selected) {
  const cx = cover.title_x_mm ?? TRIM_W / 2;
  const cy = cover.title_y_mm ?? 122;
  const rot = cover.title_rotation || 0;
  /* A cover with no title and no subtitle has no title block — which is
     what BOTH renderers already did, and what the editor refused to do
     (A104). It kept two inputs on the cover showing "Add a title" and "Add
     a subtitle" in title-sized type, so a customer who deleted the prefilled
     title still had text sitting on their cover with no way to remove it.
     It never printed, which made it worse rather than better: the editor was
     showing something the book would not have.
     While the block is SELECTED it stays regardless, or it would vanish
     from under the caret the moment the last character went. Clicking away
     empty is what removes it, and `select(null)` redraws. */
  if (!coverHasTitle(cover) && !selected) return null;

  const titles = h('div', { class: 'cover-titles' + (selected ? ' sel' : '')
    + (cy < 28 ? ' flip' : '') });
  titles.style.left = pct(cx + BLEED, CANVAS_W);
  titles.style.top = pct(cy + BLEED, CANVAS_H);
  titles.style.transform = 'translate(-50%, -50%)' + (rot ? ` rotate(${rot}deg)` : '');

  const title = h('input', {
    class: 'cover-title', value: cover.title, maxlength: '200',
    placeholder: t('cover.titlePh'),
  });
  title.style.fontSize = ptSize(cover.title_size_pt);
  title.style.fontFamily = fontStack(cover.title_font);
  title.style.color = textColor;
  title.addEventListener('input', () => {
    const before = coverHasTitle(cover);
    cover.title = title.value;
    markDirty();
    coverWordsChanged(cover, before);
  });
  const subtitle = h('input', {
    class: 'cover-subtitle', value: cover.subtitle, maxlength: '200',
    placeholder: t('cover.subtitlePh'),
  });
  subtitle.style.fontSize = ptSize(0.5 * cover.title_size_pt);
  subtitle.style.fontFamily = fontStack(cover.title_font);
  subtitle.style.color = textColor;
  subtitle.addEventListener('input', () => {
    const before = coverHasTitle(cover);
    cover.subtitle = subtitle.value;
    markDirty();
    coverWordsChanged(cover, before);
  });
  for (const input of [title, subtitle]) {
    input.addEventListener('focus', () => select({ kind: 'cover' }, true));
    /* On a small screen these two show the words and do not take them: they
       are typed in the type bar (openCoverTypeBar). The fields are the size
       the cover prints at, which on a phone is 11px for the title and under
       6px for the subtitle — and an iPhone zooms the whole page in when a
       field under 16px takes the caret. Out of the tab order as well, so
       that a keyboard's "next field" does not land in one; the stylesheet
       lets a finger through them to the block, which is what it means to
       move or to open. */
    if (compact()) {
      input.readOnly = true;
      input.tabIndex = -1;
    }
  }
  /* An empty line is not shown unless the block is being edited — the same
     rule as the block itself, one level down. A cover with a title and no
     subtitle used to print one line and show two, the second reading "Add a
     subtitle" in grey italics with a dashed box round it. That is an
     affordance while you are working on the text and a piece of text you
     cannot delete the rest of the time (A104). */
  if ((cover.title || '').trim() || selected) titles.append(title);
  if ((cover.subtitle || '').trim() || selected) titles.append(subtitle);

  /* 'title' or 'subtitle': the line whose middle a point on the screen is
     nearer to. By distance rather than by which rectangle it falls in — the
     block may be turned, and on a phone the subtitle is a strip six pixels
     high that no finger lands inside. A line that is not on the cover (it is
     empty and the block is not selected) cannot have been meant. */
  const lineNearest = (x, y) => {
    if (!subtitle.isConnected) return 'title';
    if (!title.isConnected) return 'subtitle';
    const far = (el) => {
      const r = el.getBoundingClientRect();
      return Math.hypot(x - (r.left + r.width / 2), y - (r.top + r.height / 2));
    };
    return far(subtitle) < far(title) ? 'subtitle' : 'title';
  };

  // Shared drag starter — used by the block body (when not typing) and by
  // the ⠿ handle (always, even while the caret is in an input).
  const beginDrag = (e, focusOnStillClick) => {
    e.preventDefault();
    e.stopPropagation();
    S.dragging = true;
    // Read when the drag starts, not when the cover was drawn: the page may
    // have changed size since, and the title would then travel faster or
    // slower than the finger moving it.
    const scale = canvasScale();
    const snap = makeSnap();
    const sx = e.clientX, sy = e.clientY;
    const ox = cover.title_x_mm ?? TRIM_W / 2;
    const oy = cover.title_y_mm ?? 122;
    let moved = false;
    const move = (ev) => {
      if (S.pinching) return;
      if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 4) return;
      moved = true;
      const cx = snap.axis('x', ox + (ev.clientX - sx) / scale, TRIM_W / 2);
      const cy = snap.axis('y', oy + (ev.clientY - sy) / scale, TRIM_H / 2);
      cover.title_x_mm = clamp(Math.round(cx * 10) / 10, SAFE, TRIM_W - SAFE);
      cover.title_y_mm = clamp(Math.round(cy * 10) / 10, SAFE, TRIM_H - SAFE);
      titles.style.left = pct(cover.title_x_mm + BLEED, CANVAS_W);
      titles.style.top = pct(cover.title_y_mm + BLEED, CANVAS_H);
      snap.guides(cover.title_x_mm, cover.title_y_mm);
    };
    const up = () => {
      S.dragging = false;
      clearSnapGuides();
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (moved) markDirty();
      else if (focusOnStillClick && titles.isConnected) {
        // Which line the finger came down on — asked before `select` draws
        // the cover again and these two are no longer the ones on it.
        const which = lineNearest(sx, sy);
        select({ kind: 'cover' });
        // Synchronous: typing may start immediately after the tap.
        if (compact()) { openCoverTypeBar(which); return; }
        const el = document.querySelector('.cover-title');
        if (!el) return;
        el.focus();
        // After the last word, as a click on page text has always done. A
        // field given the caret by a script starts it before the first
        // letter: click a title to add to it, and what you typed went in
        // front.
        el.setSelectionRange(el.value.length, el.value.length);
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // Drag the block anywhere; a still click starts typing in the title.
  titles.addEventListener('pointerdown', (e) => {
    if (S.locked || !e.isPrimary) return;
    if (document.activeElement === title || document.activeElement === subtitle) return;
    if (e.target.closest('.tb-rotate, .tb-scale, .tb-handle')) return;
    beginDrag(e, true);
  });

  // The ⠿ handle: always drags — including mid-typing, where the body
  // gives way to text editing.
  const moveHandle = h('div', { class: 'tb-handle' }, '⠿');
  moveHandle.addEventListener('pointerdown', (e) => {
    if (S.locked || !e.isPrimary) return;
    beginDrag(e, false);
  });
  titles.append(moveHandle);

  if (selected && !S.locked) {
    const rotate = h('div', { class: 'tb-rotate' }, '⟳');
    rotate.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      S.dragging = true;
      const r = titles.getBoundingClientRect();
      const ccx = r.left + r.width / 2, ccy = r.top + r.height / 2;
      const start = (Math.atan2(e.clientY - ccy, e.clientX - ccx) * 180) / Math.PI;
      const orig = cover.title_rotation || 0;
      const move = (ev) => {
        if (S.pinching) return;
        const a = (Math.atan2(ev.clientY - ccy, ev.clientX - ccx) * 180) / Math.PI;
        cover.title_rotation = normDeg(orig + (a - start));
        titles.style.transform = 'translate(-50%, -50%)'
          + (cover.title_rotation ? ` rotate(${cover.title_rotation}deg)` : '');
      };
      const up = () => {
        S.dragging = false;
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        markDirty();
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });

    const scaleH = h('div', { class: 'tb-scale' });
    scaleH.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      S.dragging = true;
      const r = titles.getBoundingClientRect();
      const ccx = r.left + r.width / 2, ccy = r.top + r.height / 2;
      const d0 = Math.max(8, Math.hypot(e.clientX - ccx, e.clientY - ccy));
      const origSize = cover.title_size_pt;
      const move = (ev) => {
        if (S.pinching) return;
        const f = clamp(Math.hypot(ev.clientX - ccx, ev.clientY - ccy) / d0, 0.25, 6);
        cover.title_size_pt = clamp(Math.round(origSize * f), 4, 144);
        title.style.fontSize = ptSize(cover.title_size_pt);
        subtitle.style.fontSize = ptSize(0.5 * cover.title_size_pt);
      };
      const up = () => {
        S.dragging = false;
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        markDirty();
        renderSelToolbar();
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
    titles.append(rotate, scaleH);
  }

  attachPinch(titles, {
    getState: () => ({ size: cover.title_size_pt, rot: cover.title_rotation || 0 }),
    apply: (f, da, o) => {
      cover.title_size_pt = clamp(Math.round(o.size * f), 4, 144);
      cover.title_rotation = normDeg(o.rot + da);
      title.style.fontSize = ptSize(cover.title_size_pt);
      subtitle.style.fontSize = ptSize(0.5 * cover.title_size_pt);
      titles.style.transform = 'translate(-50%, -50%)'
        + (cover.title_rotation ? ` rotate(${cover.title_rotation}deg)` : '');
    },
    end: () => { markDirty(); renderCanvas(true); renderSelToolbar(); },
  });

  return titles;
}

function renderPage(canvas) {
  canvas.className = 'page-canvas page-mode'
    + (S.page === BACK ? ' back-mode' : '');
  const page = pageDoc();
  canvas.style.background = page.bg_color || '#ffffff';

  // The design's back artwork, behind the slots, on the back panel only —
  // the mirror of what renderCover does with the front (A95). `has-art`
  // tells the empty slots to stop veiling what is underneath them.
  if (S.page === BACK) {
    const design = coverDesign();
    if (design && design.back_display_url) {
      canvas.classList.add('has-art');
      canvas.append(h('img', { class: 'cover-art', src: design.back_display_url,
                               alt: '', draggable: 'false' }));
    }
  }

  canvas.append(
    h('div', {
      class: 'guide trim',
      style: `inset:${(BLEED / CANVAS_H) * 100}% ${(BLEED / CANVAS_W) * 100}%`,
    }),
    h('div', {
      class: 'guide safe',
      style: `inset:${((BLEED + SAFE) / CANVAS_H) * 100}% ${((BLEED + SAFE) / CANVAS_W) * 100}%`,
    }),
  );

  const slots = pageSlots(page);
  canvas.append(gutterGuide(S.page));
  page.placements.forEach((pl, i) => canvas.append(makePlacement(pl, i)));
  for (let i = page.placements.length; i < slots.length; i += 1) {
    canvas.append(makeEmptySlot(slots[i]));
  }

  // Stickers stack above the photo, below text — matching the print PDFs.
  for (const st of page.stickers || []) {
    canvas.append(makeSticker(st, page.stickers));
  }

  for (const tb of page.texts) {
    canvas.append(makeTextBox(tb));
  }
}

/* ---------- page layouts ---------- */

/* A layout is a named set of slot rectangles (shared with the renderer via
   layouts.js). Placements fill slots in order — placements[i] lives in
   slots[i] — so the trailing slots are the empty ones and the document can
   never describe a hole. */
const pageLayoutId = (page) => (LAYOUTS[page.layout] ? page.layout : DEFAULT_LAYOUT);
const pageSlots = (page) => LAYOUTS[pageLayoutId(page)];

function reflowSlots(page) {
  const slots = pageSlots(page);
  page.placements.forEach((pl, i) => {
    // A photo crossing the fold keeps its spread rectangle; slot geometry
    // would pull it back onto this page and break the join.
    if (!pl.spread_id) Object.assign(pl, slots[i]);
  });
}

function slotIndexAt(clientX, clientY, page) {
  const canvas = $('page-canvas');
  if (!canvas) return -1;
  const r = canvas.getBoundingClientRect();
  const mmX = ((clientX - r.left) / (r.width / CANVAS_W)) - BLEED;
  const mmY = ((clientY - r.top) / (r.height / CANVAS_H)) - BLEED;
  return pageSlots(page).findIndex(
    (sl) => mmX >= sl.x_mm && mmX <= sl.x_mm + sl.w_mm
         && mmY >= sl.y_mm && mmY <= sl.y_mm + sl.h_mm);
}

function applyLayout(id) {
  if (S.page === -1 || S.locked || !LAYOUTS[id]) return;
  const page = pageDoc();
  // Slots belong to one page, so picking a grid ends a photo's span.
  const spanning = page.placements.find((pl) => pl.spread_id);
  if (spanning) unspanFold(spanning);
  const slots = LAYOUTS[id];
  // Photos beyond the new slot count go back to the tray, never vanish.
  page.placements = page.placements.slice(0, slots.length);
  page.layout = id;
  reflowSlots(page);
  S.sel = null;
  markDirty();
  renderCanvas(true);
  renderFilm();
  renderTray();
}

/* Miniature of a layout, drawn from the same slot geometry it applies. */
function layoutThumb(id) {
  const box = h('div', { class: 'lay-thumb' });
  for (const sl of LAYOUTS[id]) {
    box.append(h('div', {
      class: 'lay-cell',
      style: `left:${pct(sl.x_mm + BLEED, CANVAS_W)};top:${pct(sl.y_mm + BLEED, CANVAS_H)};`
           + `width:${pct(sl.w_mm, CANVAS_W)};height:${pct(sl.h_mm, CANVAS_H)}`,
    }));
  }
  return box;
}

function closeLayoutPop() {
  // ALL of them, not the first. Nothing should be able to put two on the
  // page, but if anything did, the second was left open with the listeners
  // already torn down — a popover nothing could dismiss (A101).
  for (const open of document.querySelectorAll('.layout-pop')) open.remove();
  document.removeEventListener('pointerdown', outsideLayoutClose, true);
  document.removeEventListener('keydown', escLayoutClose, true);
}

function outsideLayoutClose(e) {
  if (!e.target.closest('.layout-pop, #btn-layout, #btn-cover-design')) closeLayoutPop();
}

function openLayoutPop(btn) {
  if (document.querySelector('.layout-pop')) { closeLayoutPop(); return; }
  const pop = h('div', { class: 'layout-pop' });
  // Same button, same idea, different set: the cover picks a cover design,
  // an inside page picks a photo grid.
  if (S.page === -1) {
    const cover = S.book.layout.cover;
    const current = COVER_TEMPLATES[cover.template] ? cover.template
      : DEFAULT_COVER_TEMPLATE;
    for (const id of COVER_TEMPLATE_IDS) {
      pop.append(h('button', {
        class: 'lay-item' + (id === current ? ' active' : ''),
        type: 'button', 'aria-label': id, title: t(`cover.tpl.${id}`),
        onclick: () => { applyCoverTemplate(id); closeLayoutPop(); },
      }, coverThumb(id), h('span', { class: 'lay-name' }, t(`cover.tpl.${id}`))));
    }
    positionLayoutPop(pop, btn);
    return;
  }
  const page = pageDoc();
  const current = pageLayoutId(page);
  for (const id of Object.keys(LAYOUTS)) {
    pop.append(h('button', {
      class: 'lay-item' + (id === current ? ' active' : ''),
      type: 'button', 'aria-label': id,
      onclick: () => { applyLayout(id); closeLayoutPop(); },
    }, layoutThumb(id)));
  }
  positionLayoutPop(pop, btn);
}

/* ---------- book settings panel (A104) ---------- */

/* Everything about the cover's text in one place, reachable without having
 * to know that you select the title block to change its font.
 *
 * It exists because of the switch at the top of it. "Delete the text" was
 * always how you removed a title — both renderers treat blank title AND
 * blank subtitle as no title block — but nothing said so, and the editor
 * went on showing "Add a title" in title-sized type once you had. A hint
 * that cannot be dismissed is indistinguishable from text you are stuck
 * with.
 */
function closeSettingsPop() {
  for (const open of document.querySelectorAll('.cfg-pop')) open.remove();
  document.removeEventListener('pointerdown', outsideSettingsClose, true);
  document.removeEventListener('keydown', escSettingsClose, true);
}

function outsideSettingsClose(e) {
  if (!e.target.closest('.cfg-pop, #btn-settings, .swatch-pop')) closeSettingsPop();
}

function escSettingsClose(e) {
  if (e.key === 'Escape') closeSettingsPop();
}

function cfgRow(label, control) {
  return h('label', { class: 'cfg-row' },
           h('span', { class: 'cfg-label' }, label), control);
}

function openSettingsPop(btn) {
  if (document.querySelector('.cfg-pop')) { closeSettingsPop(); return; }
  /* Opening this ends any typing in the type bar. The panel lies over it and
     has fields of its own for the same words — and on a phone whose buttons
     do not take the caret (an iPhone), the field being typed in would keep
     it, out of sight under the panel, with the keyboard still up. */
  closeTypeBar();
  /* The cover as it is NOW — asked for again by everything below that
     changes it, and never kept. The layout is one tree and a save swaps it
     whole for the server's copy; this panel stays open across saves, and a
     cover kept from when it opened is, one save later, no longer part of the
     book. Typing a title here with a pause in it lost everything after the
     pause: the field said "Samarqand", the cover and the server said "Sam".
     Its font, size and colours went the same way. */
  const now = () => S.book.layout.cover;
  const cover = now();          // for filling the panel in, and nothing else
  const pop = h('div', { class: 'cfg-pop', role: 'dialog',
                         'aria-label': t('cfg.title') });

  pop.append(h('div', { class: 'cfg-head' }, t('cfg.coverText')));

  /* The switch. Off clears the text, because blank text IS the absence of a
     title — inventing a second way to say it would give the editor and the
     two renderers something to disagree about. What was typed is kept in
     memory for this session only, so a mis-tap is recoverable and a reload
     does not resurrect something the customer removed. */
  const onOff = h('input', { type: 'checkbox', id: 'cfg-title-on' });
  onOff.checked = coverHasTitle(cover);
  const title = h('input', {
    type: 'text', id: 'cfg-title', maxlength: '200', value: cover.title || '',
    placeholder: t('cover.titlePh'),
  });
  const subtitle = h('input', {
    type: 'text', id: 'cfg-subtitle', maxlength: '200',
    value: cover.subtitle || '', placeholder: t('cover.subtitlePh'),
  });

  const body = h('div', { class: 'cfg-body' });
  const syncEnabled = () => {
    body.classList.toggle('off', !onOff.checked);
    for (const el of body.querySelectorAll('input, select, button')) {
      el.disabled = !onOff.checked;
    }
  };

  onOff.addEventListener('change', () => {
    const cover = now();
    let typeHere = false;
    if (onOff.checked) {
      // Back to what THEY typed, or to an empty field — never to words we
      // chose for them. Turning this on is a request for somewhere to type,
      // not a request for a title (A104).
      const back = S.titleStash || {};
      cover.title = back.title || '';
      cover.subtitle = back.subtitle || '';
      if (!coverHasTitle(cover)) {
        // Nothing to show yet, so show the empty block and put the caret in
        // it — the same thing `+ Title` does. Except on a small screen,
        // where `+ Title` opens the type bar and the type bar is underneath
        // this panel: there the caret goes in the panel's own title field.
        renderCanvas(true);
        if (compact()) { select({ kind: 'cover' }); typeHere = true; }
        else addCoverTitle();
      }
    } else {
      S.titleStash = { title: cover.title, subtitle: cover.subtitle };
      cover.title = '';
      cover.subtitle = '';
    }
    title.value = cover.title;
    subtitle.value = cover.subtitle;
    syncEnabled();
    markDirty();
    renderCanvas(true);
    if (typeHere) title.focus();
  });

  title.addEventListener('input', () => {
    now().title = title.value;
    markDirty();
    renderCanvas(true);
  });
  subtitle.addEventListener('input', () => {
    now().subtitle = subtitle.value;
    markDirty();
    renderCanvas(true);
  });

  const fontSel = h('select', { id: 'cfg-font', 'aria-label': t('cfg.font') });
  for (const f of Object.keys(FONTS)) {
    fontSel.append(h('option', {
      value: f, selected: fontKey(cover.title_font) === f ? '' : null,
      style: `font-family:${FONTS[f]}`,
    }, FONT_LABELS[f]));
  }
  fontSel.addEventListener('change', () => {
    now().title_font = fontSel.value;
    markDirty();
    renderCanvas(true);
  });

  const sizeSel = h('select', { id: 'cfg-size', 'aria-label': t('tool.titleSize') });
  const sizes = [16, 20, 24, 28, 36, 48];
  if (!sizes.includes(cover.title_size_pt)) sizes.push(cover.title_size_pt);
  for (const v of sizes.sort((a, b) => a - b)) {
    sizeSel.append(h('option', {
      value: v, selected: cover.title_size_pt === v ? '' : null,
    }, `${v} pt`));
  }
  sizeSel.addEventListener('change', () => {
    now().title_size_pt = Number(sizeSel.value);
    markDirty();
    renderCanvas(true);
  });

  body.append(
    cfgRow(t('cfg.titleText'), title),
    cfgRow(t('cfg.subtitleText'), subtitle),
    cfgRow(t('cfg.font'), fontSel),
    cfgRow(t('tool.titleSize'), sizeSel),
    cfgRow(t('tool.titleColor'),
           colorControl(cover.title_color
                        || (cover.photo_id ? '#ffffff' : autoTitleColor(cover.bg_color)),
                        t('tool.customColor'), (v) => {
             now().title_color = v;
             markDirty();
             renderCanvas(true);
           })),
  );

  pop.append(h('label', { class: 'cfg-switch' }, onOff,
                h('span', {}, t('cfg.showTitle'))), body);

  pop.append(h('div', { class: 'cfg-head' }, t('cfg.coverLook')));
  pop.append(cfgRow(t('tool.coverColor'),
                    colorControl(cover.bg_color || '#ffffff',
                                 t('tool.customColor'), (v) => {
                      now().bg_color = v;
                      markDirty();
                      renderCanvas(true);
                    })));

  pop.append(h('p', { class: 'cfg-note' }, t('cfg.note')));
  syncEnabled();
  positionPop(pop, btn, outsideSettingsClose, escSettingsClose);
}

/* Put a popover under its button and make it dismissible — immediately.
 *
 * The listeners are attached NOW, not on a timer. A `setTimeout(..., 0)`
 * here leaves a window in which the popover is on screen and nothing is
 * listening for the click that closes it; that is precisely the race that
 * made `freeform` flaky for three sessions (A101), and this second copy of
 * it survived that fix. There is nothing to defer against: the opening
 * `click` has already had its `pointerdown`, and both handlers ignore
 * presses on the button that opened them.
 */
function positionPop(pop, btn, outside, esc) {
  document.body.append(pop);
  const r = btn.getBoundingClientRect();
  pop.style.left = `${Math.max(8, Math.min(window.innerWidth - pop.offsetWidth - 8, r.left))}px`;
  pop.style.top = `${Math.min(window.innerHeight - pop.offsetHeight - 8, r.bottom + 6)}px`;
  document.addEventListener('pointerdown', outside, true);
  if (esc) document.addEventListener('keydown', esc, true);
}

function escLayoutClose(e) {
  if (e.key === 'Escape') closeLayoutPop();
}

function positionLayoutPop(pop, btn) {
  positionPop(pop, btn, outsideLayoutClose, escLayoutClose);
}

/* ---------- centre snapping ---------- */

/* Dragged elements are magnetically held at the page centre: they latch on
   within GRAB pixels and only let go past HOLD pixels, so centring is easy
   to hit and hard to lose by a shaky finger. Guides show while latched. */
const SNAP_GRAB_PX = 9;
const SNAP_HOLD_PX = 22;

function makeSnap() {
  const scale = canvasScale();
  const grab = SNAP_GRAB_PX / scale;
  const hold = SNAP_HOLD_PX / scale;
  const stuck = { x: false, y: false };
  return {
    /* centre coordinate on one axis -> snapped coordinate */
    axis(axis, value, target) {
      const near = Math.abs(value - target) < (stuck[axis] ? hold : grab);
      stuck[axis] = near;
      return near ? target : value;
    },
    /* call with the FINAL centre, after clamping, so guides never lie */
    guides(cx, cy) {
      setSnapGuides(stuck.x && Math.abs(cx - TRIM_W / 2) < 0.05,
                    stuck.y && Math.abs(cy - TRIM_H / 2) < 0.05);
    },
  };
}

function setSnapGuides(showV, showH) {
  const canvas = $('page-canvas');
  if (!canvas) return;
  for (const [cls, on] of [['v', showV], ['h', showH]]) {
    const existing = canvas.querySelector(`.snap-guide.${cls}`);
    if (on && !existing) canvas.append(h('div', { class: `snap-guide ${cls}` }));
    else if (!on && existing) existing.remove();
  }
}

const clearSnapGuides = () => setSnapGuides(false, false);

/* ---------- colour control ---------- */

/* Native <input type=color> opens a fiddly OS dialog on phones. A grid of
   large swatches is one tap; the native picker stays available behind
   "Custom" for anyone who wants an exact shade. */
const SWATCHES = [
  '#ffffff', '#f7f3ea', '#e8e8e8', '#9aa0a6', '#4a4f57', '#1a1a1a',
  '#7a2740', '#c0392b', '#e07a3f', '#d9a441', '#3f7a44', '#2f6f6b',
  '#1d4d85', '#2456d6', '#5b2d86', '#c66591',
];

function closeSwatchPop() {
  // ALL of them, not the first. This used to close one, so any state that
  // managed to put two on the page left the second open with the listeners
  // already torn down — a popup nothing could dismiss (A101). Closing every
  // one makes the function's name true whatever led to it.
  for (const open of document.querySelectorAll('.swatch-pop')) open.remove();
  document.removeEventListener('pointerdown', outsideSwatchClose, true);
  document.removeEventListener('keydown', escSwatchClose, true);
}

function outsideSwatchClose(e) {
  if (!e.target.closest('.swatch-pop, .color-tool')) closeSwatchPop();
}

/* Escape closes it. The popup had no key handler at all — the editor had no
   Escape handling anywhere — so the only way out was clicking somewhere
   else on the page, which is awkward with a keyboard and needs "somewhere
   else" to be a point the popup does not cover. */
function escSwatchClose(e) {
  if (e.key !== 'Escape') return;
  e.stopPropagation();
  closeSwatchPop();
}

function colorControl(value, label, onPick) {
  const dot = h('span', { class: 'color-dot', style: `background:${value}` });
  const btn = h('button', { class: 'color-tool btn small', type: 'button' },
                dot, h('span', {}, label));
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (document.querySelector('.swatch-pop')) { closeSwatchPop(); return; }
    const pop = h('div', { class: 'swatch-pop' });
    const apply = (colour) => {
      dot.style.background = colour;
      onPick(colour);
    };
    const grid = h('div', { class: 'swatch-grid' });
    for (const colour of SWATCHES) {
      grid.append(h('button', {
        class: 'swatch' + (colour === (value || '').toLowerCase() ? ' active' : ''),
        type: 'button', style: `background:${colour}`, 'aria-label': colour,
        onclick: () => { apply(colour); closeSwatchPop(); },
      }));
    }
    const custom = h('input', { type: 'color', value: value || '#ffffff' });
    custom.addEventListener('input', () => apply(custom.value));
    pop.append(grid, h('label', { class: 'swatch-more' },
                       custom, h('span', {}, t('tool.customColor'))));
    document.body.append(pop);
    const r = btn.getBoundingClientRect();
    const width = pop.offsetWidth;
    pop.style.left = `${Math.max(8, Math.min(window.innerWidth - width - 8, r.left))}px`;
    pop.style.top = `${Math.min(window.innerHeight - pop.offsetHeight - 8, r.bottom + 6)}px`;
    // Attached NOW, not on a timer (A101). Deferring this by a tick left a
    // window in which the popup was on screen with nothing listening for
    // the click or the key that dismisses it — and anything that closed it
    // during that window tore down listeners that were then attached a tick
    // later, with no popup to match.
    //
    // The tick was guarding against the opening interaction closing the
    // popup it had just opened, and it never needed to: this runs on
    // `click`, whose `pointerdown` and `keydown` have already been and
    // gone, and `outsideSwatchClose` ignores `.color-tool` anyway.
    document.addEventListener('pointerdown', outsideSwatchClose, true);
    document.addEventListener('keydown', escSwatchClose, true);
  });
  return btn;
}

/* ---------- stickers ---------- */

function makeSticker(st, owner) {
  const el = h('div', {
    class: 'sticker' + (isSel('sticker', st.id) ? ' sel' : ''),
    'data-id': st.id,
  });
  const setStyle = () => {
    el.style.left = pct(st.x_mm + BLEED - st.w_mm / 2, CANVAS_W);
    el.style.top = pct(st.y_mm + BLEED - st.w_mm / 2, CANVAS_H);
    el.style.width = pct(st.w_mm, CANVAS_W);
    el.style.transform = st.rotation ? `rotate(${st.rotation}deg)` : '';
    el.classList.toggle('flip', st.y_mm - st.w_mm / 2 < 18);
  };
  setStyle();
  el.append(h('img', { src: `stickers/${st.sticker_id}.png`, alt: '',
                       draggable: 'false' }));

  el.addEventListener('pointerdown', (e) => {
    if (S.locked || !e.isPrimary) return;
    if (e.target.closest('.tb-rotate, .tb-scale')) return;
    e.preventDefault();
    e.stopPropagation();
    select({ kind: 'sticker', id: st.id }, true);
    const scale = canvasScale();
    const snap = makeSnap();
    const sx = e.clientX, sy = e.clientY, ox = st.x_mm, oy = st.y_mm;
    S.dragging = true;
    const move = (ev) => {
      if (S.pinching) return;
      st.x_mm = clamp(snap.axis('x', ox + (ev.clientX - sx) / scale, TRIM_W / 2), -40, 194);
      st.y_mm = clamp(snap.axis('y', oy + (ev.clientY - sy) / scale, TRIM_H / 2), -40, 256);
      setStyle();
      snap.guides(st.x_mm, st.y_mm);
    };
    const up = () => {
      S.dragging = false;
      clearSnapGuides();
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      markDirty();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  const rotate = h('div', { class: 'tb-rotate' }, '⟳');
  rotate.addEventListener('pointerdown', (e) => {
    if (S.locked) return;
    e.preventDefault();
    e.stopPropagation();
    startTextRotate(e, el, st);   // same field names: rotation + transform
  });

  const scaleH = h('div', { class: 'tb-scale' });
  scaleH.addEventListener('pointerdown', (e) => {
    if (S.locked) return;
    e.preventDefault();
    e.stopPropagation();
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const d0 = Math.max(8, Math.hypot(e.clientX - cx, e.clientY - cy));
    const ow = st.w_mm;
    S.dragging = true;
    const move = (ev) => {
      const f = clamp(Math.hypot(ev.clientX - cx, ev.clientY - cy) / d0, 0.2, 8);
      st.w_mm = clamp(ow * f, 5, 80);
      setStyle();
    };
    const up = () => {
      S.dragging = false;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      markDirty();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  el.append(rotate, scaleH);

  attachPinch(el, {
    getState: () => ({ w: st.w_mm, rot: st.rotation || 0 }),
    apply: (f, da, o) => {
      st.w_mm = clamp(o.w * f, 5, 80);
      st.rotation = normDeg(o.rot + da);
      setStyle();
    },
    end: () => { markDirty(); renderCanvas(true); },
  });
  return el;
}

function currentStickerList() {
  if (S.page === BACK) return NOTHING;   // photos only on the back (A91)
  if (S.page === -1) {
    const cover = S.book.layout.cover;
    if (!cover.stickers) cover.stickers = [];
    return cover.stickers;
  }
  const page = S.book.layout.pages[S.page];
  if (!page.stickers) page.stickers = [];
  return page.stickers;
}

const CATEGORY_EMOJI = {
  flags: '🇺🇿', maps: '🗺️', travel: '✈️', love: '❤️',
  birthday: '🎂', nature: '🌸', party: '🎉', misc: '⭐',
};
let stickerTab = null;

function buildStickerPanel() {
  const tabs = $('sp-tabs');
  // On a phone the packs are one row, swiped sideways. Rebuilding it must not
  // throw the row back to its start with the pack just chosen out of sight.
  const at = tabs.scrollLeft;
  tabs.innerHTML = '';
  for (const cat of STICKER_CATEGORIES) {
    tabs.append(h('button', {
      class: 'sp-tab' + (cat === stickerTab ? ' active' : ''),
      onclick: () => { stickerTab = cat; buildStickerPanel(); },
    }, CATEGORY_EMOJI[cat] || cat));
  }
  tabs.scrollLeft = at;
  const grid = $('sp-grid');
  grid.innerHTML = '';
  for (const [sid, cat] of Object.entries(STICKERS)) {
    if (cat !== stickerTab) continue;
    grid.append(h('button', {
      class: 'sp-item',
      onclick: () => addSticker(sid),
    }, h('img', { src: `stickers/thumb/${sid}.png`, alt: sid, loading: 'lazy' })));
  }
}

/* Fold the tray down to its row of tabs, or open it again (phones: the
   button is not shown anywhere else, and neither state changes anything in
   a wide window). Whatever needs the tray opens it — choosing a tab, "+
   Sticker", tapping an empty slot, starting an upload — so folding it can
   never leave someone looking for where their photos went. */
function setTrayOpen(open) {
  $('tray').classList.toggle('folded', !open);
  const btn = $('tray-fold');
  const label = t(open ? 'tray.fold' : 'tray.unfold');
  btn.setAttribute('aria-expanded', String(open));
  btn.setAttribute('aria-label', label);
  btn.title = label;
}

const trayOpen = () => !$('tray').classList.contains('folded');

/* Canva-style side panel: the tray switches between Photos and Stickers. */
function setTrayTab(tab) {
  setTrayOpen(true);
  $('tab-photos').classList.toggle('active', tab === 'photos');
  $('tab-stickers').classList.toggle('active', tab === 'stickers');
  $('tray-photos').classList.toggle('hidden', tab !== 'photos');
  $('tray-stickers').classList.toggle('hidden', tab !== 'stickers');
  if (tab === 'stickers') {
    if (!stickerTab) {
      // Open on the pack that matches the occasion; travel books get flags.
      stickerTab = { travel: 'flags', love: 'love', birthday: 'birthday' }[
        S.book.book_type || S.bookType]
        || 'flags';
    }
    buildStickerPanel();
  }
}

function addSticker(stickerId) {
  if (S.locked) return;
  const list = currentStickerList();
  if (list.length >= 20) { toast(t('err.generic'), 'warn'); return; }
  const st = {
    id: `s${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`,
    sticker_id: stickerId,
    x_mm: TRIM_W / 2, y_mm: TRIM_H / 2, w_mm: 24, rotation: 0,
  };
  list.push(st);
  S.sel = { kind: 'sticker', id: st.id };
  markDirty();
  renderCanvas(true);
}

/* How many times its own frame the photo is drawn at, per axis — 1 means it
   fits exactly, 1.4 means 40% hangs outside and can be panned.

   Deliberately free of measured pixels: only the source aspect, the frame
   aspect (which the placement carries in mm) and the zoom. The old version
   read the live canvas width, and on a phone `renderCanvas` runs while the
   canvas is still narrower than it ends up, so photos were laid out at the
   stale size and left short of the page edge — the one thing a WYSIWYG
   editor must never do, since the printer fills the page regardless. */
function cropRatios(pl, photo) {
  const zoom = Math.max(1, pl.zoom || 1);
  if (!photo || !photo.width || !photo.height || !(pl.w_mm > 0) || !(pl.h_mm > 0)) {
    return { w: zoom, h: zoom };
  }
  const src = photo.width / photo.height;
  const frame = pl.w_mm / pl.h_mm;
  return { w: Math.max(1, src / frame) * zoom, h: Math.max(1, frame / src) * zoom };
}

/* The same overflow in px, for turning a drag into a change of focus. Called
   from a pointer handler, so the frame really is on screen and measurable. */
function cropOverflow(pl, photo, el) {
  const r = cropRatios(pl, photo);
  const box = el ? el.getBoundingClientRect()
    : { width: pl.w_mm * canvasScale(), height: pl.h_mm * canvasScale() };
  return { x: (r.w - 1) * box.width, y: (r.h - 1) * box.height };
}

/* Is there anything to pan? A photo the same shape as its frame has no
   overflow on either axis, and the handle would do nothing. */
function hasCropOverflow(pl, photo) {
  const r = cropRatios(pl, photo);
  return r.w > 1.001 || r.h > 1.001;
}

/* How sharply a placement will actually print (A68) — the mirror of
   app/domain/resolution.py, thresholds and all. The tray badge judges a
   photo against a whole page, which is the wrong question once it is on
   one: the same photo is fine in a quarter-page slot and ruinous zoomed 4x
   across a spread. Zoom divides the answer because cropping in at zoom Z
   spreads 1/Z of the photo over the same paper. */
const DPI_OK = 200, DPI_WARN = 100, MIN_FULL_PAGE_SOURCE_PX = 800;

function placementResolution(pl) {
  const photo = photoById(pl.photo_id);
  if (!photo || !photo.width || !photo.height) return 'ok';   // not ingested yet
  if (!(pl.w_mm > 0) || !(pl.h_mm > 0)) return 'block';
  const zoom = Math.max(1, pl.zoom || 1);
  // "Fit" letterboxes, so the photo is never asked to fill the page.
  const fullPage = pl.fit !== 'contain' && pl.w_mm >= TRIM_W && pl.h_mm >= TRIM_H;
  if (fullPage && Math.min(photo.width, photo.height) / zoom < MIN_FULL_PAGE_SOURCE_PX) {
    return 'block';
  }
  const dpiW = photo.width / (pl.w_mm / MM_PER_INCH);
  const dpiH = photo.height / (pl.h_mm / MM_PER_INCH);
  const dpi = (pl.fit === 'contain' ? Math.max(dpiW, dpiH) : Math.min(dpiW, dpiH)) / zoom;
  return dpi >= DPI_OK ? 'ok' : dpi >= DPI_WARN ? 'warn' : 'block';
}

/* Every placement in the book that will print soft, worst first. */
function softPlacements() {
  const out = [];
  const cover = S.book.layout.cover;
  if (cover.photo_id) {
    const status = placementResolution(coverPlacement());
    if (status !== 'ok') out.push({ page: -1, status });
  }
  const pages = S.book.layout.pages;
  for (const page of pages) {
    for (const pl of page.placements || []) {
      const status = placementResolution(pl);
      if (status !== 'ok') out.push({ page: page.index, status });
    }
  }
  return out.sort((a, b) => (a.status === 'block' ? -1 : 1));
}

/* Lay the photo inside its frame with the same arithmetic the print
   renderer uses (app/render/compose.py:_fit_cover), so what the customer
   frames on screen is exactly what gets printed. */
function applyCrop(el, pl) {
  const img = el.querySelector('img');
  if (!img) return;
  const photo = photoById(pl.photo_id);
  if (pl.fit === 'contain' || !photo || !photo.width || !photo.height) {
    img.removeAttribute('style');
    img.style.objectFit = pl.fit === 'contain' ? 'contain' : 'cover';
    return;
  }
  // Sized as a percentage of the frame, so the browser resolves it against
  // whatever the frame turns out to be — no measurement, nothing to go stale.
  const r = cropRatios(pl, photo);
  const fx = clamp(pl.focus_x ?? 0.5, 0, 1);
  const fy = clamp(pl.focus_y ?? 0.5, 0, 1);
  img.style.position = 'absolute';
  img.style.maxWidth = 'none';
  img.style.objectFit = 'fill';
  img.style.width = `${r.w * 100}%`;
  img.style.height = `${r.h * 100}%`;
  img.style.left = `${-(r.w - 1) * fx * 100}%`;
  img.style.top = `${-(r.h - 1) * fy * 100}%`;
}

function placeRect(el, r) {
  applyCrop(el, r);
  el.style.left = pct(r.x_mm + BLEED, CANVAS_W);
  el.style.top = pct(r.y_mm + BLEED, CANVAS_H);
  el.style.width = pct(r.w_mm, CANVAS_W);
  el.style.height = pct(r.h_mm, CANVAS_H);
}

/* An empty slot of a multi-photo layout: a drop target and a hint that
   something belongs here. Tapping it opens the photo tray. */
function makeEmptySlot(slot) {
  const box = h('div', {
    class: 'slot-empty',
    onclick: () => { if (!S.locked) setTrayTab('photos'); },
    ondragover: (e) => e.preventDefault(),
    ondrop: (e) => {
      e.preventDefault();
      const id = e.dataTransfer.getData('text/mb-photo');
      if (id && !S.locked) placeOnPage(id, S.page, false);
    },
  }, h('span', {}, '+'));
  placeRect(box, slot);
  return box;
}

function makePlacement(pl, idx) {
  const photo = photoById(pl.photo_id);
  const page = pageDoc();
  const multi = pageSlots(page).length > 1;
  const box = h('div', {
    class: 'placement' + (isSel('placement', idx) ? ' sel' : ''),
    'data-idx': String(idx),
    ondragover: (e) => e.preventDefault(),
    ondrop: (e) => {
      e.preventDefault();
      const id = e.dataTransfer.getData('text/mb-photo');
      if (id && !S.locked) placeOnPage(id, S.page, false, idx);
    },
  });
  if (photo && photo.display_url) {
    box.append(h('img', { src: photo.display_url, alt: '', draggable: 'false' }));
  } else {
    box.append(h('span', { class: 'spin' }));
  }
  placeRect(box, pl);   // also lays the photo out inside the frame

  // Say it on the page, not after checkout: this is the only moment the
  // customer can still fix it by zooming out or choosing a smaller slot.
  const res = placementResolution(pl);
  if (res !== 'ok') {
    box.append(h('span', { class: `pl-soft ${res}` }, t(`res.${res}`)));
  }

  // Pan the crop: the frame is fixed (a layout slot, or a rectangle the
  // customer sized), so what moves is the photo behind it.
  if (isSel('placement', idx) && !S.locked && pl.fit !== 'contain'
      && hasCropOverflow(pl, photo)) {
    const pan = h('div', { class: 'pl-pan', 'data-i18n-title': 'tool.pan' }, '⠿');
    pan.title = t('tool.pan');
    pan.addEventListener('pointerdown', (e) => {
      if (S.locked || !e.isPrimary) return;
      e.preventDefault();
      e.stopPropagation();
      const over = cropOverflow(pl, photo, box);
      const sx = e.clientX, sy = e.clientY;
      const ofx = pl.focus_x ?? 0.5, ofy = pl.focus_y ?? 0.5;
      S.dragging = true;
      const move = (ev) => {
        if (S.pinching) return;
        // Drag right -> reveal more of the photo's left side.
        if (over.x > 0) pl.focus_x = clamp(ofx - (ev.clientX - sx) / over.x, 0, 1);
        if (over.y > 0) pl.focus_y = clamp(ofy - (ev.clientY - sy) / over.y, 0, 1);
        placeRect(box, pl);
      };
      const up = () => {
        S.dragging = false;
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        syncSpreadHalf(pl);
        markDirty();
        renderCanvas(true);      // redraw the facing half with the new crop
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
    box.append(pan);
  }

  // In a grid, dragging a photo swaps it with the slot it is dropped on —
  // free positioning would only let the user break the grid.
  if (multi) {
    box.addEventListener('pointerdown', (e) => {
      if (S.locked || !e.isPrimary) return;
      e.preventDefault();
      e.stopPropagation();
      const sx = e.clientX, sy = e.clientY;
      let moved = false;
      const move = (ev) => {
        if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 5) return;
        if (!moved) {
          moved = true;
          S.dragging = true;
          select({ kind: 'placement', idx }, true);
          box.classList.add('swapping');
        }
        box.style.transform = `translate(${ev.clientX - sx}px, ${ev.clientY - sy}px)`;
      };
      const up = (ev) => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        box.style.transform = '';
        box.classList.remove('swapping');
        if (!moved) { select({ kind: 'placement', idx }); return; }
        S.dragging = false;
        const target = slotIndexAt(ev.clientX, ev.clientY, page);
        if (target !== -1 && target !== idx) {
          const list = page.placements;
          if (target < list.length) {
            [list[idx], list[target]] = [list[target], list[idx]];
          } else {                      // dropped on an empty slot: move there
            list.push(list.splice(idx, 1)[0]);
          }
          reflowSlots(page);
          markDirty();
        }
        renderCanvas(true);
        renderFilm();
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
    return finishPlacement(box, pl, idx, multi);
  }

  // Drag to move; a still tap/click just selects.
  box.addEventListener('pointerdown', (e) => {
    if (S.locked || !e.isPrimary || e.target.classList.contains('rs')) return;
    e.preventDefault();
    e.stopPropagation();
    const scale = canvasScale();
    const snap = makeSnap();
    const sx = e.clientX, sy = e.clientY, ox = pl.x_mm, oy = pl.y_mm;
    let moved = false;
    S.dragging = true;
    const move = (ev) => {
      if (S.pinching) return;
      if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 4) return;
      if (!moved) { moved = true; select({ kind: 'placement', idx }, true); box.classList.add('sel'); }
      const cx = snap.axis('x', ox + (ev.clientX - sx) / scale + pl.w_mm / 2, TRIM_W / 2);
      const cy = snap.axis('y', oy + (ev.clientY - sy) / scale + pl.h_mm / 2, TRIM_H / 2);
      pl.x_mm = clamp(cx - pl.w_mm / 2,
                      -BLEED, Math.max(-BLEED, CANVAS_W - BLEED - pl.w_mm));
      pl.y_mm = clamp(cy - pl.h_mm / 2,
                      -BLEED, Math.max(-BLEED, CANVAS_H - BLEED - pl.h_mm));
      placeRect(box, pl);
      snap.guides(pl.x_mm + pl.w_mm / 2, pl.y_mm + pl.h_mm / 2);
    };
    const up = () => {
      S.dragging = false;
      clearSnapGuides();
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (moved) markDirty();
      // A still tap selects — unless something (e.g. type-anywhere on this
      // same tap) already re-rendered and replaced this element.
      else if (box.isConnected) select({ kind: 'placement', idx });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  return finishPlacement(box, pl, idx, multi);
}

/* Corner handles and pinch belong to single-slot pages only: in a grid the
   rectangle is the layout's to decide. */
function finishPlacement(box, pl, idx, multi) {
  if (multi) {
    // A grid slot is fixed, so pinching zooms the photo within it rather
    // than resizing the frame.
    attachPinch(box, {
      getState: () => ({ z: pl.zoom || 1 }),
      apply: (f, _ang, o) => {
        pl.zoom = clamp(o.z * f, 1, 4);
        placeRect(box, pl);
      },
      end: () => { markDirty(); renderCanvas(true); },
    });
    return box;
  }
  if (isSel('placement', idx) && !S.locked) {
    for (const corner of ['nw', 'ne', 'sw', 'se']) {
      const handle = h('div', { class: `rs ${corner}` });
      handle.addEventListener('pointerdown',
        (e) => startPlacementResize(e, box, pl, corner));
      box.append(handle);
    }
  }

  attachPinch(box, {
    getState: () => ({ x: pl.x_mm, y: pl.y_mm, w: pl.w_mm, h: pl.h_mm }),
    apply: (f, _ang, o) => {
      const w = clamp(o.w * f, 20, CANVAS_W);
      const hh = clamp(o.h * f, 20, CANVAS_H);
      pl.x_mm = clamp(o.x + (o.w - w) / 2, -BLEED, Math.max(-BLEED, CANVAS_W - BLEED - w));
      pl.y_mm = clamp(o.y + (o.h - hh) / 2, -BLEED, Math.max(-BLEED, CANVAS_H - BLEED - hh));
      pl.w_mm = w;
      pl.h_mm = hh;
      placeRect(box, pl);
    },
    end: () => { markDirty(); renderSelToolbar(); },
  });
  return box;
}

function startPlacementResize(e, box, pl, corner) {
  e.preventDefault();
  e.stopPropagation();
  const scale = canvasScale();
  const sx = e.clientX, sy = e.clientY;
  const o = { x: pl.x_mm, y: pl.y_mm, w: pl.w_mm, h: pl.h_mm };
  const MIN = 20;
  S.dragging = true;
  const move = (ev) => {
    const dx = (ev.clientX - sx) / scale, dy = (ev.clientY - sy) / scale;
    let { x, y, w, h } = { x: o.x, y: o.y, w: o.w, h: o.h };
    if (corner.includes('e')) w = o.w + dx;
    if (corner.includes('s')) h = o.h + dy;
    if (corner.includes('w')) w = o.w - dx;
    if (corner.includes('n')) h = o.h - dy;
    w = clamp(w, MIN, CANVAS_W);
    h = clamp(h, MIN, CANVAS_H);
    if (corner.includes('w')) x = o.x + (o.w - w);
    if (corner.includes('n')) y = o.y + (o.h - h);
    x = clamp(x, -BLEED, CANVAS_W - BLEED - w);
    y = clamp(y, -BLEED, CANVAS_H - BLEED - h);
    Object.assign(pl, { x_mm: x, y_mm: y, w_mm: w, h_mm: h });
    placeRect(box, pl);
  };
  const up = () => {
    S.dragging = false;
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    markDirty();
    renderSelToolbar();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

function makeTextBox(tb) {
  const box = h('div', {
    class: 'textbox' + (isSel('text', tb.id) ? ' sel' : '')
      + (tb.y_mm < 18 ? ' flip' : ''),
    'data-id': tb.id,
    style: `left:${pct(tb.x_mm + BLEED, CANVAS_W)};top:${pct(tb.y_mm + BLEED, CANVAS_H)};` +
           `width:${pct(tb.w_mm, CANVAS_W)};min-height:${pct(tb.h_mm, CANVAS_H)};` +
           `font-size:${ptSize(tb.size_pt)};text-align:${tb.align};color:${tb.color};` +
           `font-family:${fontStack(tb.font)}` +
           (tb.rotation ? `;transform:rotate(${tb.rotation}deg)` : ''),
  });
  const content = h('div', {
    class: 'textbox-content',
    // On a small screen the words are typed in the type bar — openTypeBar().
    contenteditable: S.locked || compact() ? 'false' : 'true',
    'data-ph': t('tool.addText').replace('+ ', ''),
  }, tb.content);
  content.addEventListener('input', () => {
    // One line (see oneLine). A break at the very end is the browser's own
    // bookkeeping and is simply not stored; one in the middle got here some
    // way Enter and paste do not cover (a drop, an input method) and is
    // taken out of the page as well as out of the words.
    const raw = content.innerText;
    const text = oneLine(raw);
    if (BREAKS.test(raw.replace(/[\r\n]+$/, ''))) {
      content.textContent = text;
      caretToEnd(content);
    }
    tb.content = text.slice(0, 1000);
    markDirty();
  });
  content.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); content.blur(); }
  });
  content.addEventListener('paste', (e) => {
    // As words, on one line — not as whatever markup they were copied with.
    const text = oneLine((e.clipboardData || window.clipboardData).getData('text'));
    e.preventDefault();
    if (text) document.execCommand('insertText', false, text);
  });
  content.addEventListener('focus', () => select({ kind: 'text', id: tb.id }, true));

  // Drag anywhere on the box to move it; a still click starts editing.
  // While the caret is inside, pointer events do native text selection and
  // the ⠿ handle moves the box instead.
  box.addEventListener('pointerdown', (e) => {
    if (S.locked || !e.isPrimary) return;
    if (document.activeElement === content) return;
    if (e.target.closest('.tb-handle, .tb-resize')) return;
    e.preventDefault();
    e.stopPropagation();
    const moved = startTextDrag(e, box, tb);
    moved.then((didMove) => {
      if (!didMove) {
        S.sel = { kind: 'text', id: tb.id };
        renderCanvas(true);
        focusSelText();
      }
    });
  });

  const handle = h('div', { class: 'tb-handle' }, '⠿');
  handle.addEventListener('pointerdown', (e) => {
    if (S.locked) return;
    e.preventDefault();
    e.stopPropagation();
    startTextDrag(e, box, tb);
  });

  const resize = h('div', { class: 'tb-resize' });
  resize.addEventListener('pointerdown', (e) => {
    if (S.locked) return;
    e.preventDefault();
    e.stopPropagation();
    const scale2 = canvasScale();
    const sx = e.clientX, sy = e.clientY, ow = tb.w_mm;
    const rad = ((tb.rotation || 0) * Math.PI) / 180;
    S.dragging = true;
    const move = (ev) => {
      const d = (ev.clientX - sx) * Math.cos(rad) + (ev.clientY - sy) * Math.sin(rad);
      tb.w_mm = clamp(ow + d / scale2, 20, TRIM_W - SAFE - tb.x_mm);
      box.style.width = pct(tb.w_mm, CANVAS_W);
    };
    const up = () => {
      S.dragging = false;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      markDirty();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  const rotate = h('div', { class: 'tb-rotate' }, '⟳');
  rotate.addEventListener('pointerdown', (e) => {
    if (S.locked) return;
    e.preventDefault();
    e.stopPropagation();
    startTextRotate(e, box, tb);
  });

  const scaleH = h('div', { class: 'tb-scale' });
  scaleH.addEventListener('pointerdown', (e) => {
    if (S.locked) return;
    e.preventDefault();
    e.stopPropagation();
    startTextScale(e, box, tb);
  });

  box.append(rotate, handle, content, resize, scaleH);

  attachPinch(box, {
    getState: () => ({ size: tb.size_pt, w: tb.w_mm, h: tb.h_mm,
                       x: tb.x_mm, y: tb.y_mm, rot: tb.rotation || 0 }),
    apply: (f, da, o) => {
      tb.size_pt = clamp(Math.round(o.size * f), 4, 144);
      tb.w_mm = clamp(o.w * f, 15, TRIM_W - 2 * SAFE);
      tb.h_mm = Math.max(5, o.h * f);
      tb.x_mm = clamp(o.x + (o.w - tb.w_mm) / 2, SAFE, Math.max(SAFE, TRIM_W - SAFE - tb.w_mm));
      tb.y_mm = clamp(o.y + (o.h - tb.h_mm) / 2, SAFE, Math.max(SAFE, TRIM_H - SAFE - tb.h_mm));
      tb.rotation = normDeg(o.rot + da);
      box.style.left = pct(tb.x_mm + BLEED, CANVAS_W);
      box.style.top = pct(tb.y_mm + BLEED, CANVAS_H);
      box.style.width = pct(tb.w_mm, CANVAS_W);
      box.style.minHeight = pct(tb.h_mm, CANVAS_H);
      box.style.fontSize = ptSize(tb.size_pt);
      box.style.transform = tb.rotation ? `rotate(${tb.rotation}deg)` : '';
    },
    end: () => { markDirty(); renderCanvas(true); renderSelToolbar(); },
  });
  return box;
}

/* Rotate about the box centre; angles are clockwise degrees like CSS.
   Snaps to the compass points within 5°. */
function startTextRotate(e, box, tb) {
  S.dragging = true;
  const r = box.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  const start = (Math.atan2(e.clientY - cy, e.clientX - cx) * 180) / Math.PI;
  const orig = tb.rotation || 0;
  const move = (ev) => {
    const a = (Math.atan2(ev.clientY - cy, ev.clientX - cx) * 180) / Math.PI;
    let rot = orig + (a - start);
    rot = ((rot + 180) % 360 + 360) % 360 - 180;
    for (const snapTo of [0, 90, 180, -90, -180]) {
      if (Math.abs(rot - snapTo) < 5) { rot = snapTo === -180 ? 180 : snapTo; break; }
    }
    tb.rotation = Math.round(rot * 10) / 10;
    box.style.transform = tb.rotation ? `rotate(${tb.rotation}deg)` : '';
  };
  const up = () => {
    S.dragging = false;
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    markDirty();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

/* Corner drag scales the font (and the box with it), keeping the centre. */
function startTextScale(e, box, tb) {
  S.dragging = true;
  const r = box.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  const d0 = Math.max(8, Math.hypot(e.clientX - cx, e.clientY - cy));
  const o = { size: tb.size_pt, w: tb.w_mm, h: tb.h_mm, x: tb.x_mm, y: tb.y_mm };
  const move = (ev) => {
    const f = clamp(Math.hypot(ev.clientX - cx, ev.clientY - cy) / d0, 0.25, 6);
    tb.size_pt = clamp(Math.round(o.size * f), 4, 144);
    tb.w_mm = clamp(o.w * f, 15, TRIM_W - 2 * SAFE);
    tb.h_mm = Math.max(5, o.h * f);
    tb.x_mm = clamp(o.x + (o.w - tb.w_mm) / 2, SAFE, Math.max(SAFE, TRIM_W - SAFE - tb.w_mm));
    tb.y_mm = clamp(o.y + (o.h - tb.h_mm) / 2, SAFE, Math.max(SAFE, TRIM_H - SAFE - tb.h_mm));
    box.style.left = pct(tb.x_mm + BLEED, CANVAS_W);
    box.style.top = pct(tb.y_mm + BLEED, CANVAS_H);
    box.style.width = pct(tb.w_mm, CANVAS_W);
    box.style.minHeight = pct(tb.h_mm, CANVAS_H);
    box.style.fontSize = ptSize(tb.size_pt);
  };
  const up = () => {
    S.dragging = false;
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    markDirty();
    renderSelToolbar();   // sync the pt select with the new size
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

/* Shared text-box move logic; resolves to true if the pointer actually
   dragged (vs a still click). */
function startTextDrag(e, box, tb) {
  return new Promise((resolve) => {
    const scale = canvasScale();
    const snap = makeSnap();
    const sx = e.clientX, sy = e.clientY, ox = tb.x_mm, oy = tb.y_mm;
    let moved = false;
    S.dragging = true;
    const move = (ev) => {
      if (S.pinching) return;
      if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 4) return;
      if (!moved) {
        moved = true;
        S.sel = { kind: 'text', id: tb.id };
        highlightSel();
        box.classList.add('sel');
        renderSelToolbar();
      }
      const cx = snap.axis('x', ox + (ev.clientX - sx) / scale + tb.w_mm / 2, TRIM_W / 2);
      const cy = snap.axis('y', oy + (ev.clientY - sy) / scale + tb.h_mm / 2, TRIM_H / 2);
      tb.x_mm = clamp(cx - tb.w_mm / 2,
                      SAFE, Math.max(SAFE, TRIM_W - SAFE - tb.w_mm));
      tb.y_mm = clamp(cy - tb.h_mm / 2,
                      SAFE, Math.max(SAFE, TRIM_H - SAFE - tb.h_mm));
      box.style.left = pct(tb.x_mm + BLEED, CANVAS_W);
      box.style.top = pct(tb.y_mm + BLEED, CANVAS_H);
      snap.guides(tb.x_mm + tb.w_mm / 2, tb.y_mm + tb.h_mm / 2);
    };
    const up = () => {
      S.dragging = false;
      clearSnapGuides();
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (moved) markDirty();
      resolve(moved);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
}

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

/* Normalize to (-180, 180] and snap within 5° of the compass points. */
function normDeg(rot) {
  rot = ((rot + 180) % 360 + 360) % 360 - 180;
  for (const snapTo of [0, 90, 180, -90, -180]) {
    if (Math.abs(rot - snapTo) < 5) return snapTo === -180 ? 180 : snapTo;
  }
  return Math.round(rot * 10) / 10;
}

/* Two-finger pinch on an element: apply(scaleFactor, angleDelta, startState)
   on every move, end() once. Touch pointers only; single-finger drags check
   S.pinching and stand down while a pinch is active. */
function attachPinch(el, opts) {
  const pts = new Map();
  let base = null;
  const winMove = (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (base && pts.size >= 2) {
      const [a, b] = [...pts.values()];
      const f = Math.max(0.05, Math.hypot(a.x - b.x, a.y - b.y) / base.d);
      const ang = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
      opts.apply(f, ang - base.ang, base.state);
    }
  };
  const winUp = (e) => {
    if (!pts.delete(e.pointerId)) return;
    if (base && pts.size < 2) {
      base = null;
      pts.clear();
      S.pinching = false;
      S.dragging = false;
      window.removeEventListener('pointermove', winMove);
      window.removeEventListener('pointerup', winUp);
      window.removeEventListener('pointercancel', winUp);
      opts.end();
    }
  };
  el.addEventListener('pointerdown', (e) => {
    if (S.locked || e.pointerType !== 'touch') return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      base = {
        d: Math.max(8, Math.hypot(a.x - b.x, a.y - b.y)),
        ang: (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI,
        state: opts.getState(),
      };
      S.pinching = true;
      S.dragging = true;
      e.preventDefault();
      window.addEventListener('pointermove', winMove);
      window.addEventListener('pointerup', winUp);
      window.addEventListener('pointercancel', winUp);
    }
  });
}

function isSel(kind, key) {
  if (!S.sel || S.sel.kind !== kind) return false;
  return kind === 'placement' ? S.sel.idx === key : S.sel.id === key;
}

function select(sel, keepFocus) {
  S.sel = sel;
  if (keepFocus) { renderSelToolbar(); highlightSel(); return; }
  renderCanvas(true);
}

function highlightSel() {
  for (const el of document.querySelectorAll('.textbox, .placement, .sticker')) {
    el.classList.remove('sel');
  }
  if (!S.sel) return;
  const el = S.sel.kind === 'placement'
    ? document.querySelector(`.placement[data-idx="${S.sel.idx}"]`)
    : S.sel.kind === 'sticker'
      ? document.querySelector(`.sticker[data-id="${S.sel.id}"]`)
      : document.querySelector(`.textbox[data-id="${S.sel.id}"]`);
  if (el) el.classList.add('sel');
}

/* ---------- selection toolbar ---------- */

/* The tick that lets go of the selection.
 *
 * Only shown when the selection's tools have taken the whole tool row (see
 * `fitTools`), which is when it is needed: the page's own tools are out of
 * sight, and on a phone a page that fills the screen leaves almost nothing
 * round it to tap in order to deselect. Drawn, like the cross, so it looks
 * the same on every phone instead of however that phone draws a check mark.
 */
function tick(px = 14) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(px));
  svg.setAttribute('height', String(px));
  svg.setAttribute('viewBox', '0 0 14 14');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M2 7.5l3.4 3.4L12 3.6');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

function deselect() {
  // Blur first: a redraw is refused while the caret is in something on the
  // page, and on a phone this is also what puts the keyboard away.
  if (document.activeElement && document.activeElement !== document.body) {
    document.activeElement.blur();
  }
  S.sel = null;
  renderCanvas(true);
}

let shownSel = '';

function renderSelToolbar() {
  // The type bar belongs to one text box, or to the cover's title. Whatever
  // else is selected now — or nothing, or another page — it is not typing
  // into that any more.
  if (typing && !typingStillSelected()) closeTypeBar();
  drawSelToolbar();
  fitTools();
  // A different thing selected starts its tools from the beginning; the same
  // thing redrawn (a zoom step, a new colour) stays where it was scrolled to.
  const now = S.sel ? `${S.page}:${S.sel.kind}:${S.sel.idx ?? S.sel.id ?? ''}` : '';
  if (now !== shownSel) {
    shownSel = now;
    document.querySelector('.stage-toolbar').scrollLeft = 0;
  }
}

function drawSelToolbar() {
  const bar = $('sel-toolbar');
  bar.innerHTML = '';
  if (!S.sel || S.locked) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');
  bar.append(h('button', {
    class: 'btn small sel-done', type: 'button',
    'aria-label': t('tool.done'), title: t('tool.done'), onclick: deselect,
  }, tick()));

  if (S.sel.kind === 'placement') {
    const page = pageDoc();
    const idx = S.sel.idx || 0;
    const pl = page.placements[idx];
    if (!pl) { bar.classList.add('hidden'); return; }
    if (pageSlots(page).length === 1) {
      // Single-photo page: the two classic framings are layouts of their own.
      const current = pageLayoutId(page);
      bar.append(
        h('button', {
          class: 'btn small' + (current === 'full' ? ' active' : ''),
          onclick: () => applyLayout('full'),
        }, t('tool.fullPage')),
        h('button', {
          class: 'btn small' + (current === 'inset' ? ' active' : ''),
          onclick: () => applyLayout('inset'),
        }, t('tool.inset')),
      );
    }
    if (facingPage(S.page) !== -1) {
      bar.append(h('button', {
        class: 'btn small' + (pl.spread_id ? ' active' : ''),
        onclick: () => (pl.spread_id ? unspanFold(pl) : spanAcrossFold(pl)),
      }, pl.spread_id ? t('tool.unspan') : t('tool.span')));
    }
    if (pl.fit !== 'contain') {
      // Zoom into the framed crop; panning is the ⠿ handle on the photo.
      const zoomBy = (delta) => {
        pl.zoom = clamp(Math.round(((pl.zoom || 1) + delta) * 100) / 100, 1, 4);
        syncSpreadHalf(pl);
        markDirty();
        renderCanvas(true);
      };
      bar.append(
        h('button', {
          class: 'btn small', title: t('tool.zoomOut'),
          disabled: (pl.zoom || 1) <= 1 ? '' : null,
          onclick: () => zoomBy(-0.25),
        }, '−'),
        h('button', {
          class: 'btn small', title: t('tool.zoomIn'),
          onclick: () => zoomBy(0.25),
        }, '+'),
      );
    }
    bar.append(
      h('button', {
        class: 'btn small',
        onclick: () => {
          pl.fit = pl.fit === 'cover' ? 'contain' : 'cover';
          markDirty();
          renderCanvas(true);
        },
      }, pl.fit === 'cover' ? t('tool.fitContain') : t('tool.fitCover')),
      h('button', {
        class: 'btn small danger pin',
        onclick: () => {
          if (pl.spread_id) unspanFold(pl);   // drop the far half first
          page.placements.splice(idx, 1);
          reflowSlots(page);
          S.sel = null;
          markDirty();
          renderCanvas(true);
          renderFilm();
          renderTray();
        },
      }, t('tool.remove')),
    );
  } else if (S.sel.kind === 'text') {
    const page = S.book.layout.pages[S.page];
    const tb = page.texts.find((x) => x.id === S.sel.id);
    if (!tb) { bar.classList.add('hidden'); return; }
    const fontSel = h('select', { 'aria-label': 'Font' });
    for (const f of Object.keys(FONTS)) {
      fontSel.append(h('option', {
        value: f, selected: fontKey(tb.font) === f ? '' : null,
        style: `font-family:${FONTS[f]}`,
      }, FONT_LABELS[f]));
    }
    fontSel.addEventListener('change', () => {
      tb.font = fontSel.value;
      markDirty();
      renderCanvas(true);
    });
    const size = h('select', { 'aria-label': 'Size' });
    const sizes = [9, 11, 14, 18, 24, 32];
    if (!sizes.includes(tb.size_pt)) sizes.push(tb.size_pt);
    for (const v of sizes.sort((a, b) => a - b)) {
      size.append(h('option', { value: v, selected: tb.size_pt === v ? '' : null }, `${v} pt`));
    }
    size.addEventListener('change', () => {
      tb.size_pt = Number(size.value);
      markDirty();
      renderCanvas(true);
    });
    const color = colorControl(tb.color, t('tool.textColor'), (colour) => {
      tb.color = colour;
      markDirty();
      renderCanvas(true);
    });
    bar.append(fontSel, size);
    for (const [al, label] of [['left', '⇤'], ['center', '↔'], ['right', '⇥']]) {
      bar.append(h('button', {
        class: 'btn small' + (tb.align === al ? ' active' : ''),
        onclick: () => { tb.align = al; markDirty(); renderCanvas(true); },
      }, label));
    }
    bar.append(color, h('button', {
      class: 'btn small danger pin',
      onclick: () => {
        page.texts = page.texts.filter((x) => x.id !== tb.id);
        S.sel = null;
        markDirty();
        renderCanvas(true);
      },
    }, t('tool.remove')));
  } else if (S.sel.kind === 'sticker') {
    const list = currentStickerList();
    const st = list.find((x) => x.id === S.sel.id);
    if (!st) { bar.classList.add('hidden'); return; }
    bar.append(h('button', {
      class: 'btn small danger pin',
      onclick: () => {
        list.splice(list.indexOf(st), 1);
        S.sel = null;
        markDirty();
        renderCanvas(true);
      },
    }, t('tool.remove')));
  } else if (S.sel.kind === 'cover') {
    const cover = S.book.layout.cover;
    const fontSel = h('select', { 'aria-label': 'Font' });
    for (const f of Object.keys(FONTS)) {
      fontSel.append(h('option', {
        value: f, selected: fontKey(cover.title_font) === f ? '' : null,
        style: `font-family:${FONTS[f]}`,
      }, FONT_LABELS[f]));
    }
    fontSel.addEventListener('change', () => {
      cover.title_font = fontSel.value;
      markDirty();
      renderCanvas(true);
    });
    const size = h('select', { 'aria-label': t('tool.titleSize') });
    const sizes = [20, 28, 36];
    if (!sizes.includes(cover.title_size_pt)) sizes.push(cover.title_size_pt);
    for (const v of sizes.sort((a, b) => a - b)) {
      size.append(h('option', { value: v, selected: cover.title_size_pt === v ? '' : null }, `${v} pt`));
    }
    size.addEventListener('change', () => {
      cover.title_size_pt = Number(size.value);
      markDirty();
      renderCanvas(true);
    });
    bar.append(fontSel, size);
    /* The title's colour lives with the page's tools, beside the cover's
       colour. When the title's tools have the row to themselves those are
       out of sight, and changing the colour of the thing you have selected
       would mean letting go of it first — so it comes along. Hidden while
       both sets are showing, or there would be two of it. */
    if (coverHasTitle(cover)) {
      const titleColor = colorControl(
        cover.title_color || (cover.photo_id ? '#ffffff' : '#1a1a1a'),
        t('tool.titleColor'), (v) => {
          cover.title_color = v;
          for (const inp of document.querySelectorAll('.cover-titles input')) {
            inp.style.color = v;
          }
          markDirty();
        });
      titleColor.classList.add('ctx-only');
      bar.append(titleColor);
    }
    /* Two different removals used to be one button labelled "Remove" (A104).
       Selecting the title block offered it, and it cleared `cover.photo_id`
       — so on a cover with no photo it was a button you could press that did
       nothing, and on a cover with one it deleted the photo when the thing
       selected was the text. Both now say which they mean, and the photo one
       is only there when there is a photo to remove. */
    bar.append(h('button', {
      class: 'btn small danger',
      onclick: () => {
        S.titleStash = { title: cover.title, subtitle: cover.subtitle };
        cover.title = '';
        cover.subtitle = '';
        S.sel = null;
        markDirty();
        renderCanvas(true);
        renderFilm();
      },
    }, t('tool.removeTitle')));
    if (cover.photo_id) {
      bar.append(h('button', {
        class: 'btn small danger',
        onclick: () => {
          cover.photo_id = null;
          S.sel = null;
          markDirty();
          renderCanvas(true);
          renderFilm();
        },
      }, t('tool.removePhoto')));
    }
  }
}

/* Put an empty title block on the cover and start typing in it.
 *
 * Empty, not prefilled: putting words there that the customer did not ask
 * for is what this whole change is about. The block survives because it is
 * selected, and clicking away without typing removes it again — which is
 * the same rule as everywhere else and means pressing this by accident
 * costs nothing. */
function addCoverTitle() {
  if (S.locked || S.page !== -1) return;
  select({ kind: 'cover' });
  if (compact()) { openCoverTypeBar('title'); return; }
  const el = document.querySelector('.cover-title');
  if (el) el.focus();
}

/* Typing the first character of the cover's words, or deleting the last,
   changes what the toolbar should offer: `+ Title` stops applying and `Title
   colour` starts (A104). Neither was noticing, because editing in place does
   not redraw the canvas — so a customer typed a title and the colour control
   for it stayed missing until something else happened to re-render.
   `before` is whether `cover` had a title before this keystroke. */
function coverWordsChanged(cover, before) {
  if (before === coverHasTitle(cover)) return;
  updatePageLabel();
  renderPageTools();
  // The title's own tools gain or lose its colour by the same rule, and
  // the row is measured again now that what is in it has changed.
  renderSelToolbar();
}

/* ---------- typing ---------- */

/* Page text is ONE line. The printed page and the preview both draw it as a
   single line from a single point; neither wraps it and neither knows what a
   line break is. The editor did not know that: Enter put a break in, the
   editor showed two lines until the next redraw, the print file would have
   shown one line with a box where the break was — and the preview refused
   to draw at all ("can't measure length of multiline text"), which the
   customer saw as "Preview failed — try again" with nothing to say why and
   no way to order the book until they happened to delete the right text.

   So a break becomes a space, here and on the server, and Enter means what
   it means in every other one-line field: done. */
const BREAKS = /[\r\n\t\u000b\u000c\u001c-\u001e\u0085\u2028\u2029]+/;
const oneLine = (text) => String(text || '').split(BREAKS).filter(Boolean).join(' ');

function caretToEnd(el) {
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

/* The page is drawn at the size it will print — that is what makes it a
   preview. On a phone it also makes text unusable to type: 14pt on a page
   drawn 176px wide is letters under 6px tall, typed into a box 16px high,
   usually under the keyboard.

   So on a small screen the words are typed in a field of their own: one
   line, at a size that can be read, at the top of the page's area where no
   keyboard reaches. The box on the page is not editable there; it shows the
   words arriving, at their true size. A real <input>, not a second
   contenteditable: it has a keyboard "done" key, it cannot hold a line
   break, and it survives the page being redrawn underneath it.

   Tied to the same width as the stacked layout (editor.css, max-width
   860px) so the two cannot disagree about what a small screen is. */
const compact = () => window.matchMedia('(max-width: 860px)').matches;

/* WHAT the type bar is typing into: a text box, by its page and its id —
   never the box itself — or the cover's title and subtitle, as { page: -1 }.
   The layout is one tree and it is replaced whole (by the server's copy
   after a save, by a reload after a conflict). A box kept from before such a
   swap is no longer part of the book: words typed into it showed in the
   field, went nowhere, and vanished from the page at the next redraw. Hence
   `typedInto()`, which finds it again every time.

   `typing.into` is what it found at the last keystroke, once there has been
   one — kept only to be compared with what it finds when typing ends, never
   written to. */
let typing = null;

/* True from the moment the field opens until the next press begins. See
   `bindTypeBar`. */
let typingJustOpened = false;

/* What the last press came down on (the same listener keeps it): a click on
   the page is only a tap on the page if it began there. */
let pressedOn = null;

const typingOnCover = () => !!typing && typing.page === -1;

/* What the bar's words belong to, as the book holds it now — whichever page
   is showing. */
function typingTarget() {
  // (A book that has been ordered since takes no more typing.)
  if (!typing || !S.book || S.locked) return null;
  if (typing.page === -1) return S.book.layout.cover;
  const page = S.book.layout.pages[typing.page];
  return (page && page.texts.find((x) => x.id === typing.id)) || null;
}

/* The same, for a keystroke: only while its page is the one showing. */
function typedInto() {
  return typing && S.page === typing.page ? typingTarget() : null;
}

/* Is the thing being typed into still the thing selected? */
function typingStillSelected() {
  if (!typing || !S.sel || S.page !== typing.page) return false;
  return typing.page === -1
    ? S.sel.kind === 'cover'
    : S.sel.kind === 'text' && S.sel.id === typing.id;
}

/* One of the bar's two fields, made ready. The second is the cover's
   subtitle and is put away (`null`) while page text is being typed. */
function setTypeField(field, words, label, max) {
  field.classList.toggle('hidden', words === null);
  if (words === null) { field.value = ''; return; }
  field.value = words;
  field.maxLength = max;
  field.placeholder = label;
  field.setAttribute('aria-label', label);
}

function showTypeBar(field) {
  typingJustOpened = true;
  $('type-bar').classList.remove('hidden');
  field.focus();
  // At the end, where the next word goes. (A field that takes focus from a
  // script selects nothing and puts the caret wherever the browser likes.)
  field.setSelectionRange(field.value.length, field.value.length);
}

function openTypeBar() {
  const tb = S.sel && S.sel.kind === 'text' && S.page >= 0 && !S.locked
    ? S.book.layout.pages[S.page].texts.find((x) => x.id === S.sel.id) : null;
  if (!tb) return;
  typing = { page: S.page, id: tb.id };
  setTypeField($('type-field'), oneLine(tb.content),
               t('tool.addText').replace('+ ', ''), 1000);
  setTypeField($('type-field-2'), null);
  showTypeBar($('type-field'));
}

/* The cover's words, typed the same way and for the same reason — more
   reason: a 28pt title on a cover drawn 176px wide is 11px type and its
   subtitle under 6px, both in fields ON the cover, and an iPhone zooms the
   whole page in when a field under 16px takes the caret and leaves it
   zoomed.

   Two fields, because the cover has two lines and the second is far too
   small on a phone to be picked out with a finger — side by side in the one
   row, so that the bar is no taller than it is for page text (editor.css
   gives the one being typed in most of it). `which` is the one the caret
   starts in: the line that was tapped. */
function openCoverTypeBar(which) {
  if (S.locked || S.page !== -1 || !S.sel || S.sel.kind !== 'cover') return;
  const cover = S.book.layout.cover;
  const first = $('type-field'), second = $('type-field-2');
  if (!typingOnCover()) {
    // (Not when it is open on the cover already — a tap on the other line
    // only moves the caret, and must not rewrite what is being typed.)
    // Named as the settings panel names the same two fields — "Title",
    // "Subtitle" — rather than as the cover's own placeholders do ("Add a
    // title"): the field that is not being typed in is a narrow one, and
    // these are the words that fit it.
    typing = { page: -1 };
    setTypeField(first, oneLine(cover.title), t('cfg.titleText'), 200);
    setTypeField(second, oneLine(cover.subtitle), t('cfg.subtitleText'), 200);
  }
  showTypeBar(which === 'subtitle' ? second : first);
}

/* The bar's words into what they belong to; true if that changed it. */
function putTyped(into, onCover) {
  if (onCover) {
    const title = oneLine($('type-field').value).slice(0, 200);
    const subtitle = oneLine($('type-field-2').value).slice(0, 200);
    if ((into.title || '') === title && (into.subtitle || '') === subtitle) return false;
    into.title = title;
    into.subtitle = subtitle;
    return true;
  }
  const words = oneLine($('type-field').value).slice(0, 1000);
  if (into.content === words) return false;
  into.content = words;
  return true;
}

function closeTypeBar() {
  const bar = $('type-bar');
  if (!typing && bar.classList.contains('hidden')) return;
  // Every keystroke has already put the field's words where they belong —
  // in the book as it was at that keystroke. If the book has been replaced
  // since (a save refused because the book changed somewhere else, and the
  // book fetched again), the copy now in its place has never seen them, and
  // they are put into it here.
  //
  // Only then. When what took the last keystroke is still what is in the
  // book, anything else it says now it was made to say on purpose, after
  // that keystroke: "Remove title" empties the title while its fields are
  // still open — on an iPhone a tapped button does not take the caret out of
  // them — and putting the fields' words back would undo the removal.
  //
  // Whichever page is showing by now: the tap that ended the typing may have
  // been a tap on another page, and the words belong to the page they were
  // typed on.
  //
  // Nothing is redrawn here: this runs in the middle of whatever tap ended
  // the typing, and that tap may be the start of a drag.
  const into = typingTarget();
  const onCover = typingOnCover();
  const last = typing ? typing.into : null;
  typing = null;
  typingJustOpened = false;
  if (into && last && into !== last && putTyped(into, onCover)) markDirty();
  bar.classList.add('hidden');
  const a = document.activeElement;
  if (a && bar.contains(a)) a.blur();
}

/* The words on the cover itself, as they are typed in the bar. */
function showCoverWords(cover) {
  const title = document.querySelector('#page-canvas .cover-title');
  const subtitle = document.querySelector('#page-canvas .cover-subtitle');
  // Both lines are there for as long as the block is selected, which is for
  // as long as the bar is open on it. If one is not, draw the cover again.
  if (!title || !subtitle) { renderCanvas(true); return; }
  title.value = cover.title || '';
  subtitle.value = cover.subtitle || '';
}

function bindTypeBar() {
  const bar = $('type-bar');
  const fields = [$('type-field'), $('type-field-2')];
  const typed = () => {
    const into = typedInto();
    if (!into) {
      // Its box is no longer in the book: the book was replaced by a newer
      // copy that never had it. Put the field away and draw what the book
      // holds now, so the page shows no box that is not in it.
      closeTypeBar();
      renderCanvas(true);
      return;
    }
    typing.into = into;       // what took this keystroke: see closeTypeBar
    if (typingOnCover()) {
      const before = coverHasTitle(into);
      putTyped(into, true);
      showCoverWords(into);
      markDirty();
      coverWordsChanged(into, before);
      return;
    }
    putTyped(into, false);
    const shown = document.querySelector(`.textbox[data-id="${into.id}"] .textbox-content`);
    if (shown) shown.textContent = into.content;
    markDirty();
  };
  for (const field of fields) {
    field.addEventListener('input', typed);
    field.addEventListener('keydown', (e) => {
      // (Not while an input method is still composing: there Enter picks the
      // candidate, and is not ours.)
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); field.blur(); }
    });
  }
  // Done typing, however it happened: Enter, the keyboard's own "done", a tap
  // somewhere else. The box stays selected, so its font and colour are still
  // in the tool row for the words just typed. From one of the cover's two
  // fields to the other is not the end of typing: the caret has only moved,
  // and the browser says where to.
  bar.addEventListener('focusout', (e) => {
    if (e.relatedTarget && bar.contains(e.relatedTarget)) return;
    closeTypeBar();
  });

  /* The tap that opens the field must not also be the tap that closes it.

     A finger's tap is followed, once the finger has lifted, by a mouse press
     at the same spot — for the sake of pages that only know about mice — and
     a mouse press on something that cannot take the caret takes it away from
     whatever has it. Double-tapping the page to type there opens the field
     as the finger lifts, so that late press landed on the page and shut the
     field again before a letter could be typed: a box appeared, selected,
     with nowhere to type into it. (A tap on the cover's title opens it as
     the finger lifts too.)

     So the press that belongs to the opening tap is told to leave the caret
     alone. It is recognised by order, not by a timer: it is the one mouse
     press that arrives after the field opened and before any new press has
     begun (a pointerdown always comes first, for a finger and for a real
     mouse alike). */
  document.addEventListener('pointerdown', (e) => {
    typingJustOpened = false;
    pressedOn = e.target instanceof Element ? e.target : null;
  }, true);
  document.addEventListener('mousedown', (e) => {
    if (typingJustOpened && typing) e.preventDefault();
  }, true);
}

/* Ink for new text that can be read against what it lands on: white over a
   photograph, otherwise whichever of near-black and white the page colour
   calls for — the rule the cover title already follows. It was always
   near-black, and the place new text goes is the foot of the page, which in
   the commonest layout is the darker half of a photograph.

   A photo set to "fit" does not fill its slot, and the bands beside it are
   the page: white ink there would be white on white. Hence the rectangle the
   photo is actually drawn in, not the slot's. */
function inkAt(page, x_mm, y_mm) {
  for (const pl of page.placements) {
    const photo = photoById(pl.photo_id);
    // A place whose photo has gone is bare page until it is given another
    // (drafts from before deleting a photo took it off its pages, A80).
    if (!photo) continue;
    let r = pl;
    if (pl.fit === 'contain' && photo.width && photo.height) {
      const turned = Math.abs(pl.rotation || 0) % 180 === 90;
      const pw = turned ? photo.height : photo.width, ph = turned ? photo.width : photo.height;
      const k = Math.min(pl.w_mm / pw, pl.h_mm / ph);
      r = {
        x_mm: pl.x_mm + (pl.w_mm - pw * k) / 2, y_mm: pl.y_mm + (pl.h_mm - ph * k) / 2,
        w_mm: pw * k, h_mm: ph * k,
      };
    }
    if (x_mm >= r.x_mm && x_mm <= r.x_mm + r.w_mm
        && y_mm >= r.y_mm && y_mm <= r.y_mm + r.h_mm) return '#ffffff';
  }
  return autoTitleColor(page.bg_color);
}

function addTextBox() {
  addTextBoxAt(TRIM_W / 2, 177);   // classic caption spot near the bottom
}

/* "Type anywhere": create a text box centred on a point (trim mm), focused. */
function addTextBoxAt(cx, cy) {
  if (S.page < 0 || S.locked) return;
  const page = S.book.layout.pages[S.page];
  if (page.texts.length >= 20) return;
  const w = 70, hgt = 14;
  const x = clamp(cx - w / 2, SAFE, TRIM_W - SAFE - w);
  const y = clamp(cy - hgt / 2, SAFE, TRIM_H - SAFE - hgt);
  const tb = {
    id: `t${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`,
    x_mm: x, y_mm: y, w_mm: w, h_mm: hgt,
    content: '', font: 'sans', size_pt: 14, align: 'center',
    // Where the first line of type sits, not the middle of the box.
    color: inkAt(page, x + w / 2, y + (14 * PT_MM) / 2),
  };
  page.texts.push(tb);
  S.sel = { kind: 'text', id: tb.id };
  markDirty();
  renderCanvas(true);
  focusSelText();
}

/* ---------- filmstrip ---------- */

function renderFilm() {
  const nav = $('filmstrip');
  nav.innerHTML = '';
  const coverPhoto = S.book.layout.cover.photo_id
    ? photoById(S.book.layout.cover.photo_id) : null;
  const design = coverDesign();
  nav.append(filmItem(-1, coverPhoto, t('page.cover'), false,
                      design && design.thumb_url));
  S.book.layout.pages.forEach((page, i) => {
    const pl = page.placements[0];
    const photo = pl ? photoById(pl.photo_id) : null;
    nav.append(filmItem(i, photo, String(i + 1), !pl));
  });
  // Last, because that is where it is in the book. Never marked `empty`:
  // that class means "this page still needs a photo", and a blank back is a
  // finished back — auto-fill does not touch it and nothing should nag
  // about it.
  const back = backAsPage();
  const backPl = back.placements[0];
  nav.append(filmItem(BACK, backPl ? photoById(backPl.photo_id) : null,
                      t('page.back'), false,
                      design && design.back_display_url));
  const active = nav.querySelector('.film-item.active');
  if (active) revealInRow(nav, active);
}

function filmItem(index, photo, label, empty, artUrl) {
  // The cover and the back are the same printed sheet, so they share a
  // colour; only real pages carry one of their own.
  const bg = index < 0
    ? (S.book.layout.cover.bg_color || '#ffffff')
    : (S.book.layout.pages[index].bg_color || '#ffffff');
  const item = h('button', {
    // Named like the placements and stickers are, so a page can be found by
    // which page it is rather than by where it sits in the strip.
    'data-page': String(index),
    class: 'film-item' + (S.page === index ? ' active' : '') + (empty ? ' empty' : ''),
    onclick: () => { S.page = index; S.sel = null; renderCanvas(true); renderFilm(); },
    ondragover: (e) => { if (index !== -1) e.preventDefault(); },
    ondrop: (e) => {
      e.preventDefault();
      const id = e.dataTransfer.getData('text/mb-photo');
      if (id && index !== -1 && !S.locked) {
        S.page = index;
        placeOnPage(id, index, false);
      }
    },
  });
  const thumb = h('div', { class: 'film-thumb' });
  thumb.style.background = bg;
  // A design's artwork behind the photo, so a designed cover or back reads
  // as designed in the strip rather than as a flat colour (A95).
  if (artUrl) thumb.append(h('img', { class: 'film-art', src: artUrl, alt: '' }));
  if (photo && photo.thumb_url) thumb.append(h('img', { src: photo.thumb_url, alt: '' }));
  item.append(thumb, h('span', { class: 'film-label' }, label));
  return item;
}

/* ---------- header actions ---------- */

async function changeTier(next) {
  const cur = S.book.page_count;
  if (next === cur) return;
  if (next < cur) {
    const trailing = S.book.layout.pages.slice(next);
    // Stickers count too. The server's warning counts all three, so
    // checking two here meant a customer whose trailing pages held only
    // stickers lost them with no chance to say no (A82).
    const hasContent = trailing.some(
      (p) => p.placements.length || p.texts.length || (p.stickers || []).length);
    if (hasContent && !confirm(t('confirm.shrink'))) {
      $('tier-select').value = String(cur);
      return;
    }
  }
  if (!(await flushSave())) { $('tier-select').value = String(cur); return; }
  try {
    const r = await api.patchPageCount(S.creds, next, S.book.layout_version);
    S.book.page_count = r.page_count;
    S.book.layout = r.layout;
    S.book.layout_version = r.layout_version;
    if (S.page >= r.page_count) S.page = r.page_count - 1;
    for (const w of r.warnings || []) toast(w, 'warn');
    renderAll();
  } catch (e) {
    $('tier-select').value = String(cur);
    await handleActionError(e);
  }
}

/* What auto-fill just did, said accurately (P1-5).
 *
 * The ordering is the best thing this button does and the toast used to
 * report two numbers, so the customer never learned it happened. But it
 * only happens when the photos carry dates: EXIF is stripped by Telegram
 * and WhatsApp, and screenshots never had any, so a book assembled from
 * forwarded photos is placed in UPLOAD order (R2). Claiming otherwise
 * there would be a lie told at the one moment the customer could still
 * fix the order by hand — so each case gets its own sentence.
 *
 * `dated_count` is absent on a server older than this change; treating
 * that as "no dates" would mis-report every book, so fall back to the
 * bare count instead of guessing.
 */
function autoFillMessage(r) {
  const placed = r.placed_count;
  const left = (r.unplaced_photo_ids || []).length;
  const fits = left ? ` ${t('autofill.left', { left })}` : '';
  if (!placed) return t('autofill.none');
  if (typeof r.dated_count !== 'number') {
    return t('autofill.plain', { placed }) + fits;
  }
  const dated = r.dated_count;
  const how = dated === placed ? t('autofill.dated', { placed })
    : dated === 0 ? t('autofill.undated', { placed })
      : t('autofill.mixed', { placed, dated });
  return how + fits;
}

/* "Share preview" (CR-003-1).
 *
 * Copies the link rather than opening it: the owner wants to paste it into
 * a chat, and sending them to their own share page first is a detour. The
 * link is read-only and revocable, and minting it twice returns the same
 * one so a second press cannot invalidate what they already sent.
 */
async function shareBook() {
  const btn = $('btn-share');
  btn.disabled = true;
  try {
    const r = await api.createShare(S.creds);
    let copied = false;
    try {
      await navigator.clipboard.writeText(r.share_url);
      copied = true;
    } catch (e) { /* no clipboard permission: fall through to showing it */ }
    toast(copied ? t('share.copied') : r.share_url);
    S.book.shared = true;
    renderLinkState();
  } catch (e) {
    await handleActionError(e);
  } finally {
    btn.disabled = false;
  }
}

/* Which off-switches to show. Driven by the SERVER's answer, not by what
 * this tab happens to remember: a link minted on a phone yesterday must be
 * revocable from a laptop today, and the only thing that knows it exists is
 * the book payload. */
function renderLinkState() {
  const shared = !!(S.book && S.book.shared);
  const contrib = !!(S.book && S.book.has_contributor_link);
  $('btn-share-off').classList.toggle('hidden', !shared || S.locked);
  $('btn-contrib-off').classList.toggle('hidden', !contrib || S.locked);
}

/* Turn the share link off.
 *
 * Confirmed first, and the wording matters more than usual: this is
 * irreversible in the way that counts — the link the owner already sent to
 * their family stops opening, and pressing "share" again mints a DIFFERENT
 * one. Somebody who wanted to "refresh" the link needs to know that.
 */
async function revokeShare() {
  if (!confirm(t('share.offConfirm'))) return;
  const btn = $('btn-share-off');
  btn.disabled = true;
  try {
    await api.revokeShare(S.creds);
    S.book.shared = false;
    S.book.share_view_count = 0;
    renderLinkState();
    toast(t('share.offDone'));
  } catch (e) {
    await handleActionError(e);
  } finally {
    btn.disabled = false;
  }
}

/* Turn the contributor link off.
 *
 * The confirmation says what people are actually afraid of here: the
 * photographs their friends already sent STAY. Without that sentence the
 * safe action looks dangerous and nobody presses it — and a link nobody
 * dares turn off is a link that stays live for ever.
 */
async function revokeContributorLink() {
  if (!confirm(t('contrib.offConfirm'))) return;
  const btn = $('btn-contrib-off');
  btn.disabled = true;
  try {
    await api.revokeContributorLink(S.creds);
    S.book.has_contributor_link = false;
    renderLinkState();
    toast(t('contrib.off'));
  } catch (e) {
    await handleActionError(e);
  } finally {
    btn.disabled = false;
  }
}

/* "Ask friends for photos" (CR-003-6).
 *
 * Copies the link, like the share button, and for the same reason: it is
 * going into a chat. Minting REPLACES any previous link — the server keeps
 * only the hash and cannot hand the old one back — so the toast says what
 * the link lets somebody do, since that is the thing the owner is about to
 * hand to a group chat.
 */
async function contributorLink() {
  const btn = $('btn-contrib');
  btn.disabled = true;
  try {
    const r = await api.createContributorLink(S.creds);
    let copied = false;
    try {
      await navigator.clipboard.writeText(r.url);
      copied = true;
    } catch (e) { /* no clipboard permission: show the link instead */ }
    toast(copied ? t('contrib.copied') : r.url);
    S.book.has_contributor_link = true;
    renderLinkState();
  } catch (e) {
    await handleActionError(e);
  } finally {
    btn.disabled = false;
  }
}

async function autoFill() {
  if (!(await flushSave())) return;
  try {
    const r = await api.autoPlace(S.creds, S.book.layout_version);
    S.book.layout = r.layout;
    S.book.layout_version = r.layout_version;
    S.sel = null;
    toast(autoFillMessage(r));
    renderAll();
  } catch (e) {
    await handleActionError(e);
  }
}

async function handleActionError(e) {
  if (e.code === 'VERSION_CONFLICT') { await refetchBook(); toast(t('err.synced')); }
  else if (e.code === 'BOOK_LOCKED') { await refetchBook(); toast(t('err.locked'), 'warn'); }
  else if (e.code === 'BOOK_EXPIRED' || e.status === 404) handleGone();
  else if (e.code === 'NETWORK') toast(t('err.network'), 'warn');
  else toast(e.message || t('err.generic'), 'warn');
}

/* ---------- preview ---------- */

/* The preview is the contract, so it has to name the one defect a screen
   cannot show: a photo that looks fine at phone size and prints soft. The
   pages are listed so the customer can go straight to them (A68). */
function renderSoftWarning() {
  const el = $('pv-soft');
  const soft = softPlacements();
  el.innerHTML = '';
  el.classList.toggle('hidden', soft.length === 0);
  if (!soft.length) return;
  // Led by the page list, not a count: five languages and no plural engine
  // between them, and the page numbers are the actionable half anyway.
  const pages = [...new Set(soft.map(
    (s) => (s.page === -1 ? t('page.cover') : s.page + 1)))];
  el.append(h('span', {}, t(soft.some((s) => s.status === 'block')
    ? 'preview.softBlock' : 'preview.softWarn', { pages: pages.join(', ') })));
}

async function openPreview() {
  showScreen('preview');
  $('pv-grid').innerHTML = '';
  $('pv-stale').classList.add('hidden');
  $('pv-confirm').checked = false;
  $('pv-checkout').disabled = true;
  refreshPreviewTelegramOffer();
  renderSoftWarning();
  if (!S.prices) await loadPrices(); else renderPrices();
  $('pv-status').textContent = t('preview.rendering');
  $('pv-status').classList.add('busy');
  await flushSave();
  try {
    if (!S.locked) await api.requestPreview(S.creds);
    pollPreview();
  } catch (e) {
    $('pv-status').classList.remove('busy');
    if (e.code === 'BOOK_LOCKED') pollPreview();
    else { $('pv-status').textContent = t('preview.failed'); await handleActionError(e); }
  }
}

async function pollPreview() {
  let r;
  try {
    r = await api.getPreview(S.creds);
  } catch (e) {
    $('pv-status').classList.remove('busy');
    $('pv-status').textContent = t('preview.failed');
    return;
  }
  // "The layout changed" is only ever true of a preview that is READY and
  // out of date. It used to be toggled inside the ready branch alone, so a
  // re-render that FAILED left the previous poll's banner on screen and the
  // customer was told their layout had changed when the truth was that the
  // preview could not be built at all — sending them to fix the wrong thing
  // (A94). Cleared here, before any branch decides what to say.
  $('pv-stale').classList.toggle('hidden',
    !(r.status === 'ready' && r.stale));

  if (r.status === 'ready') {
    $('pv-status').textContent = '';
    $('pv-status').classList.remove('busy');
    const grid = $('pv-grid');
    grid.innerHTML = '';
    if (r.cover_url) {
      grid.append(h('figure', { class: 'pv-page pv-cover' },
        h('img', { src: r.cover_url, alt: t('page.cover') }),
        h('figcaption', {}, t('page.cover'))));
    }
    // Bound, pages face each other: 1 stands alone on the right, then
    // (2,3), (4,5)... and the last page alone on the left. Showing the
    // preview in those pairs is how the book will actually open (A64).
    const figure = (url, i) => h('figure', { class: 'pv-page' },
      h('img', { src: url, alt: `Page ${i + 1}`, loading: 'lazy' }),
      h('figcaption', {}, String(i + 1)));
    const spread = (...kids) => h('div', { class: 'pv-spread' }, ...kids);
    const blank = () => h('div', { class: 'pv-blank' });
    const urls = r.page_urls;
    if (urls.length) grid.append(spread(blank(), figure(urls[0], 0)));
    for (let i = 1; i < urls.length; i += 2) {
      grid.append(i + 1 < urls.length
        ? spread(figure(urls[i], i), figure(urls[i + 1], i + 1))
        : spread(figure(urls[i], i), blank()));
    }
    // The back cover, last, and only when there is something on it — the
    // preview is the contract, so anything a customer can put on the book
    // has to be here to be confirmed (A91).
    if (r.back_url) {
      grid.append(h('figure', { class: 'pv-page pv-cover' },
        h('img', { src: r.back_url, alt: t('page.back'), loading: 'lazy' }),
        h('figcaption', {}, t('page.back'))));
    }
  } else if (r.status === 'failed') {
    $('pv-status').classList.remove('busy');
    $('pv-status').textContent = t('preview.failed');
  } else {
    S.previewTimer = setTimeout(pollPreview, 1500);
  }
}

/* ---------- checkout & order ---------- */

/* What the customer is about to buy, beside the form (A84). Everything here
   is already known — no request, nothing that can fail — so a checkout page
   never has to show a blank where the price should be. */
function renderCheckoutSummary() {
  if (!S.book) return;
  const type = S.book.book_type;
  const pages = S.book.page_count;
  const minor = priceForPages(pages);
  $('co-sum-ico').textContent = (BOOK_TYPES[type] || {}).emoji || '\uD83D\uDCD6';
  $('co-sum-type').textContent = type ? t(`type.${type}`) : t('start.title');
  $('co-sum-size').textContent =
    `${t('start.sheetsShort', { n: pagesToSheets(pages) })} · `
    + `${t('start.pagesEq', { n: pages })}`;
  $('co-sum-price').textContent = minor ? fmtAmount(minor) : '';
}

async function submitCheckout(e) {
  e.preventDefault();
  const form = $('co-form');
  const btn = form.querySelector('button[type=submit]');
  btn.disabled = true;
  const data = Object.fromEntries(new FormData(form).entries());
  const body = {
    name: data.name.trim(), phone: data.phone.trim(), address: data.address.trim(),
    confirmed_preview: true,
  };
  if (data.email && data.email.trim()) body.email = data.email.trim();
  /* Gift mode (CR-003-3). Only sent when the toggle is on, so an ordinary
     order carries no empty recipient block for the server to puzzle over. */
  if ($('co-gift').checked) {
    body.gift = {
      recipient_name: (data.recipient_name || '').trim(),
      recipient_phone: (data.recipient_phone || '').trim(),
      recipient_address: (data.recipient_address || '').trim(),
      hide_price: !!data.hide_price,
    };
    const msg = (data.gift_message || '').trim();
    if (msg) body.gift.gift_message = msg;
    const after = (data.deliver_after || '').trim();
    if (after) body.gift.deliver_after = after;
  }
  try {
    const r = await api.checkout(S.creds, body);
    S.order = {
      ref: r.human_ref, phone: body.phone, amount_minor: r.amount_minor,
      currency: r.currency, status: r.order_status, payment: r.payment,
    };
    store('mb-order', S.order);
    S.locked = true;
    showOrder();
  } catch (err) {
    if (err.code === 'PREVIEW_STALE' || err.code === 'PREVIEW_NOT_CONFIRMED') {
      toast(t('preview.stale'), 'warn');
      openPreview();
    } else if (err.code === 'PHOTOS_INSUFFICIENT' || err.code === 'PAGES_INCOMPLETE') {
      toast(err.message || t('err.generic'), 'warn');
      S.page = firstEmptyPage();   // show exactly what is blocking the order
      S.sel = null;
      enterEditor();
    } else if (err.code === 'PRICES_NOT_CONFIRMED') {
      // The banner on the start screen should have said this already; if the
      // flag flipped mid-session, say it here rather than showing a generic
      // failure. The book is saved either way.
      S.pricesConfirmed = false;
      toast(err.message || t('start.pricesDraftHint'), 'warn');
    } else if (err.code === 'CAMPAIGN_FULL') {
      // The month's real capacity is gone (CR-003-8). The server's message
      // says so in the customer's terms and is shown as written; the
      // banner is refreshed so the screen stops contradicting the refusal.
      toast(err.message || t('err.generic'), 'warn');
      loadCampaign();
    } else if (err.code === 'BOOK_LOCKED') {
      const saved = load('mb-order');
      if (saved) { S.order = saved; showOrder(); } else toast(t('err.locked'), 'warn');
    } else {
      await handleActionError(err);
    }
  } finally {
    btn.disabled = false;
  }
}

/* The simulate button exists only where the dev-config endpoint answers
   (local/dev environments). In production it 404s and the button never
   shows — customers pay by card transfer instead. */
async function ensureDevMode() {
  if (S.devAvailable !== null) return;
  if (window.MEMOBOOK && window.MEMOBOOK.devPaymentSecret) {
    S.devAvailable = true;
    return;
  }
  try {
    const cfg = await api.devConfig();
    S.devAvailable = !!(cfg && cfg.dev_payment_secret);
  } catch (e) {
    S.devAvailable = false;
  }
}

function updateDevButton() {
  if (!S.order) return;
  $('or-dev').classList.toggle('hidden',
    !(S.devAvailable === true && S.order.status === 'pending_payment'));
}

function showOrder() {
  showScreen('order');
  $('or-lookup').classList.add('hidden');
  $('or-details').classList.remove('hidden');
  $('or-ref').textContent = S.order.ref;
  $('or-amount').textContent = fmtAmount(S.order.amount_minor);
  const pending = S.order.status === 'pending_payment';
  $('or-dev').classList.add('hidden');
  ensureDevMode().then(updateDevButton);
  $('or-pay-note').classList.toggle('hidden', !pending);
  renderTimeline(S.order.status);
  updateArtifacts(null);   // until the next poll confirms
  updatePayCard(null);
  resetPay();
  $('or-receipt').classList.add('hidden');
  $('receipt-error').classList.add('hidden');
  refreshOrderTelegramOffer();
  refreshReviewOffer();
  pollOrder();
}

/* Card-transfer pilot: while the order is pending, the status payload
   carries the card to transfer to; it replaces the generic pay note. */
function updatePayCard(r) {
  const card = r && r.pay_card;
  $('or-paycard').classList.toggle('hidden', !card);
  if (card) {
    $('or-pay-note').classList.add('hidden');
    const digits = String(card.number).replace(/[^0-9*]/g, '');
    $('pay-number').textContent =
      (digits.match(/.{1,4}/g) || [String(card.number)]).join(' ');
    $('pay-holder').textContent = card.holder || '';
  }
}

/* ---------- Riki Pay (A114) ----------
 *
 * The same card transfer, confirmed by itself. Riki Pay recognises a
 * transfer by its EXACT amount inside a time limit, so for the orders it is
 * offered to, the page shows Riki Pay's card, that amount and a clock
 * instead of the plain card above.
 *
 * The server decides everything: whether this order is offered it at all
 * (`pay_auto` in the status), and how far it has got (`state`). The page
 * does two things of its own. It ASKS for the details once — asking starts
 * the clock, so it happens when the customer is looking, not at checkout —
 * and it counts the clock down between polls.
 *
 * Whenever Riki Pay has nothing to show — it is down, it refused, it was
 * never offered — the customer sees the plain card and the operator
 * confirms by hand, exactly as before. The two never show together: two
 * cards, or one card with two amounts, is how somebody pays the wrong one.
 */
const PAY = {
  gen: 0,         // which opening of the order screen this belongs to
  asked: false,   // this opening has asked for the details, or has settled
                  // on the plain card: either way it does not ask by itself
  busy: false,    // …and that request is still in flight
  answeredAt: 0,  // when OUR asking was last answered (performance.now)
  deadline: 0,    // when the clock on screen reaches zero (performance.now)
  ticker: null,
  last: null,     // the last status payload, for falling back to its card
};

function stopPayClock() {
  clearInterval(PAY.ticker);
  PAY.ticker = null;
  PAY.deadline = 0;
}

function hidePayAuto() {
  stopPayClock();
  $('or-payauto').classList.add('hidden');
}

function resetPay() {
  PAY.gen += 1;
  PAY.asked = false;
  PAY.busy = false;
  PAY.answeredAt = 0;
  PAY.last = null;
  hidePayAuto();
  $('or-confirmed').classList.add('hidden');
}

/* part: 'preparing' | 'open' | 'expired' */
function showPayAuto(part) {
  $('or-payauto').classList.remove('hidden');
  $('pa-preparing').classList.toggle('hidden', part !== 'preparing');
  $('pa-open').classList.toggle('hidden', part !== 'open');
  $('pa-expired').classList.toggle('hidden', part !== 'expired');
  if (part !== 'open') stopPayClock();
  $('or-paycard').classList.add('hidden');
  $('or-pay-note').classList.add('hidden');
}

/* The plain card, as it was before Riki Pay — or the plain note, when no
   card is configured either. */
function showManualPayment(r) {
  hidePayAuto();
  updatePayCard(r);
  if (!(r && r.pay_card)) {
    $('or-pay-note').classList.toggle('hidden',
      !S.order || S.order.status !== 'pending_payment');
  }
}

function fmtClock(seconds) {
  const total = Math.max(0, Math.ceil(seconds));
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = String(total % 60).padStart(2, '0');
  return hours
    ? `${hours}:${String(mins).padStart(2, '0')}:${secs}`
    : `${mins}:${secs}`;
}

function tickPayClock() {
  if (!S.order || !$('screen-order').classList.contains('active')) {
    stopPayClock();
    return;
  }
  const left = (PAY.deadline - performance.now()) / 1000;
  if (left <= 0) {
    // The server will say the same on the next poll. Said now, so nobody is
    // left looking at an amount whose time is already up.
    showPayAuto('expired');
    return;
  }
  const el = $('pa-timer');
  el.textContent = t('pay.timeLeft', { time: fmtClock(left) });
  el.classList.toggle('low', left < 120);
}

/* The link to Riki Pay's own page, or '' for anything that is not one.
   The server only passes on a link it has held to Riki Pay's own address.
   Checked again here for the one thing a link on this page must never be:
   something that runs instead of opening. */
function payPageHref(value) {
  if (typeof value !== 'string' || !value) return '';
  let url;
  try {
    url = new URL(value);
  } catch (e) {
    return '';
  }
  if (url.protocol === 'https:') return url.href;
  // Plain http only where this page is on plain http itself: a developer's
  // machine, with a stand-in for Riki Pay beside it.
  if (url.protocol === 'http:' && location.protocol === 'http:') return url.href;
  return '';
}

function renderPayOpen(a) {
  const amount = $('pa-amount');
  amount.textContent = fmtAmount(a.amount_minor);
  // What "copy" copies: the bare number, which is what a banking app's
  // amount field takes.
  amount.dataset.sum = String(Math.round(a.amount_minor / 100));
  // A customer asked for a soʼm or two more than they were quoted is owed
  // the reason, on the same screen.
  const extra = $('pa-extra');
  extra.classList.toggle('hidden', !(a.extra_minor > 0));
  if (a.extra_minor > 0) {
    extra.textContent = t('pay.extra', { n: fmtAmount(a.extra_minor) });
  }
  const digits = String((a.card && a.card.number) || '').replace(/[^0-9]/g, '');
  $('pa-number').textContent = (digits.match(/.{1,4}/g) || []).join(' ');
  $('pa-holder').textContent = (a.card && a.card.holder) || '';
  // Riki Pay's own page for the same payment: there when the server sent a
  // link, gone when it did not — never a button that leads nowhere.
  const link = $('pa-link');
  const href = payPageHref(a.pay_url);
  link.classList.toggle('hidden', !href);
  $('pa-link-note').classList.toggle('hidden', !href);
  if (href) link.href = href;
  else link.removeAttribute('href');
  showPayAuto('open');

  const timer = $('pa-timer');
  if (typeof a.seconds_left === 'number') {
    // The server counted what is left; the page only counts down from it.
    // Subtracting from a time the SERVER named would show a phone with a
    // wrong clock minutes that do not exist.
    PAY.deadline = performance.now() + a.seconds_left * 1000;
    timer.classList.remove('hidden');
    if (!PAY.ticker) PAY.ticker = setInterval(tickPayClock, 1000);
    tickPayClock();
  } else {
    stopPayClock();
    timer.classList.add('hidden');
  }
}

function renderPayAnswer(auto, r) {
  if (auto && auto.state === 'open') renderPayOpen(auto);
  else if (auto && auto.state === 'expired') showPayAuto('expired');
  else showManualPayment(r);     // unavailable, or nothing more to try
}

/* Ask Riki Pay for the details. Once per opening of the screen by itself;
   after that only when the customer presses "show again". */
async function askForPayment() {
  if (PAY.busy || !S.order) return;
  const gen = PAY.gen;
  PAY.asked = true;
  PAY.busy = true;
  showPayAuto('preparing');
  let auto;
  try {
    const res = await api.startPay(S.order.ref, S.order.phone);
    auto = res ? res.pay_auto : null;
  } catch (e) {
    // Refused, throttled, offline: all of them mean the plain card.
    auto = { state: 'unavailable' };
  }
  if (gen !== PAY.gen) return;   // a different order is on screen by now
  PAY.busy = false;
  PAY.answeredAt = performance.now();
  if (auto === null) {
    // Nothing is owed any more — most likely the transfer has just been
    // confirmed. The next status says what is true; show no card meanwhile.
    hidePayAuto();
    return;
  }
  renderPayAnswer(auto, PAY.last);
}

/* One status payload → what the payment part of the screen shows.
   `sentAt` is when that status was ASKED for: an answer to our own asking
   that arrived since is newer than it, and must not be painted over. */
async function syncPayment(r, sentAt) {
  PAY.last = r;
  $('or-confirmed').classList.toggle('hidden', !r.transfer_confirmed_at);
  const auto = r.pay_auto;
  if (!auto) {
    showManualPayment(r);
    return;
  }
  if (PAY.busy || sentAt < PAY.answeredAt) return;
  if (auto.state === 'unavailable') {
    // The customer is now looking at the plain card, and it stays for as
    // long as this screen does. Riki Pay coming back a minute later must not
    // swap one card for another under somebody copying its digits — the
    // plain card still works, and the next opening of the screen asks again.
    PAY.asked = true;
  }
  if (auto.state === 'none' && !PAY.asked) {
    await askForPayment();
    return;
  }
  renderPayAnswer(auto, r);
}

async function copyText(text, doneKey) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {
    // Plain-HTTP contexts have no clipboard API.
    const ta = h('textarea', { style: 'position:fixed;opacity:0' }, text);
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast(t(doneKey));
}

/* ---------- proof of transfer (A100) ---------- */

const RECEIPT_MAX_BYTES = 2 * 1024 * 1024;
const RECEIPT_TYPES = ['image/png', 'image/jpeg', 'application/pdf'];

/* The box lives and dies with the bank card: an order still asking for money
   still accepts the proof of it, and one the operator has already matched
   does not. The server decides that (`receipt_accepted`) rather than the
   page working it out from a status it would have to keep in step. */
function updateReceipt(r) {
  const box = $('or-receipt');
  if (!r) return;
  box.classList.toggle('hidden', !r.receipt_accepted);
  const done = $('receipt-done');
  if (r.receipt_uploaded_at) {
    done.textContent = `✓ ${t('receipt.done')} — `
      + new Date(r.receipt_uploaded_at).toLocaleString();
    done.classList.remove('hidden');
    $('receipt-pick-label').textContent = t('receipt.replace');
  } else {
    done.classList.add('hidden');
    $('receipt-pick-label').textContent = t('receipt.choose');
  }
}

async function sendReceipt(file) {
  const err = $('receipt-error');
  const show = (key) => {
    err.textContent = t(key);
    err.classList.remove('hidden');
  };
  err.classList.add('hidden');
  if (!file || !S.order) return;
  // Checked here so the customer hears about a 3 MB screenshot before
  // spending their data on it. The server checks again and is the authority
  // — this is courtesy, not a gate.
  if (file.size > RECEIPT_MAX_BYTES) return show('receipt.tooBig');
  if (file.type && !RECEIPT_TYPES.includes(file.type)) return show('receipt.badType');

  const label = $('receipt-pick-label');
  const was = label.textContent;
  label.textContent = t('receipt.uploading');
  try {
    const r = await api.uploadReceipt(S.order.ref, S.order.phone, file);
    updateReceipt({ receipt_accepted: true, ...r });
    toast(t('receipt.done'));
  } catch (e) {
    label.textContent = was;
    // The server's own words when it has some — it knows whether the file
    // was too big or the wrong kind, and it looked at the bytes.
    if (e.code === 'VALIDATION_ERROR' && e.message) {
      err.textContent = e.message;
      err.classList.remove('hidden');
    } else show('receipt.failed');
  }
}

/* Dev environments include print-PDF links in the status payload. */
function updateArtifacts(r) {
  const box = $('or-files');
  const urls = r && r.artifact_urls;
  box.classList.toggle('hidden', !urls);
  if (!urls) return;
  $('or-file-interior').classList.toggle('hidden', !urls.interior);
  if (urls.interior) $('or-file-interior').href = urls.interior;
  $('or-file-cover').classList.toggle('hidden', !urls.cover);
  if (urls.cover) $('or-file-cover').href = urls.cover;
}

function renderTimeline(status) {
  const ol = $('or-timeline');
  ol.innerHTML = '';
  if (status === 'cancelled') {
    ol.append(h('li', { class: 'now warn' }, t('st.cancelled')));
    return;
  }
  const shown = status === 'render_failed' ? 'rendering' : status;
  const reached = ORDER_FLOW.indexOf(shown);
  ORDER_FLOW.forEach((st, i) => {
    const cls = i < reached ? 'done' : i === reached ? 'now' : '';
    ol.append(h('li', { class: cls }, t(`st.${st}`)));
  });
}

async function pollOrder() {
  clearTimeout(S.orderTimer);
  if (!S.order || !$('screen-order').classList.contains('active')) return;
  try {
    const sentAt = performance.now();
    const gen = PAY.gen;
    const r = await api.orderStatus(S.order.ref, S.order.phone);
    // `S.order` was checked BEFORE the request above, and that says nothing
    // about now: the customer can start a new book, or look a different
    // order up, while it is in flight. Reading it again without checking
    // threw an uncaught TypeError — which killed this loop, so the order
    // timeline silently stopped updating and only a reload brought it back.
    if (!S.order || gen !== PAY.gen) return;
    updateArtifacts(r);
    if (r.status !== S.order.status) {
      S.order.status = r.status;
      store('mb-order', S.order);
      renderTimeline(r.status);
      updateDevButton();
      $('or-pay-note').classList.toggle('hidden', r.status !== 'pending_payment');
    }
    updateReceipt(r);
    // Last, because it can wait on Riki Pay: everything else on the screen
    // is already up to date by the time it starts.
    await syncPayment(r, sentAt);
  } catch (e) { /* transient */ }
  // And again out here, because the `catch` above swallows a failed request
  // but not a cleared order — this line is outside the try, so a null here
  // escaped as an unhandled rejection rather than as the "transient" the
  // comment claims.
  if (!S.order) return;
  if (!['delivered', 'cancelled'].includes(S.order.status)) {
    S.orderTimer = setTimeout(pollOrder, 3000);
  }
}

async function devPayNow() {
  const btn = $('or-dev-pay');
  btn.disabled = true;
  let secret = (window.MEMOBOOK && window.MEMOBOOK.devPaymentSecret) || '';
  if (!secret) {
    const cfg = await api.devConfig();   // dev environments: zero typing
    secret = (cfg && cfg.dev_payment_secret) || '';
  }
  if (!secret) secret = (prompt(t('order.devHint')) || '').trim();
  if (!secret) { btn.disabled = false; return; }
  try {
    await api.devPay(S.order.ref, S.order.amount_minor, secret);
    await pollOrder();
  } catch (e) {
    toast(e.message || t('err.generic'), 'warn');
  } finally {
    btn.disabled = false;
  }
}

function showOrderLookup() {
  S.order = null;
  resetPay();
  showScreen('order');
  $('or-details').classList.add('hidden');
  $('or-lookup').classList.remove('hidden');
}

async function submitLookup(e) {
  e.preventDefault();
  const data = Object.fromEntries(new FormData($('or-lookup')).entries());
  try {
    const r = await api.orderStatus(data.ref.trim().toUpperCase(), data.phone.trim());
    S.order = {
      ref: r.human_ref, phone: data.phone.trim(), amount_minor: r.amount_minor,
      currency: r.currency, status: r.status, payment: null,
    };
    store('mb-order', S.order);
    showOrder();
  } catch (err) {
    toast(err.code === 'ORDER_NOT_FOUND' ? t('order.notFound')
      : err.code === 'NETWORK' ? t('err.network') : t('err.generic'), 'warn');
  }
}

/* ---------- wiring ---------- */

/* Every language selector on the page, kept in step.
 *
 * There used to be one, on the start screen, which meant the language was
 * a decision the customer had to get right before they had seen anything —
 * and once the editor was open the only way to change it was to abandon
 * the book. Now the editor bar carries one too, so this builds all of them
 * and mirrors the choice across them: two selects disagreeing about the
 * current language is its own small bug.
 */
function buildLangSelects() {
  const sels = [...document.querySelectorAll('.lang-select')];
  for (const sel of sels) {
    sel.innerHTML = '';
    for (const [code, name] of Object.entries(LANG_NAMES)) {
      sel.append(h('option', { value: code, selected: code === lang ? '' : null }, name));
    }
    sel.addEventListener('change', () => {
      setLang(sel.value);
      for (const other of sels) other.value = lang;
      // A settings panel built in the old language would sit there in it.
      closeSettingsPop();
      renderPrices();
      if (S.book) renderAll();
    });
  }
}

function bind() {
  $('type-grid').addEventListener('click', (e) => {
    const b = e.target.closest('.btype');
    if (b && !b.disabled) pickBookType(b.dataset.btype);
  });
  $('type-change').addEventListener('click', (e) => {
    e.preventDefault();
    showTypeStep();
  });
  $('tier-grid').addEventListener('click', (e) => {
    const b = e.target.closest('.tier');
    // data-tier is sheets of paper; the book is created in pages.
    if (b && !b.disabled) {
      pickTier(Number(b.dataset.pages || sheetsToPages(Number(b.dataset.tier))));
    }
  });
  $('design-back').addEventListener('click', (e) => {
    e.preventDefault();
    showStartStep('tier-step');
  });
  $('design-skip').addEventListener('click', () => {
    if (S.pendingPages) startNewBook(S.pendingPages, null);
  });
  $('btn-resume').addEventListener('click', resumeBook);
  $('btn-new').addEventListener('click', () => {
    if (confirm(t('confirm.newBook'))) {
      store('mb-book', null);
      $('resume-card').classList.add('hidden');
    }
  });
  $('track-link').addEventListener('click', (e) => { e.preventDefault(); showOrderLookup(); });

  $('ed-back').addEventListener('click', async () => { await flushSave(); enterStart(); });
  $('file-input').addEventListener('change', (e) => {
    startUploads(e.target.files);
    e.target.value = '';
  });
  const zone = $('upload-zone');
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('over');
    startUploads(e.dataTransfer.files);
  });
  $('btn-delete-all').addEventListener('click', deleteAllPhotos);
  $('btn-select-mode').addEventListener('click', () => {
    S.selecting = !S.selecting;
    S.selected.clear();
    renderTray();
  });
  $('btn-delete-sel').addEventListener('click', deleteSelectedPhotos);
  $('btn-add-text').addEventListener('click', addTextBox);
  bindTypeBar();
  $('btn-add-sticker').addEventListener('click', () => setTrayTab('stickers'));
  $('btn-cover-design').addEventListener('click', (e) => {
    e.stopPropagation();
    openDesignPop(e.currentTarget);
  });
  $('btn-layout').addEventListener('click', (e) => {
    e.stopPropagation();
    openLayoutPop(e.currentTarget);
  });
  $('btn-settings').addEventListener('click', (e) => {
    e.stopPropagation();
    openSettingsPop(e.currentTarget);
  });
  $('btn-add-title').addEventListener('click', addCoverTitle);
  $('tab-photos').addEventListener('click', () => setTrayTab('photos'));
  $('tab-stickers').addEventListener('click', () => setTrayTab('stickers'));
  $('tray-fold').addEventListener('click', () => setTrayOpen(!trayOpen()));
  $('btn-autofill').addEventListener('click', autoFill);
  $('btn-share').addEventListener('click', shareBook);
  $('btn-share-off').addEventListener('click', revokeShare);
  $('btn-contrib').addEventListener('click', contributorLink);
  $('btn-contrib-off').addEventListener('click', revokeContributorLink);
  $('btn-preview').addEventListener('click', openPreview);
  $('tier-select').addEventListener('change', (e) => changeTier(Number(e.target.value)));
  $('btn-view-order').addEventListener('click', () => {
    const saved = load('mb-order');
    if (saved) { S.order = saved; showOrder(); }
  });
  const canvasWrap = $('canvas-wrap');
  // Things on the page that look after selection themselves.
  const OWN = '.placement, .textbox, .cover-frame, .cover-titles, .sticker, .rs, .tb-handle, .tb-resize, .tb-rotate, .tb-scale';
  canvasWrap.addEventListener('click', (e) => {
    if (e.target.closest(OWN)) return;
    // The canvas re-rendered during this gesture (e.g. type-anywhere just
    // created a box) — this click's target is gone; don't undo the selection.
    if (!e.target.isConnected) return;
    if (canvasEditingFocus()) {
      // The caret has just landed in a text box, or in the type bar that
      // this same tap opened: leave it there. A LATER tap on the bare page
      // that still finds the caret in the type bar is a phone that does not
      // take the caret out of a field for such a tap (an iPhone). It means
      // what it means everywhere else — let go — and letting go is also what
      // puts that phone's keyboard away.
      //
      // A tap ON the bare page, which is not every click that arrives here:
      // a mouse that drags a handle and lets go over the page sends its click
      // to the page as well, and that is the end of a drag, not a tap.
      if (typing && !typingJustOpened && pressedOn && !pressedOn.closest(OWN)) deselect();
      return;
    }
    if (S.sel) { S.sel = null; renderCanvas(true); }
  });
  // "Type anywhere": double-click / double-tap adds a text box at that point.
  // Hand-rolled detection — selection re-renders the canvas DOM between the
  // two clicks, which breaks native dblclick, and mobile double-tap needs it.
  const lastTap = { t: 0, x: 0, y: 0 };
  $('page-canvas').addEventListener('pointerup', (e) => {
    if (S.locked || S.page < 0) return;
    if (e.target.closest('.textbox, .rs, .tb-handle, .tb-resize')) { lastTap.t = 0; return; }
    const now = performance.now();
    const isDouble = now - lastTap.t < 400
      && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 8;
    lastTap.t = now;
    lastTap.x = e.clientX;
    lastTap.y = e.clientY;
    if (isDouble) {
      lastTap.t = 0;
      const p = evToMM(e);
      addTextBoxAt(p.x, p.y);
    }
  });
  canvasWrap.addEventListener('dragover', (e) => e.preventDefault());
  canvasWrap.addEventListener('drop', (e) => {
    e.preventDefault();
    const id = e.dataTransfer.getData('text/mb-photo');
    if (id && !S.locked) {
      if (S.page === -1) {
        S.book.layout.cover.photo_id = id;
        markDirty();
        renderCanvas(true);
      } else {
        placeOnPage(id, S.page, false);   // the back cover too
      }
    }
  });

  $('pv-back').addEventListener('click', () => enterEditor());
  $('pv-rerender').addEventListener('click', openPreview);
  $('pv-confirm').addEventListener('change', (e) => {
    $('pv-checkout').disabled = !e.target.checked;
  });
  $('pv-checkout').addEventListener('click', () => {
    renderCheckoutSummary();
    // Sets an expectation rather than competing with paying: a button here
    // would pull attention off the one thing this screen is for.
    $('co-tg-hint').hidden = !S.tgAvailable;
    showScreen('checkout');
    // No server call happens here otherwise — moving to checkout is a
    // screen swap — so this step would be invisible in the funnel, and it
    // is the one where the drop-off is most worth knowing about.
    if (S.creds) {
      api.recordEvent('checkout_opened', {
        book_id: S.creds.book_id, edit_token: S.creds.edit_token,
      });
    }
  });

  $('co-gift').addEventListener('change', (e) => {
    $('co-gift-fields').classList.toggle('hidden', !e.target.checked);
  });
  $('co-back').addEventListener('click', () => openPreview());
  $('co-form').addEventListener('submit', submitCheckout);

  $('or-lookup').addEventListener('submit', submitLookup);
  $('or-dev-pay').addEventListener('click', devPayNow);
  $('pay-copy').addEventListener('click', () => copyText(
    $('pay-number').textContent.replace(/\s/g, ''), 'order.copied'));
  $('pa-copy-card').addEventListener('click', () => copyText(
    $('pa-number').textContent.replace(/\s/g, ''), 'order.copied'));
  $('pa-copy-amount').addEventListener('click', () => copyText(
    $('pa-amount').dataset.sum || '', 'pay.amountCopied'));
  $('pa-again').addEventListener('click', () => askForPayment());
  $('or-new-book').addEventListener('click', () => {
    if (confirm(t('confirm.newBook'))) {
      store('mb-book', null);
      S.creds = null;
      S.book = null;
      enterStart();
    }
  });

  // Capture, because `error` on an <img> does not bubble. One listener then
  // covers every image on every screen, including ones drawn later (A99).
  document.addEventListener('error', onAssetError, true);

  $('receipt-input').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';   // so picking the same file twice retries
    sendReceipt(file);
  });

  // The page is fitted to its room and everything on it is placed in the
  // page's own units, so a new window size needs measuring, not redrawing.
  watchLayout();
  window.addEventListener('beforeunload', (e) => {
    if (S.dirty || S.saving) { e.preventDefault(); e.returnValue = ''; }
  });
}

async function init() {
  initLang();
  /* The editor is open (Change 3). `?r=3` marks a link that came out of a
     day-3 reminder, so a reminder that gets clicked can be told from one
     that merely got sent — the whole reason both events exist. */
  api.recordEvent('editor_opened');
  const fromReminder = Number(new URLSearchParams(location.search).get('r'));
  if (fromReminder > 0) api.recordEvent('reminder_clicked', { day: fromReminder });
  buildLangSelects();
  applyStatic();
  bind();
  const order = load('mb-order');
  if (order) S.order = order;
  enterStart();
  applyHashRoute();
  // Back and forward through these, and a hash typed into a loaded page.
  window.addEventListener('hashchange', applyHashRoute);
}

/* Deep links into the order side of the editor.
 *
 * `#track` is the one the site's Support column points at. It used to point
 * at the editor itself, which meant somebody chasing a paid order landed on
 * "What kind of book are you making?" with the way to their order a scroll
 * below the fold. The lookup existed and worked the whole time; nothing
 * linked to it (P0-2).
 *
 * `#order` opens the stored order, and falls back to the SAME LOOKUP when
 * there is nothing stored — which is not an edge case but the ordinary one:
 * the customer who ordered on their phone and is now looking on a laptop
 * has no `mb-order` here, and the lookup is exactly what they need.
 *
 * `#order` is also where Riki Pay is asked to send a customer back to after
 * its own page (`return_url`, A114 continued).
 */
function applyHashRoute() {
  // Only the name counts. A payment page that sends the customer back here
  // may hang its own details on the end of the address it was given
  // (`#order?payment_id=…`), and somebody who has just paid must still land
  // on their order, not on "What kind of book are you making?".
  const hash = location.hash.split(/[?&]/)[0];
  if (hash !== '#order' && hash !== '#track') return;
  const saved = load('mb-order');
  if (hash === '#order' && saved) {
    S.order = saved;
    showOrder();
    return;
  }
  showOrderLookup();
}

init();
