#!/usr/bin/env python3
"""Fetch and prepare the demo album's photographs.

    python photos.py            # -> photos/IMG_4101.jpg … and photos/credits.json

`photos.json` is the album: 32 CC0 photographs of Uzbekistan on Wikimedia
Commons, in the order a trip would have taken them. This downloads whichever
are not already in `cache/`, then turns them into the files the recording
uploads.

It also lists two `extras`, which go to `photos/extra/`. The film about the
editor needs a photograph that is in the tray but on no page, and one that is
not in the book at all until the film adds it; the film about starting a book
never touches either.

Three things happen to each, all so that the recording shows the editor
behaving as it does for a customer with decent photos off a phone, rather
than as it does for a test fixture:

  ORDER. Auto-place follows the date in a photo's EXIF. These come from a
  dozen strangers' cameras over a decade, so whatever EXIF they carried is
  dropped and each is stamped with a made-up moment, one after another, in
  manifest order.

  The dates are invented and the reason is the toast. With no dates at all
  the editor says, correctly, "placed in the order you added them — these
  photos have no capture date", which is true of this demo and of almost no
  customer. Dated, it says what a customer will actually see: "placed in the
  order you took them".

  SIZE. The editor warns when a photo would print soft on a full page — under
  1213 x 1701 px, measured AFTER it has capped the upload at 3500 px on the
  long edge. Every file here clears that. None is enlarged to get there; a
  photo that cannot clear the bar honestly is refused, loudly, below. (The
  wide daytime panorama of the Registan was the obvious opening picture and
  is not in the album for exactly this reason: capped, it is 1559 px high,
  and the product did what it should — badged it "Kichik" and warned on the
  preview that page 1 might print soft. A tutorial that opens on the shop's
  own quality warning is teaching the wrong lesson.)

  WEIGHT. Nothing is kept larger than it needs to be, so thirty-two uploads
  take seconds on the recording rather than minutes.

Downloading is SLOW ON PURPOSE. Wikimedia throttles anonymous clients hard,
and by address — hammering it only makes it slower for longer. One request at
a time, standard thumbnail sizes from the thumbnail host (originals are
refused outright), a pause between files and a longer one after any refusal.
Expect ten minutes for a cold cache.
"""
import json
import pathlib
import sys
import time
import urllib.request
from datetime import datetime, timedelta

from PIL import Image

HERE = pathlib.Path(__file__).resolve().parent
CACHE = HERE / "cache"
DST = HERE / "photos"
EXTRA = DST / "extra"
MIN_W, MIN_H = 1213, 1701          # backend/app/domain/resolution.py, via editor/js/app.js
EDITOR_MAX_EDGE = 3500             # editor/js/upload.js: MAX_EDGE
UA = "rspixel-tutorial/1.0 (one-off download of CC0 photographs listed in photos.json)"


def fetch(photo: dict) -> pathlib.Path | None:
    dest = CACHE / f"{photo['id']}.jpg"
    if dest.exists() and dest.stat().st_size > 50_000:
        return dest
    for attempt in range(7):
        try:
            req = urllib.request.Request(photo["url"], headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=120) as r:
                dest.write_bytes(r.read())
            print(f"  fetched {photo['id']}  {dest.stat().st_size // 1024} KB", flush=True)
            time.sleep(8)
            return dest
        except Exception as exc:  # noqa: BLE001 — any refusal gets the same patience
            wait = 30 + 25 * attempt
            print(f"  {photo['id']}: {str(exc)[:50]} — waiting {wait}s", flush=True)
            time.sleep(wait)
    return None


def prepare(photo: dict, n: int, folder: pathlib.Path) -> dict | str:
    """One photograph, ready to upload: its line for credits.json — or, if it
    cannot be used, a sentence saying why."""
    src = fetch(photo)
    if src is None:
        return f"{photo['id']}: could not be downloaded"
    im = Image.open(src).convert("RGB")          # convert() drops EXIF with everything else
    w, h = im.size
    scale = min(1.0, max(1250 / w, 1750 / h))
    if scale < 0.98:
        im = im.resize((round(w * scale), round(h * scale)), Image.LANCZOS)
    cap = min(1.0, EDITOR_MAX_EDGE / max(im.size))
    if im.size[0] * cap < MIN_W or im.size[1] * cap < MIN_H:
        return f"{photo['id']}: {im.size} would print soft once the editor caps it"
    # Named the way a phone names them. The name shows on each tile for
    # the second it takes to process, and "07-c043.jpg" is a filing
    # system, not a photograph somebody took.
    name = f"IMG_{4100 + n}.jpg"
    # Nine in the morning on a spring day, then one photo every seven minutes.
    stamp = (datetime(2026, 4, 18, 9, 0) + timedelta(minutes=7 * (n - 1))).strftime("%Y:%m:%d %H:%M:%S")
    exif = Image.Exif()
    exif[0x0132] = stamp                         # DateTime
    exif.get_ifd(0x8769)[0x9003] = stamp         # Exif IFD -> DateTimeOriginal, the one the editor reads
    im.save(folder / name, "JPEG", quality=90, optimize=True, exif=exif)
    return {"file": name, "size": list(im.size),
            **{k: photo[k] for k in ("title", "creator", "licence", "source")}}


def main() -> int:
    manifest = json.loads((HERE / "photos.json").read_text(encoding="utf-8"))
    CACHE.mkdir(exist_ok=True)
    for folder in (DST, EXTRA):
        folder.mkdir(parents=True, exist_ok=True)
        for old in folder.glob("*.jpg"):
            old.unlink()

    credits, extras, problems = [], [], []
    album = manifest["photos"]
    for n, photo in enumerate(album, 1):
        got = prepare(photo, n, DST)
        if isinstance(got, str):
            problems.append(got)
        else:
            credits.append({"page": n, **got})
    # The extras carry on the numbering, and so the clock: both were "taken"
    # after everything in the album. That is what keeps one of them off the
    # pages while it waits in the tray — auto-place fills a book oldest photo
    # first, and stops when the pages run out.
    for n, photo in enumerate(manifest.get("extras", []), len(album) + 1):
        got = prepare(photo, n, EXTRA)
        if isinstance(got, str):
            problems.append(got)
        else:
            extras.append({"use": photo["use"], **got})

    (DST / "credits.json").write_text(json.dumps(
        {"note": "What the demo album shows, page by page — and, under extras, the two "
                 "photographs only the editor film uses (photos/extra/). All CC0.",
         "photos": credits, "extras": extras},
        ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    total = sum(p.stat().st_size for p in DST.rglob("*.jpg")) / 1e6
    print(f"{len(credits)} photos prepared in {DST}, {len(extras)} more in {EXTRA} ({total:.1f} MB)")
    if problems:
        print("NOT USABLE:")
        for line in problems:
            print("  ", line)
        # A 16-sheet book has 32 pages and checkout refuses an empty one; a
        # short album would end the recording on a banner asking for more.
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
