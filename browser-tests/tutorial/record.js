#!/usr/bin/env node
/* Record the "how to start your photo book" tutorial — the picture half.
 *
 * Drives the real site and the real editor on a phone-sized screen, in Uzbek,
 * and writes every frame the browser painted, with the moment it was painted,
 * plus the moment each line of narration should begin. assemble.py turns that
 * into a film; this file only watches and takes notes.
 *
 *   node record.js            # against http://127.0.0.1:8000 (see serve.sh)
 *
 * THE PICTURE IS PACED BY THE VOICE, NOT THE OTHER WAY ROUND. Each scene knows
 * how long its line is and when its key words fall (narration.json, from the
 * transcription of the actual audio), so a tap lands on the word that names
 * the button rather than roughly near it.
 *
 * WHAT IS REAL AND WHAT IS NOT. The site and the editor are the product,
 * untouched: nothing is injected into them but a touch indicator, which draws
 * where a finger would be and changes no behaviour. The two cards at the start
 * and end are ours and say so by looking like cards. The photos are CC0
 * pictures of Uzbekistan (photos.json); the cover gallery and the prices are
 * production's own, mirrored by seed_covers.py and serve.sh, because a
 * tutorial that shows a price the shop does not charge is a small lie told to
 * every customer who watches it.
 *
 * README.md has the whole procedure.
 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');

const ROOT = __dirname;
const OUT = process.env.TUT_OUT || path.join(ROOT, 'out');
const BASE = (process.env.TUT_BASE || 'http://127.0.0.1:8000').replace(/\/+$/, '');
const PHOTO_DIR = process.env.TUT_PHOTOS || path.join(ROOT, 'photos');
const COVER = process.env.TUT_COVER || 'uzbekistanregistan';
/* How much slower than life the start screens are recorded — see Tape.slowly. */
const SLOW = Number(process.env.TUT_SLOW || 3.5);

/* A large modern phone. Frames come out at twice this — see `launch`. */
const VIEW = { width: 430, height: 932 };
const SCALE = 2;

const LINES = Object.fromEntries(
  JSON.parse(fs.readFileSync(path.join(ROOT, 'narration.json'), 'utf8')).lines.map((l) => [l.id, l]));
const PHOTOS = fs.readdirSync(PHOTO_DIR).filter((f) => /\.jpe?g$/i.test(f)).sort()
  .map((f) => path.join(PHOTO_DIR, f));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- the tape ---------- */

/* Frames arrive only when the screen changes, each stamped with when it
   arrived; assemble.py holds each one until the next. So a still screen costs
   nothing and motion is as smooth as the browser painted it. */
