#!/usr/bin/env node
/* Record a tutorial film — the picture half.
 *
 *   node record.js            # films/start.js:  how to reach the site and start a book
 *   node record.js editor     # films/editor.js: how to work in the editor
 *
 * Both against http://127.0.0.1:8000 (see serve.sh), both into out/<film>/.
 *
 * Drives the real site and the real editor on a phone-sized screen, in Uzbek,
 * and writes every frame the browser painted, with the moment it was painted,
 * plus the moment each line of narration should begin. assemble.py turns that
 * into a film; this file only watches and takes notes.
 *
 * What is here is the camera, the clock and the finger, which every film
 * shares. What happens in front of them — the scenes — is one file per film,
 * in films/.
 *
 * THE PICTURE IS PACED BY THE VOICE, NOT THE OTHER WAY ROUND. Each scene knows
 * how long its line is and when its key words fall (narration.json, from the
 * transcription of the actual audio), so a tap lands on the word that names
 * the button rather than roughly near it. Every such tap says which stretch
 * of its line it belongs in (`within`), and assemble.py holds it to that.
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
const NAME = process.argv[2] || 'start';
if (!/^[a-z][a-z0-9-]*$/.test(NAME) || !fs.existsSync(path.join(ROOT, 'films', `${NAME}.js`))) {
  const have = fs.readdirSync(path.join(ROOT, 'films')).filter((f) => f.endsWith('.js')).map((f) => f.slice(0, -3));
  console.error(`no such film: ${NAME}\nusage: node record.js [${have.join('|')}]`);
  process.exit(64);
}
const FILM = require(path.join(ROOT, 'films', `${NAME}.js`));
/* A folder per film, so that shooting one never throws away the frames — or
   the finished file, which assemble.py puts beside these folders — of the
   other. */
const OUT = path.join(process.env.TUT_OUT || path.join(ROOT, 'out'), NAME);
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
/* The album, in the order it was taken… */
const PHOTOS = fs.readdirSync(PHOTO_DIR).filter((f) => /\.jpe?g$/i.test(f)).sort()
  .map((f) => path.join(PHOTO_DIR, f));
/* …and the photographs that are not in it, by what they are for (photos.json,
   `extras`): { spare: '…/extra/IMG_4133.jpg', new: '…/extra/IMG_4134.jpg' }. */
