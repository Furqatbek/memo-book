#!/usr/bin/env node
/* The frame the phone screen sits in: a 1080 x 1920 canvas with a
 * rounded-corner hole where the recording shows through, and the name and
 * the address along the top for the whole film.
 *
 * Drawn by the browser rather than by an image library, so it is set in the
 * site's own typefaces — the same files, served by the same server — instead
 * of in whatever happens to be installed on the machine that renders it.
 *
 *   node make_frame.js      # -> frame.png, beside this file
 *
 * The hole's numbers must agree with assemble.py, which puts the screen in it.
 */
const { chromium } = require('playwright');
const path = require('path');

const BASE = (process.env.TUT_BASE || 'http://127.0.0.1:8000').replace(/\/+$/, '');
const W = 1080, H = 1920;
const SCR = { x: 134, y: 118, w: 812, h: 1760, r: 44 };

const html = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/editor/editor.css">
<style>
  html,body{margin:0;width:${W}px;height:${H}px;background:transparent;overflow:hidden}
  svg{position:absolute;inset:0}
  header{position:absolute;left:${SCR.x + 6}px;right:${SCR.x + 6}px;top:0;height:${SCR.y}px;
    display:flex;align-items:center;gap:16px;font-family:var(--ui)}
  .mark{width:50px;height:50px;border-radius:13px;box-shadow:0 6px 16px -6px rgba(36,86,214,.55)}
  .name{font-family:var(--display);font-weight:600;font-size:46px;line-height:1;color:#16181d;letter-spacing:-.01em}
  .addr{margin-left:auto;font-weight:700;font-size:31px;color:#2456d6;letter-spacing:.01em;
    padding:11px 24px;border-radius:999px;background:rgba(255,255,255,.86);
    border:1.5px solid rgba(36,86,214,.16);box-shadow:0 4px 14px -8px rgba(16,24,40,.35)}
</style></head><body>
<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <linearGradient id="paper" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#fbfaf8"/><stop offset=".46" stop-color="#f4f1ec"/><stop offset="1" stop-color="#e6ebf7"/>
    </linearGradient>
    <radialGradient id="blue" cx=".04" cy="-.04" r=".7"><stop offset="0" stop-color="#2456d6" stop-opacity=".13"/><stop offset="1" stop-color="#2456d6" stop-opacity="0"/></radialGradient>
    <radialGradient id="gold" cx="1" cy="0" r=".62"><stop offset="0" stop-color="#b8862b" stop-opacity=".17"/><stop offset="1" stop-color="#b8862b" stop-opacity="0"/></radialGradient>
    <filter id="soft" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="22"/></filter>
    <!-- Everything is drawn through this, so the screen area stays empty. -->
    <mask id="hole">
      <rect width="${W}" height="${H}" fill="#fff"/>
      <rect x="${SCR.x}" y="${SCR.y}" width="${SCR.w}" height="${SCR.h}" rx="${SCR.r}" fill="#000"/>
    </mask>
  </defs>
  <g mask="url(#hole)">
    <rect width="${W}" height="${H}" fill="url(#paper)"/>
    <rect width="${W}" height="${H}" fill="url(#blue)"/>
    <rect width="${W}" height="${H}" fill="url(#gold)"/>
    <!-- The shadow the phone casts on the paper: the same rounded shape,
         dropped a little and blurred, showing only where it escapes the hole. -->
    <rect x="${SCR.x + 4}" y="${SCR.y + 16}" width="${SCR.w - 8}" height="${SCR.h}" rx="${SCR.r}"
          fill="#101828" opacity=".30" filter="url(#soft)"/>
  </g>
  <rect x="${SCR.x - 1}" y="${SCR.y - 1}" width="${SCR.w + 2}" height="${SCR.h + 2}" rx="${SCR.r + 1}"
        fill="none" stroke="#101828" stroke-opacity=".16" stroke-width="2"/>
</svg>
<header>
  <svg class="mark" style="position:static" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="7" fill="#2456d6"/><path d="M8 9h7v14H8z" fill="#fff"/><path d="M17 9h7v14h-7z" fill="#dbe4ff"/></svg>
  <span class="name">RS Pixel</span>
  <span class="addr">rspixel.uz</span>
</header>
</body></html>`;

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.TUT_CHROMIUM || '/opt/pw-browsers/chromium' });
  const page = await (await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 })).newPage();
  await page.route('**/__tut/frame', (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: html }));
  await page.goto(`${BASE}/__tut/frame`);
  await page.waitForFunction(() => document.fonts.status === 'loaded');
  await page.waitForTimeout(300);
  const out = path.join(__dirname, 'frame.png');
  await page.screenshot({ path: out, omitBackground: true });
  await browser.close();
  console.log('frame written:', out);
})().catch((e) => { console.error('FAILED', e); process.exit(1); });