class Tape {
  constructor(cdp, dir) {
    this.cdp = cdp; this.dir = dir; this.frames = []; this.audio = []; this.fast = [];
    this.marks = []; this.t0 = null; this.n = 0; this.pending = [];
    fs.mkdirSync(path.join(dir, 'frames'), { recursive: true });
  }
  now() { return performance.now(); }
  /* Milliseconds on the FINISHED film: real time since the clapperboard,
     less whatever the hurried stretches so far have squeezed out — including
     the one in progress. Scenes keep time by this clock, so a wait that is
     played back fast underneath a line of speech does not push the cues that
     follow it late. assemble.py does the same arithmetic over the same
     intervals; the two have to agree or the taps drift off the words. */
  film(t = this.now()) {
    let saved = 0;
    const spans = this.hurrying ? [...this.fast, { a: this.hurrying.a, b: Infinity, factor: this.hurrying.factor }] : this.fast;
    for (const f of spans) {
      if (t <= f.a) continue;
      const span = Math.min(t, f.b) - f.a;
      saved += span - span / f.factor;
    }
    return t - (this.t0 ?? t) - saved;
  }
  async start() {
    this.cdp.on('Page.screencastFrame', (f) => {
      const t = this.now();
      const name = `frames/${String(++this.n).padStart(6, '0')}.jpg`;
      this.frames.push({ file: name, t });
      this.pending.push(fs.promises.writeFile(path.join(this.dir, name), Buffer.from(f.data, 'base64')));
      this.cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    });
    await this.cdp.send('Page.startScreencast', { format: 'jpeg', quality: 93, everyNthFrame: 1 });
  }
  clap() { this.t0 = this.now(); }
  say(id, at = this.now()) { this.audio.push({ id, t: at }); this.mark(`say ${id}`); }
  mark(label) { this.marks.push({ label, t: this.now() }); }
  /* Wait `ms` of FILM time, which is the only kind of waiting a scene should
     do once the clapperboard has gone: inside a hurried or a slowed stretch
     the film's clock runs slower than the wall's, and a pause written as "a
     quarter of a second" has to be a quarter of a second when it is watched. */
  async rest(ms) {
    if (this.t0 === null) return sleep(ms);
    const until = this.film() + ms;
    for (;;) {
      const d = until - this.film();
      if (d <= 0) return;
      await sleep(Math.min(d * (this.hurrying ? this.hurrying.factor : 1), 40));
    }
  }
  /* Real waiting nobody wants to watch — an upload, a render — played back
     faster. Recorded as an interval; assemble.py squeezes the frames inside
     it and shifts everything after. A line of narration that begins inside
     one is placed by the film's clock and plays at its own pace: the voice is
     never squeezed, only the picture under it. */
  async hurry(factor, fn, kind = 'hurry') {
    const a = this.now();
    this.hurrying = { a, factor };
    try { return await fn(); } finally {
      this.hurrying = null;
      this.fast.push({ a, b: this.now(), factor, kind });
    }
  }
  /* The same arithmetic for the opposite reason: a stretch RECORDED slowly and
     played back at speed, so that it has `k` times the frames.

     The start screens sit on a sheet of frosted glass (`backdrop-filter`),
     and a browser with no graphics card paints that at about 13 frames a
     second — measured: 42 without the blur, and no flag helps. On the phone
     the film is about, it is perfectly smooth. Turning the blur off would fix
     the frame rate by changing what the product looks like, which is the one
     thing this film may not do. So the scene is slowed instead, and it is
     slowed whole:

       - the page's own animations and transitions, by the browser's
         animation clock (Animation.setPlaybackRate — the control behind the
         DevTools "slow animations" button);
       - the finger, the gold outline and our scrolls, which keep time by
         that same clock and by nothing else;
       - our pauses, by `rest` above.

     Played back `k` times faster, each of those takes exactly as long as it
     does in life. What does NOT slow down is the app's own timers and the
     network, so inside one of these a response from the server looks `k`
     times quicker than it was. That is why this is used only where the app
     has nothing to wait for — three screens of tapping a card — and never
     around an upload or a render, which are hurried openly instead.

     One thing it leaves behind. The animation clock is also what stamps
     animation frames (measured: at 1/2.6, 2606 ms on the wall moved
     requestAnimationFrame's timestamp 1000 ms), and when the rate is put back
     the clock stays behind the wall by everything it was held back. The
     editor cannot tell — it has no requestAnimationFrame in it to read a
     stamp with — but anything of OURS that timed itself by both clocks at
     once would wait for one to catch the other. The first version of
     `scroll` did, and a scroll at the end of the film took 174 seconds to
     start. */
  async slowly(k, fn) {
    if (!(k > 1)) return fn();
    await this.cdp.send('Animation.enable');
    await this.cdp.send('Animation.setPlaybackRate', { playbackRate: 1 / k });
    try { return await this.hurry(k, fn, 'slow'); } finally {
      await this.cdp.send('Animation.setPlaybackRate', { playbackRate: 1 }).catch(() => {});
      await this.cdp.send('Animation.disable').catch(() => {});
    }
  }
  async stop(tail = 600) {
    await sleep(tail);
    const end = this.now();
    await this.cdp.send('Page.stopScreencast').catch(() => {});
    await Promise.all(this.pending);
    fs.writeFileSync(path.join(this.dir, 'tape.json'), JSON.stringify({
      view: VIEW, scale: SCALE, t0: this.t0, end,
      frames: this.frames, audio: this.audio, fast: this.fast, marks: this.marks,
    }));
  }
}