const EXTRA = (() => {
  try {
    const credits = JSON.parse(fs.readFileSync(path.join(PHOTO_DIR, 'credits.json'), 'utf8'));
    return Object.fromEntries((credits.extras || []).map((e) => [e.use, path.join(PHOTO_DIR, 'extra', e.file)]));
  } catch { return {}; }
})();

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
    const spans = this.hurrying ? [...this.fast, { ...this.hurrying, b: Infinity }] : this.fast;
    for (const f of spans) {
      if (t <= f.a) continue;
      const span = Math.min(t, f.b) - f.a;
      saved += f.kind === 'cut' ? span : span - span / f.factor;
    }
    return t - (this.t0 ?? t) - saved;
  }
  async start() {
    this.cdp.on('Page.screencastFrame', (f) => {
      // Inside a cut nothing is kept but the newest picture, and that only in
      // memory: see `cut`.
      if (this.cutting) this.held = f.data; else this.keep(f.data, this.now());
      this.cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    });
    await this.cdp.send('Page.startScreencast', { format: 'jpeg', quality: 93, everyNthFrame: 1 });
  }
  keep(data, t) {
    const name = `frames/${String(++this.n).padStart(6, '0')}.jpg`;
    this.frames.push({ file: name, t });
    this.pending.push(fs.promises.writeFile(path.join(this.dir, name), Buffer.from(data, 'base64')));
  }
  clap() { this.t0 = this.now(); }
  say(id, at = this.now()) { this.audio.push({ id, t: at }); this.mark(`say ${id}`); }
  /* `more` rides along into tape.json — a tap's `within`, for the audit. */
  mark(label, more) { this.marks.push({ label, t: this.now(), ...more }); }
  /* Wait `ms` of FILM time, which is the only kind of waiting a scene should
     do once the clapperboard has gone: inside a hurried or a slowed stretch
     the film's clock runs slower than the wall's, and a pause written as "a
     quarter of a second" has to be a quarter of a second when it is watched. */
  async rest(ms) {
    // Before the clapperboard there is no film clock, and inside a cut it is
    // stopped: waiting for it to reach anything would be waiting for ever.
    if (this.t0 === null || this.cutting) return sleep(ms);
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
  /* Not shown at all. The film goes straight from the last picture before
     `fn` to the picture `fn` leaves behind, the way a cut does, and the clock
     does not move while it runs.

     For getting from one place to another when the journey is not the
     subject: the film about the editor opens on a card and then has to be
     inside a finished book, and nobody needs to watch the book being
     reopened. It is the opposite of `hurry`, which is for waiting the viewer
     SHOULD know happened (an upload takes time; say so, faster). Nothing a
     customer would have to do themselves belongs in here unless the film says
     so out loud or README.md does — a cut is where a tutorial can lie by
     leaving out, so each one is listed by assemble.py with how long it hid.

     The frames painted meanwhile are not written anywhere. Only the newest
     is held, and it becomes the first picture after the cut — so `fn` should
     not return until the screen has stopped changing. */
  async cut(fn) {
    const a = this.now();
    this.hurrying = { a, kind: 'cut' }; this.cutting = true; this.held = null;
    try { return await fn(); } finally {
      const b = this.now();
      this.cutting = false; this.hurrying = null;
      if (this.held) this.keep(this.held, b);
      this.held = null;
      this.fast.push({ a, b, kind: 'cut' });
      this.mark('cut');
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
      film: NAME, output: FILM.output, view: VIEW, scale: SCALE, t0: this.t0, end,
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
.tut-dot.hold{transform:scale(1.1);background:rgba(36,86,214,.07);
  box-shadow:0 0 0 2.5px rgba(36,86,214,.9),0 3px 12px rgba(0,0,0,.28)}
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
    /* A finger that stays down and goes somewhere. While it holds something
       the dot opens into a ring, so that the thing held can be seen through
       it: a sticker on a phone is smaller than a fingertip, and the first cut
       of the drag was a blue blob crossing a photograph with nothing visibly
       under it. `lift` lets go without the tap's expanding ring: that ring
       says "tapped", and the end of a drag is not a tap. */
    hold() { dot.classList.add('hold'); },
    move(x, y) { dot.style.left = `${x}px`; dot.style.top = `${y}px`; },
    lift() { dot.classList.remove('hold'); dot.classList.remove('press'); dot.classList.remove('on'); },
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
    /* A flick: the finger (already down at x, y — see `flick` outside) drags
       the list a little way, lets go, and the list carries on by itself to
       `top` and settles. What a thumb does to a list it wants the end of.

       Two halves, and the join is the whole trick: the drag speeds up
       (distance as the square of time) and the coast slows down (a cubic),
       and the coast is given exactly as long as makes its first instant as
       fast as the drag's last. A list that left the finger at any other
       speed would visibly lurch or stall at the moment of letting go.

       The list moves because this moves it, not because the finger does: the
       dot is a drawing. That is the same bargain as `scroll` above, with a
       hand drawn on it — and for the same reason, a movement that has to end
       on a word cannot be left to the browser's own momentum.

       Frame stamps only, as in `scroll`. */
    flick(sel, x, y, top, reach, dragMs) {
      const el = document.querySelector(sel);
      if (!el) return Promise.resolve(false);
      const from = el.scrollTop;
      const dist = Math.max(0, Math.min(top, el.scrollHeight - el.clientHeight)) - from;
      if (Math.abs(dist) < 8) { dot.classList.remove('on'); return Promise.resolve(false); }
      // The finger's share: about half the way, but never further than a
      // thumb reaches across the list it is on.
      const d1 = Math.sign(dist) * Math.min(Math.abs(dist) * 0.55, reach); const d2 = dist - d1;
      const coastMs = 1.5 * dragMs * (d2 / d1);
      dot.classList.add('press');
      let t0 = null;
      return new Promise((res) => {
        const step = (now) => {
          if (t0 === null) t0 = now;
          const t = now - t0;
          if (t < dragMs) {
            const moved = d1 * (t / dragMs) ** 2;
            el.scrollTo({ top: from + moved, behavior: 'instant' });
            dot.style.top = `${y - moved}px`;
          } else {
            dot.classList.remove('press'); dot.classList.remove('on');
            const k = Math.min(1, (t - dragMs) / coastMs);
            el.scrollTo({ top: from + d1 + d2 * (1 - (1 - k) ** 3), behavior: 'instant' });
            if (k >= 1) return res(true);
          }
          requestAnimationFrame(step);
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
/* `within: [line, fromWord, toWord]` is for a tap the voice asks for: the
   stretch of that line the press belongs in. It goes onto the tape with the
   moment of the press, and assemble.py fails the film if the two disagree. */
async function tap(page, locator, { settle = 240, act, label = '', within } = {}) {
  const { x, y } = await centre(locator);
  await page.evaluate(([px, py]) => window.__tut.down(px, py), [x, y]);
  await TAPE.rest(settle);
  await page.evaluate(() => window.__tut.press());
  TAPE.mark(`tap ${label}`.trim(), within && { within });
  await TAPE.rest(120);
  if (act) await act(); else await locator.tap({ timeout: 15000 });
  // The document may be a new one by now, in which case there is no dot to lift.
  await page.evaluate(() => window.__tut && window.__tut.up()).catch(() => {});
}

/* The same, on a spot rather than on a thing — for somewhere that is nothing
   in particular, like the empty table around a page. */
const tapAt = (page, x, y, opts = {}) =>
  tap(page, { boundingBox: async () => ({ x, y, width: 0, height: 0 }) },
    { ...opts, act: () => page.touchscreen.tap(x, y) });

/* Put a finger on `from`, take it to `to` over `ms` of film, let go.

   The touches are real ones, sent the way the phone's screen would send them,
   and the editor moves whatever is under them by its own rules; the dot only
   keeps up. One touch point, eased at both ends: a hand starts and stops, it
   does not teleport. */
async function drag(page, from, to, ms, { settle = 240, label = '', within } = {}) {
  const touch = (type, x, y) => TAPE.cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1, radiusX: 8, radiusY: 8, force: 1 }] });
  await page.evaluate(([x, y]) => window.__tut.down(x, y), [from.x, from.y]);
  await TAPE.rest(settle);
  await page.evaluate(() => window.__tut.hold());
  TAPE.mark(`drag ${label}`.trim(), within && { within });
  await touch('touchStart', from.x, from.y);
  await TAPE.rest(140);
  const began = TAPE.film();
  for (;;) {
    const k = Math.min(1, (TAPE.film() - began) / ms);
    const e = k < 0.5 ? 2 * k * k : 1 - ((-2 * k + 2) ** 2) / 2;
    const x = from.x + (to.x - from.x) * e; const y = from.y + (to.y - from.y) * e;
    await Promise.all([
      touch('touchMove', x, y),
      page.evaluate(([px, py]) => window.__tut.move(px, py), [x, y]),
    ]);
    if (k >= 1) break;
    await sleep(6);
  }
  await TAPE.rest(140);
  await touch('touchEnd');
  await page.evaluate(() => window.__tut.lift());
}

/* Thumb down on a list, flick, and the list runs on to `top` — see
   `__tut.flick` for what is drawn and what is done. Resolves when the list
   has settled. `ms` is how long the finger is on the glass. */
async function flick(page, sel, top, ms = 300) {
  const b = await page.locator(sel).boundingBox();
  if (!b) throw new Error(`nothing to flick: ${sel}`);
  const x = b.x + b.width * 0.62; const y = b.y + b.height * 0.72;
  await page.evaluate(([px, py]) => window.__tut.down(px, py), [x, y]);
  await TAPE.rest(200);
  return page.evaluate(([s, px, py, t, r, d]) => window.__tut.flick(s, px, py, t, r, d),
    [sel, x, y, top, b.height * 0.6, ms]);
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

/* ---------- the camera ---------- */

(async () => {
  const stock = { PHOTOS, PHOTO_DIR, EXTRA };
  if (FILM.needs) FILM.needs(stock);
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

  for (const which of ['intro', 'outro']) {
    await page.route(`**/__tut/${which}`, (r) => r.fulfill({
      contentType: 'text/html; charset=utf-8', body: cardHtml(FILM.cards[which]) }));
  }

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

  /* Every film opens on a card and closes on one. The camera starts on the
     first: whatever a film has to arrange beforehand, it arranges before
     calling this, and none of it is on the tape. */
  const openOnCard = async () => {
    await page.goto(`${BASE}/__tut/intro`);
    await page.waitForFunction(() => document.fonts.status === 'loaded');
    await tape.start();
    await sleep(350);
    tape.clap();
  };
  const closeOnCard = async (id) => {
    await page.goto(`${BASE}/__tut/outro`);
    await page.waitForFunction(() => document.fonts.status === 'loaded');
    const L = await begin(id, 420);
    say('outro card');
    await at(L.duration_ms + 1500);
  };

  console.log(`${NAME} -> ${OUT}`);
  await FILM.shoot({ ...stock, page, tape, BASE, LINES, COVER, SLOW, sleep,
    begin, at, leftOf, say, openOnCard, closeOnCard,
    tap, tapAt, drag, flick, pulse, scroll, scrollTopFor });

  await tape.stop(300);
  await browser.close();

  const real = (tape.frames[tape.frames.length - 1].t - tape.t0) / 1000;
  console.log(`\n${tape.frames.length} frames, ${real.toFixed(1)}s of real time, ${(tape.film() / 1000).toFixed(1)}s of film -> ${OUT}`);
  if (problems.length) { console.log('PAGE PROBLEMS:'); for (const p of problems) console.log('  ', p); process.exit(2); }
  console.log('no page errors');
})().catch((e) => { console.error('RECORDING FAILED:', e); process.exit(1); });
