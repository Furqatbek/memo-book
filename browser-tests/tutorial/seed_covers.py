#!/usr/bin/env python3
"""Give the local dev server the cover gallery production has.

    python seed_covers.py [book_type]          # default: travel

A fresh dev server has no cover designs, so the editor skips the cover step
altogether — and a tutorial recorded against it would leave out a step every
real customer goes through, and the best-looking one at that. This reads the
shop's PUBLIC catalogue (the same JSON and images every visitor's browser is
sent) and loads the same designs, in the same order, into the server on
localhost.

The public API serves a 1200 px display rendition; the admin upload insists
on print-size artwork. So each is enlarged to 1937 px wide. That would be
wrong for printing and is exactly right for this: the copies exist only to be
looked at on a phone-sized screen, on a server whose database disappears when
it stops. Nothing here goes near a print file, and nothing is sent TO
production — it is read, as any visitor reads it.

serve.sh starts the server on an empty database every time (its pictures are
kept in memory and do not survive a restart, so its rows may not either). Run
this after every restart.
"""
import io
import os
import sys

import httpx
from PIL import Image

SHOP = os.environ.get("TUT_SHOP", "https://rspixel.uz").rstrip("/")
LOCAL = os.environ.get("TUT_BASE", "http://127.0.0.1:8000").rstrip("/")
ADMIN_TOKEN = os.environ.get("ADMIN_TOKEN", "dev-admin")     # scripts/devserver.py's default
book_type = sys.argv[1] if len(sys.argv) > 1 else "travel"

if "127.0.0.1" not in LOCAL and "localhost" not in LOCAL:
    sys.exit(f"refusing to write cover designs to {LOCAL}: this is for a local dev server only")

designs = httpx.get(f"{SHOP}/api/v1/cover-designs", params={"book_type": book_type},
                    timeout=60).json()["designs"]
if not designs:
    sys.exit(f"{SHOP} offers no '{book_type}' covers — nothing to mirror")

ok = 0
with httpx.Client(base_url=LOCAL, timeout=180, headers={"X-Admin-Token": ADMIN_TOKEN}) as local:
    for i, d in enumerate(designs):
        art = Image.open(io.BytesIO(httpx.get(d["display_url"], timeout=90).content)).convert("RGB")
        w = 1937
        buf = io.BytesIO()
        art.resize((w, round(art.height * w / art.width)), Image.LANCZOS).save(buf, "JPEG", quality=92)
        r = local.post("/api/v1/admin/cover-designs",
                       data={"slug": d["slug"], "name": d["name"], "book_types": book_type,
                             "bg_color": d.get("bg_color") or "#ffffff",
                             "sort_order": str((i + 1) * 10)},
                       files={"artwork": (f"{d['slug']}.jpg", buf.getvalue(), "image/jpeg")})
        if r.status_code == 201:
            ok += 1
        else:
            print("FAILED", d["slug"], r.status_code, r.text[:200])
    got = local.get("/api/v1/cover-designs", params={"book_type": book_type}).json()["designs"]

print(f"mirrored {ok}/{len(designs)} '{book_type}' covers; the local gallery now serves {len(got)}")
same = [g["slug"] for g in got] == [d["slug"] for d in designs]
print("same designs, same order as production:", same)
sys.exit(0 if ok == len(designs) and same else 1)