/* ---------- the finger ----------
   Injected into every document. It draws; it never clicks. The real tap is
   Playwright's, issued a beat after the dot lands, the way a finger arrives
   and then presses. */
const FINGER = () => {
  if (window.__tut) return;
  const css = `
#tut-layer{position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden}
.tut-dot{position:absolute;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;
  background:rgba(22,24,29,.30);border:2.5px solid rgba(255,255,255,.95);
  box-shadow:0 3px 12px rgba(0,0,0,.28);opacity:0;transform:scale(1.55);
  transition:opacity .15s ease,transform .2s cubic-bezier(.2,.7,.3,1),background .12s ease}
.tut-dot.on{opacity:1;transform:scale(1)}
.tut-dot.press{transform:scale(.74);background:rgba(36,86,214,.46)}
.tut-ring{position:absolute;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;
  border:3px solid rgba(36,86,214,.8);animation:tut-ring .6s ease-out forwards}
@keyframes tut-ring{from{transform:scale(.75);opacity:.95}to{transform:scale(2.5);opacity:0}}
.tut-pulse{position:absolute;border-radius:16px;border:3px solid #b8862b;
  box-shadow:0 0 0 5px rgba(184,134,43,.20),0 6px 18px rgba(184,134,43,.25);opacity:0;
  animation:tut-pulse var(--ms,1200ms) ease-in-out forwards}
@keyframes tut-pulse{0%{opacity:0;transform:scale(1.07)}16%{opacity:1;transform:scale(1)}
  78%{opacity:1;transform:scale(1)}100%{opacity:0;transform:scale(1.02)}}`;
  const layer = document.createElement('div'); layer.id = 'tut-layer';
  const style = document.createElement('style'); style.textContent = css;
  const dot = document.createElement('div'); dot.className = 'tut-dot';
  const mount = () => {
    if (!document.documentElement) return setTimeout(mount, 5);
    document.documentElement.append(style, layer); layer.append(dot);
  };
  mount();
  const ease = (t) => (t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  window.__tut = {
    down(x, y) { dot.style.left = `${x}px`; dot.style.top = `${y}px`; dot.classList.add('on'); },
    press() { dot.classList.add('press'); },
    up() {
      const r = document.createElement('div'); r.className = 'tut-ring';
      r.style.left = dot.style.left; r.style.top = dot.style.top; layer.append(r);
      // Gone when its animation says so — a timer would not know the animation
      // clock had been slowed (Tape.slowly) and would cut it short.
      r.addEventListener('animationend', () => r.remove());
      dot.classList.remove('press'); dot.classList.remove('on');
    },
    /* "This one" — a gold outline around a control that is being named but
       not pressed. Gold rather than the blue of a tap, so the two never read
       as the same gesture. */
    pulse(x, y, w, h, ms) {
      const p = document.createElement('div'); p.className = 'tut-pulse';
      const pad = 5;
      Object.assign(p.style, { left: `${x - pad}px`, top: `${y - pad}px`,
        width: `${w + pad * 2}px`, height: `${h + pad * 2}px` });
      p.style.setProperty('--ms', `${ms}ms`);
      layer.append(p); p.addEventListener('animationend', () => p.remove());
    },
    /* A scroll of a known length. The browser's own smooth scrolling picks
       its duration itself, and a scene timed against a voice cannot have a
       movement that ends when it pleases.

       Timed by frame stamps and only by frame stamps — the stopwatch starts
       on the first frame, never on performance.now(). The two are different
       clocks once Tape.slowly has been at work, and this way the scroll
       slows with the animations around it without being told to. */
    scroll(sel, top, ms) {
      const el = sel ? document.querySelector(sel) : document.scrollingElement;
      if (!el) return Promise.resolve(false);
      const from = el.scrollTop; const dist = Math.max(0, Math.min(top, el.scrollHeight - el.clientHeight)) - from;
      // Already there, near enough. Three pixels over most of a second is not
      // a movement, it is a shimmer.
      if (Math.abs(dist) < 8) return Promise.resolve(false);
      let t0 = null;
      return new Promise((res) => {
        const step = (now) => {
          if (t0 === null) t0 = now;
          const k = Math.min(1, (now - t0) / ms);
          // 'instant', because the landing page asks for smooth scrolling in
          // its stylesheet, and a plain scrollTop there starts a glide of the
          // browser's own on every frame: the page sat still for the length
          // of ours and then did its own in a hurry.
          el.scrollTo({ top: from + dist * ease(k), behavior: 'instant' });
          if (k < 1) requestAnimationFrame(step); else res(true);
        };
        requestAnimationFrame(step);
      });
    },
  };
};

/* ---------- gestures, from the outside ---------- */

async function centre(locator) {
  const b = await locator.boundingBox();
  if (!b) throw new Error('nothing to point at');
  return { x: b.x + b.width / 2, y: b.y + b.height / 2, box: b };
}

/* Land, press, release. `act` does the real thing between press and release;
   left out, it is a touch on the same element.

   A touch, not a click. Playwright's click is a mouse's, and a mouse stays
   where it was put: the first cut had a cover design lit up and lifted under
   a pointer no phone has, and as the gallery scrolled the highlight passed
   from card to card beneath it. A finger leaves nothing behind. */
let TAPE = null;
async function tap(page, locator, { settle = 240, act, label = '' } = {}) {
  const { x, y } = await centre(locator);
  await page.evaluate(([px, py]) => window.__tut.down(px, py), [x, y]);
  await TAPE.rest(settle);
  await page.evaluate(() => window.__tut.press());
  TAPE.mark(`tap ${label}`.trim());
  await TAPE.rest(120);
  if (act) await act(); else await locator.tap({ timeout: 15000 });
  // The document may be a new one by now, in which case there is no dot to lift.
  await page.evaluate(() => window.__tut && window.__tut.up()).catch(() => {});
}

async function pulse(page, locator, ms = 1200) {
  const { box } = await centre(locator);
  await page.evaluate(([b, d]) => window.__tut.pulse(b.x, b.y, b.width, b.height, d), [box, ms]);
}

/* `ms` is how long the scroll lasts on the film. */
const scroll = (page, sel, top, ms) =>
  page.evaluate(([s, t, d]) => window.__tut.scroll(s, t, d), [sel, top, ms]);

/* Where an element sits inside its scroller, so "bring this to 40% down the
   screen" can be said in one line. */
async function scrollTopFor(page, scrollerSel, targetSel, fraction = 0.4) {
  return page.evaluate(([s, t, f]) => {
    const sc = s ? document.querySelector(s) : document.scrollingElement;
    const el = document.querySelector(t);
    const scTop = s ? sc.getBoundingClientRect().top : 0;
    const view = s ? sc.clientHeight : window.innerHeight;
    const r = el.getBoundingClientRect();
    return Math.round(sc.scrollTop + (r.top - scTop) + r.height / 2 - view * f);
  }, [scrollerSel, targetSel, fraction]);
}

/* ---------- the two cards ----------
   Ours, and built to look it: a blank start page with an address field. The
   site's own stylesheet supplies the typefaces, so the card and the product
   speak in one voice. */
const cardHtml = ({ address, typed, headline, sub }) => `<!doctype html>
<html lang="uz"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/editor/editor.css">
<style>
  html,body{height:100%;margin:0}
  body{font-family:var(--ui);color:var(--ink);display:flex;flex-direction:column;
    background:
      radial-gradient(900px 480px at 6% -10%, rgba(36,86,214,.12), transparent 62%),
      radial-gradient(800px 440px at 98% 0%, rgba(184,134,43,.15), transparent 64%),
      linear-gradient(180deg,#fbfaf8 0%,#f5f3ef 46%,#e9edf8 100%)}
  .bar{margin:26px 18px 0;display:flex;align-items:center;gap:10px;height:54px;padding:0 8px 0 18px;
    border-radius:999px;background:#fff;border:1px solid var(--line);box-shadow:var(--sh-md)}
  .bar svg{flex:none;color:var(--muted)}
  #addr{flex:1;font-size:1.16rem;font-weight:700;letter-spacing:.01em;white-space:nowrap;min-height:1.4em}
  #addr::after{content:"";display:inline-block;width:2px;height:1.15em;margin-left:2px;vertical-align:-.18em;
    background:var(--primary);animation:blink 1s steps(1) infinite}
  @keyframes blink{50%{opacity:0}}
  #go{flex:none;width:40px;height:40px;border-radius:50%;border:0;background:var(--primary);color:#fff;
    display:grid;place-items:center;box-shadow:var(--sh-sm)}
  .mid{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;
    padding:0 30px 90px;text-align:center}
  .mark{width:84px;height:84px;border-radius:22px;box-shadow:var(--sh-lg)}
  .name{font-family:var(--display);font-weight:600;font-size:3.1rem;line-height:1;letter-spacing:-.01em}
  .rule{width:120px;height:2px;border-radius:2px;opacity:.6;
    background:linear-gradient(90deg,transparent,var(--accent) 25%,var(--accent) 75%,transparent)}
  h1{font-family:var(--display);font-weight:600;font-size:1.72rem;line-height:1.18;margin:0;max-width:13em}
  p{margin:0;color:var(--ink-soft);font-size:1.02rem;line-height:1.5;max-width:19em}
  .in{opacity:0;transform:translateY(10px);animation:in .6s var(--ease) forwards}
  .in.d1{animation-delay:.15s}.in.d2{animation-delay:.45s}.in.d3{animation-delay:.8s}.in.d4{animation-delay:1.1s}
  @keyframes in{to{opacity:1;transform:none}}
</style></head><body>
<div class="bar in">
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.8 3 2.8 15 0 18M12 3c-2.8 3-2.8 15 0 18"/></svg>
  <span id="addr">${typed ? address : ''}</span>
  <button id="go" aria-label="go"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg></button>
</div>
<div class="mid">
  <svg class="mark in d1" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="7" fill="#2456d6"/><path d="M8 9h7v14H8z" fill="#fff"/><path d="M17 9h7v14h-7z" fill="#dbe4ff"/></svg>
  <div class="name in d2">RS Pixel</div>
  <div class="rule in d2"></div>
  <h1 class="in d3">${headline}</h1>
  <p class="in d4">${sub}</p>
</div>
<script>
  window.typeAddress = (text, ms) => new Promise((done) => {
    const el = document.getElementById('addr'); let i = 0;
    const tick = () => { el.textContent = text.slice(0, ++i); if (i < text.length) setTimeout(tick, ms / text.length); else done(); };
    tick();
  });
</script></body></html>`;

/* ---------- the film ---------- */

(async () => {
  if (PHOTOS.length < 8) throw new Error(`only ${PHOTOS.length} photos in ${PHOTO_DIR}`);
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  /* Sharp frames at a real frame rate took some finding. A screencast is
     taken at CSS size whatever device-pixel ratio the PAGE is told it has —
     430x932, soft once scaled up — but it follows the BROWSER's own scale
     factor. So the browser is launched at 2x and the page emulated at 2x on
     top: 860x1864 frames at ~28 a second, from a page that believes, and lays
     itself out as, a 430x932 phone. */
  const browser = await chromium.launch({
    executablePath: process.env.TUT_CHROMIUM || '/opt/pw-browsers/chromium',
    args: [`--force-device-scale-factor=${SCALE}`, '--hide-scrollbars'],
  });
  const ctx = await browser.newContext({
    viewport: VIEW, deviceScaleFactor: SCALE, isMobile: true, hasTouch: true,
    locale: 'uz-UZ', timezoneId: 'Asia/Tashkent',
  });
  await ctx.addInitScript(FINGER);
  const page = await ctx.newPage();
  const problems = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${String(e).slice(0, 200)}`));
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text().slice(0, 200)}`); });

  await page.route('**/__tut/intro', (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: cardHtml({
    address: 'rspixel.uz', typed: false,
    headline: 'Fotokitobni qanday yaratish mumkin?',
    sub: 'Suratlaringizdan — qattiq muqovali haqiqiy kitob.' }) }));
  await page.route('**/__tut/outro', (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: cardHtml({
    address: 'rspixel.uz', typed: true,
    headline: 'Kitobingizni bugun boshlang',
    sub: 'Chop etamiz va eshigingizgacha yetkazamiz.' }) }));

  const tape = new Tape(await ctx.newCDPSession(page), OUT);
  TAPE = tape;
  let scene0 = 0;      // film time at which the current line began
  /* Wait until `ms` into the current line, on the film's clock. */
  const at = (ms) => tape.rest(scene0 + ms - tape.film());
  /* How much of the current line is still to come. */
  const leftOf = (L) => scene0 + L.duration_ms - tape.film();
  /* Start a scene: a short breath of picture, then the voice. */
  const begin = async (id, lead = 280) => {
    await tape.rest(lead);
    const t = tape.now(); scene0 = tape.film(t); tape.say(id, t);
    return LINES[id];
  };
  const say = (msg) => console.log(`  ${(tape.film() / 1000).toFixed(1).padStart(6)}s  ${msg}`);

  // ---- 1. the address ----
  await page.goto(`${BASE}/__tut/intro`);
  await page.waitForFunction(() => document.fonts.status === 'loaded');
  await tape.start();
  await sleep(350);
  tape.clap();
  let L = await begin('L01', 500);
  say('1 intro card');
  await at(L.words.brauzeringizda + 120);
  // Typed so that the address finishes as the voice finishes saying it.
  await page.evaluate(([t, ms]) => window.typeAddress(t, ms), ['rspixel.uz', L.words.saytini - L.words.brauzeringizda - 260]);
  await at(L.words.oching - 60);
  await tap(page, page.locator('#go'), { label: 'go', act: async () => { await page.goto(`${BASE}/uz/`); } });
  await page.waitForLoadState('load');
  await at(L.duration_ms + 250);

  // ---- 2. the site ----
  L = await begin('L02', 520);
  say('2 landing');
  scroll(page, null, 330, 900);                       // a glance down the page…
  await at(L.words.kitob - 80);
  await pulse(page, page.locator('a.header-cta'), 1050);
  await at(L.words.bosing - 150);
  await tap(page, page.locator('a.header-cta'), { label: 'Kitob yaratish' });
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
    await tap(page, page.locator('.btype[data-btype="travel"]'), { label: 'Sayohat kitobi' });
    await page.waitForSelector('.tier:not([disabled])', { timeout: 15000 });
    await at(L.duration_ms + 150);

    // ---- 4. how big ----
    L = await begin('L04', 420);
    say('4 size');
    scroll(page, '.start-body', await scrollTopFor(page, '.start-body', '#tier-grid', 0.52), 800);
    await at(L.words.eng + 150);
    await pulse(page, page.locator('.tier[data-tier="16"]'), L.words.degani_end - L.words.eng);
    await at(L.words.hajmni + 900);
    await tap(page, page.locator('.tier[data-tier="16"]'), { label: '16 varaq' });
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
  await tap(page, page.locator('#upload-zone'), { label: 'Rasm qoʻshish' });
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
  await tap(page, page.locator('#btn-autofill'), { label: 'Avto-joylash' });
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
  await tap(page, page.locator('#btn-preview'), { label: 'Koʻrish va buyurtma' });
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
  await page.goto(`${BASE}/__tut/outro`);
  await page.waitForFunction(() => document.fonts.status === 'loaded');
  L = await begin('L10', 420);
  say('10 outro card');
  await at(L.duration_ms + 1500);

  await tape.stop(300);
  await browser.close();

  const real = (tape.frames[tape.frames.length - 1].t - tape.t0) / 1000;
  console.log(`\n${tape.frames.length} frames, ${real.toFixed(1)}s of real time, ${(tape.film() / 1000).toFixed(1)}s of film -> ${OUT}`);
  if (problems.length) { console.log('PAGE PROBLEMS:'); for (const p of problems) console.log('  ', p); process.exit(2); }
  console.log('no page errors');
})().catch((e) => { console.error('RECORDING FAILED:', e); process.exit(1); });
