#!/usr/bin/env bash
# The dev server, priced the way the shop is priced today.
#
#   ./serve.sh            # then, in another terminal: python seed_covers.py
#
# scripts/devserver.py ships with placeholder prices. A tutorial recorded
# against those shows a price nobody is charged, to every customer who watches
# it — so the tier prices are read from the shop's own public price list at
# the moment the server starts, and handed to it.
#
# If the shop cannot be reached, or answers with something that is not a
# confirmed price list, this STOPS rather than falling back to the
# placeholders: a recording with the wrong price on screen is worse than no
# recording, and it is not a mistake anybody notices afterwards.
#
# (The first version of this file said the same thing and did the opposite: a
# failure inside `eval "$(…)"` is not a failure of the `eval`, so `set -e`
# never saw it and the server came up on the placeholders. Hence the explicit
# checks below, and the count at the end.)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE/../../backend"

SHOP="${TUT_SHOP:-https://rspixel.uz}"
PY=".venv/bin/python"

LIST="$(curl -fsS -m 20 "$SHOP/api/v1/prices")" || {
  echo "serve.sh: could not read the price list from $SHOP — not starting on placeholder prices" >&2
  exit 1
}

# One "sheets minor currency" line per tier, or nothing at all.
TIERS="$(printf '%s' "$LIST" | "$PY" -c '
import json, sys
p = json.load(sys.stdin)
if not p.get("confirmed"):
    sys.exit("the shop says its prices are not confirmed")
for sheets, minor in sorted(p["prices"].items(), key=lambda kv: int(kv[0])):
    print(int(sheets), int(minor), p["currency"])
')" || {
  echo "serve.sh: $SHOP did not answer with a confirmed price list — not starting on placeholder prices" >&2
  exit 1
}

count=0
while read -r sheets minor currency; do
  [ -n "$sheets" ] || continue
  export "PRICE_MINOR_${sheets}=${minor}"
  printf '  %3s sheets  %9s %s\n' "$sheets" "$((minor / 100))" "$currency" >&2
  count=$((count + 1))
done <<< "$TIERS"

if [ "$count" -lt 1 ]; then
  echo "serve.sh: the price list from $SHOP had no tiers in it — not starting on placeholder prices" >&2
  exit 1
fi
echo "$count prices taken from $SHOP" >&2

# A database of its own, empty every time.
#
# The dev server keeps its database in backend/dev.db from one run to the
# next. Filming on that would do two things nobody asked for. It would show
# whatever was already in there — a cover design somebody added while testing
# is in the gallery, and the gallery is supposed to be the shop's. And it
# would leave nineteen cover designs behind, whose pictures (kept in memory)
# are gone by the next start: every later run of the browser checks would
# meet a cover step it was not written for.
mkdir -p "$HERE/cache"
rm -f "$HERE/cache/server.db"
export DATABASE_URL="sqlite+aiosqlite:///$HERE/cache/server.db"

exec "$PY" scripts/devserver.py
