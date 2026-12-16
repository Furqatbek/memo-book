# The tutorial films

Two short films in Uzbek, for a phone held upright (1080 × 1920):

| film | file | length | what it teaches |
|---|---|---|---|
| `start` | `out/rspixel-tutorial-uz.mp4` | about 65 s | how to get to rspixel.uz and start a photo book |
| `editor` | `out/rspixel-editor-uz.mp4` | about 47 s | how to work on a page: layout, photos in and out, a new upload, a sticker |

This directory is the recipe for both, so that when the editor changes a film
can be shot again rather than retired.

They are recordings of the real site and the real editor being used, not
animations of them. A script taps; the product does whatever it does; a
second script lays the narration over what was filmed.

## Shooting one

Needs the backend's virtualenv (`backend/.venv`), `npm install` in
`browser-tests/`, `ffmpeg`, and Chromium (Playwright's, or `TUT_CHROMIUM`).
`PY` below is `../../backend/.venv/bin/python`.

```bash
./serve.sh                # 1. the dev server, on the shop's real prices   (leave running)
$PY seed_covers.py        # 2. the shop's real cover gallery, into that server
$PY photos.py             # 3. the demo album -> photos/   (slow on purpose; once)
node make_frame.js        # 4. the frame around the phone screen -> frame.png
node record.js editor     # 5. film it -> out/editor/tape.json, out/editor/frames/
$PY assemble.py editor    # 6. cut it -> out/rspixel-editor-uz.mp4
```

`start` in place of `editor` for the other film; with no name, both scripts
mean `start`. Each film keeps its tape and frames in a folder of its own, so
shooting one never disturbs the other.

Steps 1 and 2 again after every restart of the server: `serve.sh` starts it
on an empty database of its own each time (and leaves `backend/dev.db`
alone). Step 3 only when `photos.json` changes.

What is where:

- `record.js` — the camera, the clock and the finger. The same for every film.
- `films/start.js`, `films/editor.js` — the scenes, one file per film, and the
  two cards it opens and closes on.
- `narration.json`, `voice/` — what is said, and the clips that say it.
- `assemble.py` — the cut, and the audits.

`assemble.py` ends with what it did to time and three audits, and they are
the reason to trust the result without watching it forty times:

- **What was squeezed and what was left out** — every stretch shown faster
  than it happened, every stretch recorded slow, and every cut, each with
  where it falls on the film and how long it really took.
- **Narration starts** — where each line begins on the film.
- **Taps against words** — every tap the voice asks for, and whether it fell
  inside the stretch of its sentence that names it. The film's script states
  that stretch where it makes the tap (`within: [line, fromWord, toWord]`).
  It exits non-zero if one did not: a film that says "press this" a second
  after it was pressed is wrong in a way nobody can put their finger on.
- **Motion** — for each movement, how many of the film's frames show a
  picture the frame before did not. Anything under 20 a second is listed as
  `CHOPPY`.

## What is real, and what is not

Real, and untouched, in both films:

- The landing page and the editor. Nothing is injected into them except the
  touch indicator — a dot where a finger would be, a blue ring for a tap, a
  gold outline for "this one". It draws; it never clicks.
- The taps, and the drag. Each is a touch event, the kind a phone sends, not
  a mouse click — a mouse stays where it was put and leaves things lit up
  underneath it. When the editor film drags a sticker, the editor is moving
  it by its own rules (it even snaps to the middle of the page on the way).
- The prices. `serve.sh` reads the shop's public price list and refuses to
  start on the dev server's placeholders if it cannot.
- The cover gallery. `seed_covers.py` copies the shop's public catalogue —
  same designs, same order — into the local server. It only reads from
  production.
- Everything the product does in answer: the upload, the auto-placement, the
  preview render, a layout changing, a photo leaving a page and the one below
  it moving up. They happen, on camera.

Not real, in both, and why:

- **The first and last cards** (an address bar with `rspixel.uz` in it). They
  are ours, served to the recording only, and built to look like cards
  rather than like the product.
- **The photo picker.** Tapping "Rasm qoʻshish" opens the phone's own picker,
  which is not ours to film; the photos are handed over at the point the
  picker would hand them over.
- **The album.** 32 CC0 photographs of Uzbekistan from Wikimedia Commons, and
  two more that only the editor film uses (`photos.json` has each one's
  author and source). Their capture dates are invented, one after another,
  because auto-placement follows dates and because with no dates at all the
  editor says so in a toast almost no customer will ever see. None is
  enlarged; any that would trip the editor's own "may print soft" warning is
  refused by `photos.py`.
- **Scrolling.** Every scroll is the script moving the page for a set length
  of time, because a movement that has to end on a word cannot be left to the
  browser's own momentum. In the editor film the tray is flicked to its end
  with a finger drawn on it; that finger is a drawing. It is the only gesture
  in either film that is.
- **It is a local server.** Everything responds faster than a phone on
  mobile data will see.

In `start` only:

- **Two waits are shown faster than they happened** — the upload (×2) and the
  preview render (×3).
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

In `editor` only:

- **The book is made before the camera starts** — type, size, cover, 33
  uploads, auto-place. That is the other film. Nothing about it is unusual:
  it is the same clicks, on the same server, with nobody watching.
- **One cut.** The film opens on its card and then is inside the book, on
  page 20. Between the two the editor was reopened, "Davom ettirish" pressed
  and page 20 chosen from the strip — about two seconds that are not on the
  film at all (`record.js`, `Tape.cut`).
- **One wait is shown faster than it happened** — the upload of the new
  photo, ×2.
- **The page is arranged for the lesson.** One photograph is uploaded ahead
  of the others and dated after them, so that it is first in the tray and the
  one photograph auto-place leaves off the pages: a film cannot say "tap one
  of the pictures below" over a tray in which every picture is already used.
  `films/editor.js` stops, rather than filming the wrong thing, if the editor
  ever orders its tray or fills its pages differently.

## The voice

VoiceLab, voice "Javohir — Bright presenter", Uzbek. The seventeen clips are
in `voice/` (FLAC, lossless, two and a half megabytes together) because the
picture is cut to their exact timing and a regenerated line never comes out
the same length twice. `L01`–`L10` are the `start` film; `E01`–`E07` are the
`editor` film, which then closes on `L10` as well — the same sentence ends
both, so it is the same clip.

`narration.json` holds, for every line: the text as it should be written, the
text as it was sent to the voice (`say` — straight apostrophes, no quotation
marks round the names of buttons, and the address spelled the way it is
spoken, "er es piksel nuqta uz"), what a speech recogniser heard when the
clip was played back to it (`heard`), the moments it heard the words the
picture is timed against (`words`, in milliseconds), and the VoiceLab
generation id.

Nobody listened to these: they were made and checked by a machine that
cannot hear. Each was transcribed back and compared with its text, which
catches a wrong word — it caught "ya'ni" coming out as "yana", which would
have told customers the smallest book has sixteen sheets *plus another*
thirty-two pages — but not a wrong tone. A person should listen once before
either film goes anywhere public.

To change a line: generate it again with the same voice, transcribe it,
replace the clip, and update that line's `heard`, `words` and `duration_ms`.
The films read their cues from there, so the picture follows.

## Known compromises

- **`start`: the cover is on screen for under a second.** On a phone-sized
  screen the editor's single-page view overlaps the tool row above it and the
  page strip below (the page is sized from a fixed guess at the height of the
  toolbars, and the toolbars have outgrown the guess). Spreads do not. The
  film opens the book to its first spread before uploading anything, which is
  also the better view for watching pages fill — but the short hold is
  choreography around a bug, and when the editor is fixed it can be as long
  as it likes.
- **`editor`: text is named and not shown.** "+ Matn" gets a gold outline and
  a sentence, and no demonstration. A new text box is 14 pt in near-black,
  which on a phone is six pixels high and, laid over a photograph, cannot be
  read — so filming it would be filming something the viewer cannot see. That
  is a fact about the editor on a phone more than about this film.
- **`editor`: the film goes looking for its own upload.** A new photo joins
  the END of the tray, which on a phone is below the fold; for the second
  before that it shows at the front, processing. The narration says so and
  the film flicks down to it. A customer who is not told sees their photo
  appear and vanish.
- **`editor`: a heart, on a travel book.** A sticker is 24 mm of page, which
  is 31 pixels of this screen. The red ones can be found on a photograph at
  that size; the aeroplane and the mountain are there and cannot.
- **Frame rate depends on the machine.** The slow-motion factor is set for a
  container with no GPU. If the Motion audit lists anything as choppy, raise
  `TUT_SLOW`; on a machine with a graphics card, `TUT_SLOW=1` turns it off.

## Another film

A film is one file in `films/` that exports `output` (the file name),
`cards` (the words on its first and last card), optionally `needs` (what it
must find before it starts) and `shoot` — which is handed the page, the tape
and the gestures, calls `openOnCard()` when it wants the camera to start, and
`closeOnCard(line)` to finish. Write the narration first, generate and
transcribe it, put the lines in `narration.json`, and time the scenes against
the words: `films/editor.js` is the shorter of the two to read.

## Knobs

| variable | default | |
|---|---|---|
| `TUT_BASE` | `http://127.0.0.1:8000` | the server being filmed |
| `TUT_SHOP` | `https://rspixel.uz` | where prices and covers are read from |
| `TUT_OUT` | `out/` | where tapes and films go — for `record.js` and `assemble.py` alike |
| `TUT_COVER` | `uzbekistanregistan` | the cover design both films' books wear |
| `TUT_SLOW` | `3.5` | `start`: slow-motion factor for the start screens |
| `TUT_UPLOAD_SPEED` / `TUT_RENDER_SPEED` | `2` / `3` | how much the waits are hurried |
| `TUT_CHROMIUM` | `/opt/pw-browsers/chromium` | the browser |
