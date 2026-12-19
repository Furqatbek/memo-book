# Deployment guide — RS Pixel on a single VPS

Complete walkthrough, from an empty server to taking orders. Everything is
self-hosted on your own VPS — including the photo/PDF storage (MinIO, an
S3-compatible server whose bytes live in a local volume on your disk). No
external cloud services, no per-GB storage bills.

The compose/Caddy/env files themselves live in [`../deploy/`](../deploy/)
with a quick reference in [`../deploy/README.md`](../deploy/README.md);
this document is the full step-by-step.

## What ends up running

| Container | Purpose |
|---|---|
| `caddy` | HTTPS (automatic Let's Encrypt), routes the three hostnames |
| `api` | FastAPI: the API **and** the whole frontend (site at `/`, editor at `/editor`) |
| `worker` | RQ workers: photo ingest, previews, print-PDF rendering |
| `outbox` | Delivers Telegram notifications with retry/backoff |
| `lifecycle` | Daily: 30-day draft expiry + reminder queue |
| `postgres` | Database (volume `pg_data`) |
| `redis` | Job queue (volume `redis_data`) |
| `minio` | File storage (volume `minio_data`) |

## Step 0 — What you need

- A VPS: 2 vCPU / 4 GB RAM / 40 GB disk is comfortable. Ubuntu 22.04+.
- A domain you control.
- A Telegram bot (free): talk to [@BotFather](https://t.me/BotFather) →
  `/newbot` → keep the token. Add the bot to a private group (or use your
  own chat) and get the chat id (e.g. via @userinfobot or
  `getUpdates`). Orders will arrive there.

## Step 1 — DNS (before anything else)

Create **A records → your VPS IP**. Caddy requests TLS certificates on
first boot, so these must resolve *before* you start the stack:

| Record | Purpose |
|---|---|
| `rspixel.uz` | The product: site, editor, API — one origin |
| `api.rspixel.uz` | Same backend, stable name for external editors |
| `storage.rspixel.uz` | MinIO — browsers upload photos directly here, by signed POST |
| `www.rspixel.uz` | Optional; redirects to the root |

## Step 2 — Server preparation

```bash
ssh root@YOUR_VPS_IP

# Docker + compose plugin
curl -fsSL https://get.docker.com | sh

# Firewall: SSH + web only
ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp && ufw enable
```

## Step 3 — Configure

**Shortcut:** steps 3 and 4 collapse into one command that installs
Docker, clones the repo, generates every secret, and starts the stack
(safe to re-run later — that's also how you deploy updates):

```bash
curl -fsSL https://raw.githubusercontent.com/Furqatbek/memo-book/claude/memo-book-project-duulu7/deploy/bootstrap.sh \
    | bash -s -- rspixel.uz
```

The curl is only needed the FIRST time (it fetches the script before the
repo exists on the server). For every later deploy, run the local copy —
same effect, and immune to raw.githubusercontent.com rate limits (429):

```bash
bash /opt/memo-book/deploy/bootstrap.sh rspixel.uz
```

Afterwards edit `/opt/memo-book/deploy/.env` for Telegram credentials and
real prices, then `docker compose -f docker-compose.prod.yml up -d`.
The manual route:

```bash
git clone https://github.com/Furqatbek/memo-book.git
cd memo-book/deploy
cp .env.prod.example .env
nano .env
```

Fill in (generate secrets with `openssl rand -hex 32`):

- `DOMAIN` — your domain
- `POSTGRES_PASSWORD` — and the same value inside `DATABASE_URL`
- `MINIO_ROOT_PASSWORD` — and the same value in `S3_SECRET_KEY`
- `S3_PUBLIC_URL` / `STORAGE_CORS_ORIGINS` — replace `rspixel.uz` if you
  ever deploy under a different domain
- `DEV_PAYMENT_SECRET` — strong and private; whoever holds it can mark
  orders paid (see Step 6)
- `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` — from Step 0
- `PRICE_MINOR_*` — your real prices, in tiyin (1 soʼm = 100 tiyin)
- `SPINE_MM_*` — the printer's real spine widths
  (see [`printer-questions.md`](printer-questions.md); the defaults are
  placeholders and **must not** be used for a real cover)

## Step 4 — Start

```bash
docker compose -f docker-compose.prod.yml up -d --build
```

First boot: builds the image, gets TLS certificates, runs the database
migrations, creates the storage bucket. Then verify:

```bash
curl https://rspixel.uz/health     # {"status":"ok"}
curl https://rspixel.uz/ready      # 200 with db/redis/storage checks
```

Open `https://rspixel.uz` — the site; every "Create your book" button
opens the editor at `/editor/`. Make a full test order: create a book,
upload phone photos (include one iPhone HEIC), auto-fill, preview, check
out.

## Step 5 — How a paid order reaches you (the print handoff)

**One-time setup — create the Telegram bot (5 minutes):**

1. In Telegram, open **@BotFather** → `/newbot` → pick a name and a
   username. Copy the token into `.env` as `TELEGRAM_BOT_TOKEN`.
2. Send your new bot any message (or add it to your operators group and
   write something there — for a group, also give it permission to read
   messages, or just mention it).
3. Find the chat id and verify the wiring:

   ```bash
   docker compose -f docker-compose.prod.yml exec api \
       python scripts/telegram_check.py
   ```

   With `TELEGRAM_CHAT_ID` still empty it prints the chat ids the bot can
   see — put the right one in `.env`, `docker compose -f
   docker-compose.prod.yml up -d`, and run the check again. A test message
   in Telegram means order notifications will arrive.

After that, nothing manual happens between payment and print files:

1. Payment confirmation arrives (webhook) → order becomes **paid**.
2. The render worker builds the two print files: `interior.pdf` (all
   pages, 300 dpi, 3 mm bleed) and `cover.pdf` (one hardcover wrap sheet —
   back, spine, front, with turn-in margins).
3. A Telegram message arrives in your group: order reference, customer
   name + phone, page count, amount, and **7-day download links** for both
   PDFs. Download, print, ship.

As the order physically progresses, update its status (the customer sees
it on the public tracking page):

```bash
docker compose -f docker-compose.prod.yml exec api \
    python scripts/order_status.py UB-7K3M2 sent_to_production
# later: shipped, then: delivered
# customer declined / never paid: cancelled  (only before sent_to_production;
# also unlocks their book so they can keep editing or re-order)
```

If Telegram credentials are missing or wrong, deliveries retry with
backoff — fix `.env`, restart (`up -d`), and queued notifications go out.

### Optional: moving orders from Telegram

The status commands above have a shortcut. Switch on inbound control and
each print notification arrives with buttons — **Sent to printer**,
**Shipped**, **Delivered**, **Cancel order** — and `/orders` lists whatever
is still open, each with its own buttons, for orders that have scrolled
away. Presses go through the same state machine and write the same audit
rows as the console, so the bot can only offer what the order can legally
do next.

**It is off until you switch it on, and it takes two things: a secret, and
a linked account.** A Telegram chat is not an authenticated surface — it is
why the attention alerts carry no customer details — and this chat already
holds 7-day links to every print file. Being able to read it must not mean
being able to cancel someone's order.

```bash
# 1. a secret for the webhook, so guessing the URL is not enough
openssl rand -hex 32          # -> TELEGRAM_WEBHOOK_SECRET in .env

# 2. restart, then tell Telegram where to deliver
docker compose -f docker-compose.prod.yml up -d
docker compose -f docker-compose.prod.yml exec api \
    python scripts/telegram_check.py --set-webhook https://YOURDOMAIN
```

**3. Link your account, in the console.** Open **Telegram** in the admin
console, press **Link a Telegram account**, and send the bot `/link` with
the code it shows. The code lasts a day and works once.

That third step is the whole point: the code is only visible to someone
signed into the console, so redeeming it proves both that you are the
operator and that you control that Telegram account. A code the bot handed
out would be visible to everyone in the chat.

Adding a second person — your printer, an assistant — is the same three
seconds, and **Remove** in that list takes an account away again. No SSH, no
restart, and the whole thing works from a phone.

Until an account is linked nobody can move anything: the buttons appear and
every press answers with instructions. Check the Telegram end with
`--webhook-info`; `--delete-webhook` switches it off there, and clearing
`TELEGRAM_WEBHOOK_SECRET` switches it off here — the route then answers 404,
exactly as if it had never existed.

`TELEGRAM_CONTROL_USER_IDS` still works and is now a **break-glass path**:
an id there can act without being linked, for when the console is
unreachable or the last linked account was removed by accident. It cannot be
revoked from the console, so normally leave it empty.

Customer names and phone numbers are **not** added to the chat by any of
this: `/orders` lists references, statuses and amounts. The print
notification still carries contact details, because that is the job sheet
the printer needs.

## Step 6 — Payments during the pilot (card transfer, trust-first)

Until a real acquirer (Payme/Click/Uzum) is integrated, payment is a card
transfer and the flow does **not** wait for it. In `.env`:

```
PAY_CARD_NUMBER=8600 xxxx xxxx xxxx
PAY_CARD_HOLDER=FIRSTNAME LASTNAME
AUTO_CONFIRM_ORDERS=true
```

The flow:

1. The customer checks out. The order confirms immediately: print PDFs
   render and the Telegram notification reaches your printer chat within
   a minute — no simulate button, no waiting.
2. The order page shows your card (bank-card design, copy button, the
   exact amount) with a highlighted note asking the customer to transfer
   now. The card stays visible until you send the order to production.
3. **You are the payment gate.** Before printing, match the incoming
   transfer in your bank app against the order:

   ```bash
   docker compose -f docker-compose.prod.yml exec api \
       python scripts/confirm_payment.py --list
   # UB-7K3M2  rendered   299,000 UZS  07.08 14:12  Aziza R, +99890...
   ```

   Amount + timing + the customer's phone from checkout are enough to
   match; call them if unsure. Money arrived → proceed as usual:

   ```bash
   docker compose -f docker-compose.prod.yml exec api \
       python scripts/order_status.py UB-7K3M2 sent_to_production
   ```

   No transfer after a reasonable wait → don't print, call the customer.

When a real acquirer is integrated: set `AUTO_CONFIRM_ORDERS=false` and
`DEV_PAYMENTS_ENABLED=false`, clear `PAY_CARD_NUMBER` — checkout then
waits for the acquirer's webhook again.

### Optional: Riki Pay — a card transfer that confirms itself

Riki Pay is a small service that watches the bank's "money received"
messages for one card and tells this server which order a transfer was for.
The customer still transfers to a card, exactly as above. What changes:

- the order page shows the card **Riki Pay** names, an **exact amount** — it
  can be a soʼm or two above the price, because the amount is how Riki Pay
  tells two customers apart — and a **time limit**;
- under the card there is one more button, **Open the Riki Pay page**. It
  opens Riki Pay's own page for the same payment — in a new tab where the
  browser has tabs — for a customer who would rather pay from there. The
  card and the amount on your page stay the main way; the line under the
  button says it is the same payment and is to be paid once;
- when the money arrives the order page says so by itself, the console shows
  "✓ Riki Pay confirmed the transfer" and the Telegram chat gets "✅ Transfer
  received". You do not open the bank app for that order. With
  `AUTO_CONFIRM_ORDERS=false` this is also what starts the book;
- whenever Riki Pay has nothing to show — it is down, it refuses, it answers
  in a form nobody expected — the customer sees your plain card and you
  confirm by hand, as in the steps above. It can only add to what you have.

It is **off** until both `RIKIPAY_SHOP_ID` and `RIKIPAY_SHOP_KEY` are set.

**Three things to know before you connect it.**

1. Riki Pay reads the bank's messages by signing in to the **card owner's
   Telegram account**. Whoever runs Riki Pay can then read that account. Use
   a Telegram account and a card kept for the shop, not your personal ones.
2. Riki Pay matches by **amount**. A transfer of exactly that amount to that
   card inside the time limit confirms the order, whoever sent it. So if you
   can, keep the plain card (`PAY_CARD_NUMBER`) a *different* card from the
   one Riki Pay watches: a plain transfer to the same card can be taken for
   another customer's payment.
3. This connection was written from Riki Pay's description of itself and
   tested against a stand-in built from that description — **not against
   the real service**. Do the trial below before any customer sees it.

**The trial.** No real customer is affected by it.

1. Ask Riki Pay for a **test shop**. You get a shop id (a number) and a shop
   key (a secret).
2. In Riki Pay's panel set the callback address (`complete_url`) to
   `https://<your-domain>/api/v1/payments/rikipay/webhook`.
3. In `deploy/.env` — typed on the server; never sent in a chat, never
   committed:

   ```
   RIKIPAY_SHOP_ID=<the number>
   RIKIPAY_SHOP_KEY=<the key>
   RIKIPAY_TEST_PHONES=+998 90 000 00 00
   ```

   The phone is your own. Leave `RIKIPAY_LIVE` out. Then
   `docker compose -f docker-compose.prod.yml up -d --build`.
4. Place an order **with that phone number**. Its order page should show
   "Transfer exactly …", the test shop's card, a clock and the button "Open
   the Riki Pay page". An order from any other number still shows your plain
   card. Tap the button: Riki Pay's page should open, with the same card
   and the same amount.
5. Confirm the payment in Riki Pay's panel — a test shop can do that with no
   money moving. Within a few seconds the order page says "We have received
   your transfer", and the console and the Telegram chat say the same.
6. Open a second order and let its time run out. The page should offer
   "Show the payment details again", and the order itself must be untouched.

If step 4 shows your plain card instead, the console's attention panel says
why, and so does the log:

```bash
docker compose -f docker-compose.prod.yml logs api | grep rikipay
```

`rikipay.created` lists the fields Riki Pay's answer really had;
`rikipay.create_failed` and `rikipay.callback_refused` give the reason in
words.

**If the button "Open the Riki Pay page" is missing** while the card and the
amount are there, the link Riki Pay sent was not passed on. The order page
shows that link only when it leads to the very address Riki Pay's API is on
(`RIKIPAY_API_URL` — the same `https`, the same host, the same port), so
that the button can never open some other site under Riki Pay's name. The
log line `rikipay.pay_url_refused` says what was wrong (`why` — for
instance "another host than RIKIPAY_API_URL") and which host the link
pointed at; in `rikipay.created`, `pay_page` is `true` when a link was
passed on. If Riki Pay serves its page from another address than its API,
that is a small change here — say what the log line said.

After paying on Riki Pay's page the customer is sent back to their order
page. Riki Pay is told that address — `<PUBLIC_BASE_URL>/editor/#order` —
with every request, so `PUBLIC_BASE_URL` has to be set (it already is if
reminders work). Without it the button still works; the customer simply
closes Riki Pay's tab and finds the order page where they left it.

Four things were guessed, and the trial is what settles them:

- the form of the card in the answer — a number, or a small object holding
  one. Both are read;
- the unit of the time limit. Seconds are assumed; a limit under two
  minutes is not believed, and then no clock is shown;
- whether Riki Pay sends a `cancel` when the time runs out. The page copes
  either way: it counts the time down itself;
- what Riki Pay's own page does when the payment is done. It is given the
  order page's address to return to (`return_url`); whether it uses it, and
  whether it adds anything to it, is not written down. The order page opens
  either way.

**Going live.** Put the real shop's id and key in `deploy/.env`, set its
callback address in the panel the same way, add `RIKIPAY_LIVE=true`, and
redeploy. Every order priced in whole soʼm is then offered it, and
`RIKIPAY_TEST_PHONES` no longer matters. Keep `PAY_CARD_NUMBER` set: it is
what a customer sees whenever Riki Pay cannot be used.

**Switching it off.** Remove `RIKIPAY_SHOP_ID` and `RIKIPAY_SHOP_KEY` and
redeploy. Orders go back to the plain card. A transfer somebody had already
made to a Riki Pay request is confirmed by hand like any other.

## Step 7 — Point the public site here

The GitHub Pages copy (`furqatbek.github.io/memo-book`) is now optional:

- **Simplest:** use `https://rspixel.uz` as the only address.
- To keep Pages as a mirror whose editor talks to your VPS: set
  `apiBase: 'https://api.rspixel.uz'` in `editor/config.js`, commit,
  push (the Pages workflow redeploys automatically).

## Day-2 operations

```bash
cd memo-book/deploy
docker compose -f docker-compose.prod.yml ps                  # health
docker compose -f docker-compose.prod.yml logs -f api worker  # logs
git pull && docker compose -f docker-compose.prod.yml up -d --build   # update
docker compose -f docker-compose.prod.yml up -d --scale worker=3      # more render throughput
```

### Backups

Two things are irreplaceable: the database (orders, books, the audit trail
of who paid what) and the object store (customers' photos and the print
PDFs). Both are backed up nightly, encrypted, to somewhere that is **not
this VPS** — a backup that lives on the machine it is protecting only
survives a bad deploy, not a dead server or a lost provider account.

Pick a destination and put it in `deploy/.env`:

```bash
# Any S3-compatible bucket — Backblaze B2, Wasabi, Hetzner, AWS:
RESTIC_REPOSITORY=s3:https://s3.eu-central-003.backblazeb2.com/my-bucket/rspixel
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...

# …or another machine you can ssh into with a key:
RESTIC_REPOSITORY=sftp:backup@other-host:/srv/rspixel

RESTIC_PASSWORD=a-long-random-string
```

Then:

```bash
deploy/install-backup.sh     # installs restic, the crontab, log rotation,
                             # runs one real backup and rehearses a restore
```

**Write `RESTIC_PASSWORD` down somewhere that is not this server.** Without
it the backups are unreadable — by you as well as by whoever steals them.

Day to day:

```bash
deploy/restore.sh --list        # what snapshots exist
deploy/restore.sh --drill       # rehearse a restore, change nothing
deploy/backup.sh --check        # verify the repository (also runs Sundays)
tail -f /var/log/memobook-backup.log
```

Restoring for real:

```bash
deploy/restore.sh --db      latest    # stops the writers, pg_restore, starts
deploy/restore.sh --objects latest    # stops minio, restores photos, starts
```

Run `--drill` after setting this up and once a quarter after that. Every way
this can be broken — wrong password, half-configured repository, a dump
nothing can read — looks exactly like success until the day you need it.
Restic deduplicates, so the second night's backup of a 20 GB photo store
costs megabytes, not 20 GB; failures are reported to the same Telegram chat
as orders, because a backup nobody is told has stopped is not a backup.

### What is still fake

```bash
cd backend && python scripts/launch_check.py
```

One command, one answer. It reads `deploy/.env`, the site's own HTML and the
shipped defaults, and lists everything standing between here and taking
money, with the fix next to each. Exit code 1 while anything blocks, so it
can gate a deploy script.

It does **not** check that the numbers are right — nothing can, since only
the printer knows the spine width and only you know the price. It checks that
somebody has been asked, which is the failure mode that actually happens.

The one item no program can verify is the physical test book. It stays on the
list until you print one, check the spine, the gutter and the trim, and then
`touch docs/.test-book-printed`.

### When an order gets stuck

A paid order can stop moving for reasons nobody chose: the render crashes,
the worker is killed mid-job, or the message carrying the print files to the
printer exhausts its retries. All three used to be silent. Now:

- you get a Telegram alert (order reference only — open the console for the
  rest);
- the console shows a panel above the orders list with everything stuck,
  **including messages that were never delivered** — which is the case a
  Telegram alert cannot report, because it is Telegram that is broken;
- a render that stops making progress is moved to `render_failed` by the
  watchdog within about five minutes, where it is retryable from the console.

The panel is hidden when there is nothing wrong. If you want to check
deliberately, hit Refresh on the orders list.

`RENDER_STALL_AFTER_S` (default 1800) is how long a render may run before the
watchdog assumes the worker died. It is a "certainly dead" threshold, not a
deadline — a render that turns out to be merely slow finishes normally and
puts itself back.

### Logs and reboots

Every long-running container is `restart: unless-stopped` and `bootstrap.sh`
enables Docker at boot, so the stack comes back on its own after a reboot or
an OOM kill. Container logs are capped at 10 MB × 3 files per service —
Docker's default is *unlimited*, and a full disk presents as everything
failing at once for reasons that look nothing like logging. `tests/
test_deploy_config.py` in the backend suite keeps both properties true.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Browser shows certificate error | DNS records missing/not propagated when Caddy started — fix DNS, `docker compose restart caddy` |
| `/ready` returns 503 | A dependency is down — `docker compose ps`, check the failing container's logs |
| Photo upload stalls at "Processing" | `worker` container down, or `storage.` hostname unreachable from the browser |
| Upload fails instantly in the browser | Storage CORS: the editor's origin must be listed in `STORAGE_CORS_ORIGINS` |
| Uploads fail right after a deploy, only in tabs that were already open | Expected. The upload is a signed POST policy now, not a PUT; a tab holding the old editor has no POST target to use. A reload fixes it — code is served `no-cache`, so there is nothing to clear |
| Every upload returns 403 `EntityTooLarge` | The size cap is now a condition in the signed policy, and MinIO is enforcing it. Check `MAX_UPLOAD_BYTES` against what the editor actually sends after it downscales |
| Order paid but no Telegram message | Wrong bot token/chat id — `docker compose logs outbox`; retries resume once fixed |
| Webhook returns 403 | `X-Dev-Signature` doesn't match `DEV_PAYMENT_SECRET` |
| Webhook returns 400 AMOUNT_MISMATCH | `amount_minor` differs from the order total |
