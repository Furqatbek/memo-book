# The tutorial film

`out/rspixel-tutorial-uz.mp4` — about a minute, in Uzbek, for a phone held
upright (1080 × 1920): how to get to rspixel.uz and start a photo book. This
directory is the recipe for it, so that when the editor changes the film can
be shot again rather than retired.

It is a recording of the real site and the real editor being used, not an
animation of them. A script taps; the product does whatever it does; a second
script lays the narration over what was filmed.

## Shooting it

Needs the backend's virtualenv (`backend/.venv`), `npm install` in
`browser-tests/`, `ffmpeg`, and Chromium (Playwright's, or `TUT_CHROMIUM`).
`PY` below is `../../backend/.venv/bin/python`.

```bash
./serve.sh                # 1. the dev server, on the shop's real prices   (leave running)
$PY seed_covers.py        # 2. the shop's real cover gallery, into that server
$PY photos.py             # 3. the demo album -> photos/   (slow on purpose; once)
node make_frame.js        # 4. the frame around the phone screen -> frame.png
node record.js            # 5. film it -> out/tape.json, out/frames/
$PY assemble.py           # 6. cut it -> out/rspixel-tutorial-uz.mp4
```

Steps 1 and 2 again after every restart of the server: `serve.sh` starts it
on an empty database of its own each time (and leaves `backend/dev.db`
alone). Step 3 only when `photos.json` changes.

`assemble.py` ends with three audits, and they are the reason to trust the
result without watching it forty times:

- **Narration starts** — where each line begins on the film.
- **Taps against words** — every tap the voice asks for, and whether it fell
  inside the stretch of its sentence that names it. It exits non-zero if one
  did not: a film that says "press this" a second after it was pressed is
  wrong in a way nobody can put their finger on.
- **Motion** — for each movement, how many of the film's frames show a
  picture the frame before did not. Anything under 20 a second is listed as
  `CHOPPY`.

## What is real, and what is not

Real, and untouched:

- The landing page and the editor. Nothing is injected into them except the
  touch indicator — a dot where a finger would be, a blue ring for a tap, a
  gold outline for "this one". It draws; it never clicks.
- The taps. Each is a touch event, the kind a phone sends, not a mouse click
  — a mouse stays where it was put and leaves things lit up underneath it.
- The prices. `serve.sh` reads the shop's public price list and refuses to
  start on the dev server's placeholders if it cannot.
- The cover gallery. `seed_covers.py` copies the shop's public catalogue —
  same designs, same order — into the local server. It only reads from
  production.
- The upload, the auto-placement, the preview render. They happen, on camera.

Not real, and why:

- **The first and last cards** (an address bar with `rspixel.uz` typed into
  it). They are ours, served to the recording only, and built to look like
  cards rather than like the product.
- **The photo picker.** Tapping "Rasm qoʻshish" opens the phone's own picker,
  which is not ours to film; the photos are handed over at the point the
  picker would hand them over.
- **The album.** 32 CC0 photographs of Uzbekistan from Wikimedia Commons
  (`photos.json` has each one's author and source). Their capture dates are
  invented, one after another, because auto-placement follows dates and
  because with no dates at all the editor says so in a toast almost no
  customer will ever see. None is enlarged; any that would trip the editor's
  own "may print soft" warning is refused by `photos.py`.
- **Two waits are shown faster than they happened** — the upload (×2) and the
  preview render (×3). `assemble.py` prints exactly where.
- **Three screens are recorded in slow motion and played back at life
  speed** — book type, size, cover. They sit on frosted glass, which a
  machine with no graphics card paints at about 13 frames a second; a phone
  does not have that problem, and switching the glass off would have meant
  filming something that is not the product. Slowed 3.5× and played back
  3.5× faster, every animation takes as long as it does in life and has the
  frames to show it. The one thing that does not slow down with the rest is
  the app's own timers and network, which is why this is used only on
  screens where nothing is waited for. `record.js`, `Tape.slowly`, has the
  whole argument.
- **It is a local server.** Everything responds faster than a phone on
  mobile data will see.

## The voice

VoiceLab, voice "Javohir — Bright presenter", Uzbek. The ten clips are in
`voice/` (FLAC, lossless, a megabyte and a half together) because the picture
is cut to their exact timing and a regenerated line never comes out the same
length twice.

`narration.json` holds, for every line: the text as it should be written, the
text as it was sent to the voice (`say` — straight apostrophes, and the
address spelled the way it is spoken, "er es piksel nuqta uz"), what a speech
recogniser heard when the clip was played back to it (`heard`), the moments
it heard the words the picture is timed against (`words`, in milliseconds),
and the VoiceLab generation id.

Nobody listened to these: they were made and checked by a machine that
cannot hear. Each was transcribed back and compared with its text, which
catches a wrong word — it caught "ya'ni" coming out as "yana", which would
have told customers the smallest book has sixteen sheets *plus another*
thirty-two pages — but not a wrong tone. A person should listen once before
this goes anywhere public.

To change a line: generate it again with the same voice, transcribe it,
replace the clip, and update that line's `heard`, `words` and `duration_ms`.
`record.js` reads its cues from there, so the picture follows.

## Known compromises

- **The cover is on screen for under a second.** On a phone-sized screen the
  editor's single-page view overlaps the tool row above it and the page strip
  below (the page is sized from a fixed guess at the height of the toolbars,
  and the toolbars have outgrown the guess). Spreads do not. The film opens
  the book to its first spread before uploading anything, which is also the
  better view for watching pages fill — but the short hold is choreography
  around a bug, and when the editor is fixed it can be as long as it likes.
- **Frame rate depends on the machine.** The slow-motion factor is set for a
  container with no GPU. If the Motion audit lists anything as choppy, raise
  `TUT_SLOW`; on a machine with a graphics card, `TUT_SLOW=1` turns it off.

## Knobs

| variable | default | |
|---|---|---|
| `TUT_BASE` | `http://127.0.0.1:8000` | the server being filmed |
| `TUT_SHOP` | `https://rspixel.uz` | where prices and covers are read from |
| `TUT_COVER` | `uzbekistanregistan` | the cover design the film picks |
| `TUT_SLOW` | `3.5` | slow-motion factor for the start screens |
| `TUT_UPLOAD_SPEED` / `TUT_RENDER_SPEED` | `2` / `3` | how much the two waits are hurried |
| `TUT_CHROMIUM` | `/opt/pw-browsers/chromium` | the browser |
