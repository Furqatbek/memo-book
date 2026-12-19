"""Riki Pay (A114): a card transfer that confirms itself.

Not an acquirer. The customer transfers to the shop owner's own card, exactly
as in the card-transfer pilot; Riki Pay reads the bank's "money received"
message and tells us which order it was for. It can only do that BY AMOUNT,
which decides everything about this integration:

* we ask Riki Pay for a payment and it answers with the card, a time limit
  and the amount to show — possibly a few soʼm above what we asked, so that
  two customers paying the same price are still told apart. The customer has
  to send exactly that;
* the answer also carries `pay_url`, a link to Riki Pay's own page for that
  payment. The order page shows the card and the amount itself and offers
  the link beside them — once `pay_page` has checked it is a link to Riki
  Pay and to nowhere else;
* when the money arrives Riki Pay POSTs a signed `paid` to our webhook, and
  retries after 3, 10, 30 and 60 seconds unless it gets a 200;
* when the time runs out, or somebody cancels the payment, it POSTs a signed
  `cancel`. That ends the request, not the order.

This file is the boundary: what goes over the wire, in Riki Pay's units
(whole soʼm) and field names. What an order does about it is
`app/services/rikipay.py`.

BUILT FROM A DESCRIPTION, NOT FROM A CONTRACT. The request and callback
fields and the signature come from the integration note Riki Pay gives a
shop owner and from its published OpenAPI document; the answers themselves
are untyped there. So everything read from an answer is read defensively,
and an answer that cannot be turned into "this card, this amount" is treated
as no answer at all: the customer gets the manual card, as before.
"""
import hashlib
import hmac
import re
from dataclasses import dataclass
from urllib.parse import urlsplit

import httpx
import structlog

from app.config import get_settings
from app.domain.errors import DomainError, ErrorCode
from app.payments.base import ParsedEvent

log = structlog.get_logger()

NAME = "rikipay"

# Riki Pay counts in whole soʼm; everything inside this system is tiyin.
MINOR_PER_SUM = 100

# The customer is looking at "getting the payment details…" for as long as
# this takes, so it is short: past it they get the manual card instead.
CREATE_TIMEOUT_S = 8.0
# Cancelling is a courtesy to Riki Pay's books and never holds anything up
# for long — an operator's click waits on this.
CANCEL_TIMEOUT_S = 5.0

# A national number is nine digits; "+998 90 123 45 67" and "90 123 45 67"
# are the same phone, and a tester will type either.
_NATIONAL_DIGITS = 9

# Tests put an `httpx.MockTransport` here. None is the real network.
_transport: httpx.AsyncBaseTransport | None = None


class RikiPayError(Exception):
    """Asking for a payment did not produce one we can show.

    `payment_id` is set when Riki Pay did create something before the answer
    turned out to be unusable — so the caller can cancel it rather than
    leave a live request nobody is looking at.
    """

    def __init__(self, message: str, payment_id: str | None = None):
        super().__init__(message)
        self.payment_id = payment_id


@dataclass(frozen=True)
class Created:
    payment_id: str
    amount_sum: int
    card_number: str
    card_holder: str | None
    expires_in_s: int | None
    # Riki Pay's own page for this payment, already checked (`pay_page`), or
    # None when the answer had no link a customer may be given.
    pay_url: str | None
    raw: dict


# ---------- configuration ----------

def shop_id() -> int | None:
    raw = (get_settings().rikipay_shop_id or "").strip()
    return int(raw) if raw.isdigit() else None


def configured() -> bool:
    """Both halves or nothing. A shop id without its key cannot sign, check
    or ask for anything, and must not look half switched on."""
    return shop_id() is not None and bool(
        (get_settings().rikipay_shop_key or "").strip())


def _digits(value) -> str:
    return re.sub(r"\D", "", str(value or ""))


def _same_phone(a: str, b: str) -> bool:
    a, b = _digits(a), _digits(b)
    if not a or not b:
        return False
    if a == b:
        return True
    return (len(a) >= _NATIONAL_DIGITS and len(b) >= _NATIONAL_DIGITS
            and a[-_NATIONAL_DIGITS:] == b[-_NATIONAL_DIGITS:])


def trial_phones() -> tuple[str, ...]:
    return tuple(p for p in (
        _digits(part) for part in
        (get_settings().rikipay_test_phones or "").split(",")) if p)


def offered_to(phone: str) -> bool:
    """Who is shown Riki Pay's details instead of the manual card.

    Everybody once it is live. Until then, only the listed test numbers —
    a test shop shows whatever card it has at Riki Pay, which during a trial
    is not the shop owner's, and a real customer must never be sent there.
    """
    if not configured():
        return False
    if get_settings().rikipay_live:
        return True
    return any(_same_phone(phone, listed) for listed in trial_phones())


def config_problem() -> tuple[str, str] | None:
    """(what is wrong, what to do) when the settings switch Riki Pay off in
    a way that looks like it should be on — or None."""
    settings = get_settings()
    has_id = bool((settings.rikipay_shop_id or "").strip())
    has_key = bool((settings.rikipay_shop_key or "").strip())
    if not has_id and not has_key:
        return None
    if not configured():
        return ("Riki Pay is half set up, so it is switched off",
                "RIKIPAY_SHOP_ID must be the shop's number and "
                "RIKIPAY_SHOP_KEY its key — both, in deploy/.env — then "
                "restart.")
    if not settings.rikipay_live and not trial_phones():
        return ("Riki Pay has its keys but is offered to nobody",
                "For a trial, put your own phone number in "
                "RIKIPAY_TEST_PHONES and order with it. To switch it on for "
                "every customer set RIKIPAY_LIVE=true — only with the real "
                "shop's id and key.")
    return None


# ---------- the signature ----------

def sign(key: str, shop, payment_id, order_id, amount, status) -> str:
    """HMAC-SHA256 over `shop_id:payment_id:order_id:amount:status`, hex.

    An absent order id is the empty string, by Riki Pay's own rule.
    """
    text = f"{shop}:{payment_id}:{order_id}:{amount}:{status}"
    return hmac.new(key.encode("utf-8"), text.encode("utf-8"),
                    hashlib.sha256).hexdigest()


@dataclass(frozen=True)
class _Signed:
    shop: str
    payment_id: str
    order_id: str
    amount: str
    status: str


def _token(value, what: str, *, allow_empty: bool = False) -> str:
    """A signed field exactly as it has to appear in the signed text.

    Integers and strings only. A float amount would be signed by the sender
    as "50000" or "50000.0" depending on its language, and guessing which
    is how a signature check turns into a coin toss — so it is refused.
    """
    if value is None and allow_empty:
        return ""
    if isinstance(value, bool) or not isinstance(value, (int, str)):
        raise ValueError(f"{what} is neither a whole number nor text")
    text = str(value)
    if not text and not allow_empty:
        raise ValueError(f"{what} is empty")
    return text


def _signed_fields(body: dict) -> _Signed:
    amount = _token(body.get("amount"), "amount")
    if not amount.isdigit():
        raise ValueError("amount is not a whole number of soʼm")
    return _Signed(
        shop=_token(body.get("shop_id"), "shop_id"),
        payment_id=_token(body.get("payment_id"), "payment_id"),
        order_id=_token(body.get("order_id"), "order_id", allow_empty=True),
        amount=amount,
        status=_token(body.get("status"), "status"),
    )


class RikiPayProvider:
    name = NAME

    def verify_webhook(self, headers: dict[str, str], body: dict) -> bool:
        """Is this really Riki Pay, speaking for OUR shop?

        Logged when it fails, without the signature or the key: a callback
        refused for a reason nobody can see would look, from the shop's
        side, exactly like Riki Pay not working.
        """
        key = (get_settings().rikipay_shop_key or "").strip()
        ours = shop_id()
        provided = body.get("sign")
        if ours is None or not key:
            return False
        if not isinstance(provided, str) or not provided.strip():
            log.warning("rikipay.callback_refused", reason="no signature")
            return False
        try:
            fields = _signed_fields(body)
        except ValueError as exc:
            log.warning("rikipay.callback_refused", reason=str(exc))
            return False
        if fields.shop != str(ours):
            log.warning("rikipay.callback_refused", reason="another shop",
                        payment_id=fields.payment_id)
            return False
        expected = sign(key, fields.shop, fields.payment_id, fields.order_id,
                        fields.amount, fields.status)
        # Compared as bytes: `compare_digest` RAISES on text that is not
        # plain ASCII, and a stranger's garbage has to be a refusal, not a
        # crash.
        if not hmac.compare_digest(
                expected.encode("ascii"),
                provided.strip().lower().encode("utf-8")):
            log.warning("rikipay.callback_refused", reason="bad signature",
                        payment_id=fields.payment_id, order=fields.order_id)
            return False
        return True

    def parse_event(self, body: dict) -> ParsedEvent:
        try:
            fields = _signed_fields(body)
        except ValueError as exc:
            raise DomainError(ErrorCode.VALIDATION_ERROR, str(exc)) from exc
        # The signature was checked over the reference exactly as sent; it
        # is LOOKED UP the way every other door in this system writes one.
        ref = fields.order_id.strip().upper()
        if fields.status == "paid":
            return ParsedEvent(
                event_id=fields.payment_id, method="pay", human_ref=ref,
                amount_minor=int(fields.amount) * MINOR_PER_SUM,
                raw=kept(body))
        if fields.status == "cancel":
            return ParsedEvent(event_id=fields.payment_id, method="cancel",
                               human_ref=ref, amount_minor=None,
                               raw=kept(body))
        raise DomainError(ErrorCode.VALIDATION_ERROR,
                          f"unsupported status {fields.status!r}")

    def build_checkout_payload(self, order) -> dict:
        # Nothing to hand the checkout page: a Riki Pay request is opened
        # from the ORDER page, when the customer is looking at it, because
        # it starts a clock.
        return {"provider": self.name, "human_ref": order.human_ref}

    async def settle(self, session, order, event: ParsedEvent,
                     duplicate: bool) -> dict:
        """A Riki Pay payment is a request made against an order, not the
        order itself — so what `paid` and `cancel` mean is decided there."""
        from app.services import rikipay as service

        return await service.settle(session, order, event, duplicate)


# ---------- requests ----------

def _client(timeout_s: float) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        base_url=get_settings().rikipay_api_url.rstrip("/"),
        timeout=timeout_s, transport=_transport)


def _without_key(text: str) -> str:
    """An error answer may quote the request back, and the request carries
    the shop key. Nothing that came from Riki Pay is logged or stored until
    the key has been taken out of it."""
    key = (get_settings().rikipay_shop_key or "").strip()
    return text.replace(key, "***") if key else text


# Never kept in what is stored of an answer, whoever sent them. The key is
# the key. The link to Riki Pay's own payment page is kept in ONE place, its
# own column, and only after `pay_page` has checked it — a stored URL is a
# URL somebody opens, so the one that arrived unchecked is not stored at all.
_NOT_KEPT = frozenset({"shop_key", "pay_url"})


def kept(value):
    """What may be stored or logged out of something Riki Pay sent.

    The answers are untyped, so there is no promise that one of them does
    not quote the request back — and the request carries the shop key. The
    key is taken out by NAME and by VALUE, at every depth, before anything
    reaches a table or a log line.
    """
    key = (get_settings().rikipay_shop_key or "").strip()

    def clean(item):
        if isinstance(item, dict):
            return {name: clean(inner) for name, inner in item.items()
                    if name not in _NOT_KEPT}
        if isinstance(item, list):
            return [clean(inner) for inner in item]
        if isinstance(item, str) and key and key in item:
            return item.replace(key, "***")
        return item

    return clean(value)


def _whole(value) -> int | None:
    """A whole number out of an untyped answer: 50001, 50001.0 or "50001".

    Only for ANSWERS, which are not signed. A callback's amount is part of
    the signed text and is held to a stricter rule (`_token`).
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, str) and re.fullmatch(r"\d{1,12}(\.0+)?",
                                               value.strip()):
        return int(value.strip().split(".")[0])
    return None


def _credentials() -> dict:
    return {"shop_id": shop_id(),
            "shop_key": (get_settings().rikipay_shop_key or "").strip()}


# ---------- the link to Riki Pay's own page ----------

# What Riki Pay's API allows for a URL it is sent (`return_url`), taken as
# the limit for one it sends back too.
URL_MAX = 500
# The characters a URL is made of (RFC 3986) and nothing else: no spaces,
# quotes, angle brackets or backslashes — the things that turn a link into
# something other than a link once it is put on a page.
_URL_CHARS = re.compile(r"[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+")
_DEFAULT_PORT = {"https": 443, "http": 80}


def _origin(url: str) -> tuple[str, str, int] | None:
    """(scheme, host, port) of an absolute http(s) URL, or None."""
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    if scheme not in _DEFAULT_PORT or not parts.hostname:
        return None
    return scheme, parts.hostname.lower(), port or _DEFAULT_PORT[scheme]


def _link_or_why_not(value) -> tuple[str | None, str | None]:
    """(the link, None) — or (None, what is wrong with it), in words short
    enough for a log line and with nothing of the link itself in them."""
    if not isinstance(value, str):
        return None, "not text"
    url = value.strip()
    if not url:
        return None, "empty"
    if len(url) > URL_MAX:
        return None, "too long"
    if not _URL_CHARS.fullmatch(url):
        return None, "characters no URL has"
    try:
        netloc = urlsplit(url).netloc
    except ValueError:
        # A stray "[" is enough for that. Refused like any other: nothing a
        # link can be is allowed to cost the request.
        return None, "not a URL"
    if "@" in netloc:
        return None, "a user@ part"
    ours = _origin(get_settings().rikipay_api_url)
    if ours is None:
        return None, "RIKIPAY_API_URL is not an http(s) URL"
    theirs = _origin(url)
    if theirs is None:
        return None, "not an http(s) URL"
    for part, mine, its in zip(("scheme", "host", "port"), ours, theirs):
        if mine != its:
            return None, f"another {part} than RIKIPAY_API_URL"
    return url, None


def pay_page(value) -> str | None:
    """Riki Pay's own page for a payment, if it is a link a customer may be
    given — otherwise None, and the order page simply shows no link.

    The value arrives in an untyped answer and ends up as something a
    customer taps, so it is held to one rule that needs no list to keep up
    to date: it must lead to THE SAME PLACE THE ANSWER CAME FROM. Same
    scheme, same host, same port as `RIKIPAY_API_URL` — which is https on
    the live server — and no `user@` part, which is how a link is made to
    read as one site and open another. Riki Pay serves its payment page
    from the address its API is on (`/pay/{payment_id}` in its OpenAPI
    document); a link to anywhere else is not that page.
    """
    return _link_or_why_not(value)[0]


def _host_of(value) -> str | None:
    """For a log line about a link that was refused: where it pointed, and
    nothing else of it — a payment link is the payment's address."""
    if not isinstance(value, str):
        return None
    try:
        return (urlsplit(value.strip()).hostname or "")[:120] or None
    except ValueError:
        return None


def _read_card(data: dict) -> tuple[str, str | None]:
    """The card to pay to. The note says the answer has a `card`; whether
    that is the number or a little object with the number in it is not
    written down anywhere, so both are read."""
    card = data.get("card")
    number = holder = None
    if isinstance(card, dict):
        number = card.get("number") or card.get("card") or card.get("pan")
        holder = card.get("holder") or card.get("name")
    elif isinstance(card, (str, int)) and not isinstance(card, bool):
        number = card
    holder = holder or data.get("card_holder") or data.get("holder")
    digits = _digits(number)
    # 16 for every Humo and Uzcard there is; the ISO range, to be forgiving.
    if not 12 <= len(digits) <= 19:
        raise ValueError("no card number in the answer")
    holder = str(holder).strip()[:120] if isinstance(holder, str) else ""
    return digits, holder or None


def _read_created(data: dict) -> Created:
    payment_id = data.get("payment_id")
    if isinstance(payment_id, int) and not isinstance(payment_id, bool):
        payment_id = str(payment_id)
    if not isinstance(payment_id, str) or not payment_id.strip():
        raise RikiPayError("Riki Pay's answer has no payment_id")
    payment_id = payment_id.strip()
    if len(payment_id) > 128:
        raise RikiPayError("Riki Pay's payment_id is too long to be one")

    amount = _whole(data.get("amount"))
    if amount is None or amount <= 0:
        raise RikiPayError("Riki Pay's answer has no whole amount",
                           payment_id=payment_id)
    try:
        number, holder = _read_card(data)
    except ValueError as exc:
        raise RikiPayError(f"Riki Pay's answer is unusable: {exc}",
                           payment_id=payment_id) from exc

    expires = _whole(data.get("expires_in"))
    if expires is not None and expires <= 0:
        expires = None      # no clock is shown; the request stays open

    link, why_not = _link_or_why_not(data.get("pay_url"))
    if link is None and data.get("pay_url") not in (None, ""):
        # The card and the amount are still good, so the request is too: the
        # page shows them and no link. Said here — what was wrong with it
        # and where it pointed, never the link — because a button that does
        # not appear would otherwise have no reason anybody could find.
        log.warning("rikipay.pay_url_refused", payment_id=payment_id,
                    why=why_not, host=_host_of(data.get("pay_url")))
    return Created(payment_id=payment_id, amount_sum=amount,
                   card_number=number, card_holder=holder,
                   expires_in_s=expires, pay_url=link, raw=kept(data))


async def create_payment(amount_sum: int, order_ref: str,
                         return_url: str | None = None) -> Created:
    """Ask Riki Pay to expect `amount_sum` soʼm for `order_ref`.

    `return_url` is where Riki Pay's own page sends the customer back to. It
    is left out rather than sent empty, over-long or not a whole http(s)
    address: the field is optional there, a request refused over a courtesy
    would cost the customer the whole of Riki Pay, and half an address
    (`PUBLIC_BASE_URL` typed without its `https://`) would send somebody who
    has just paid to a page that does not exist.

    Raises RikiPayError for every way this can fail to produce a card and an
    amount — no network, a refusal, an answer in a shape nobody promised.
    """
    body = {**_credentials(), "amount": amount_sum, "order_id": order_ref}
    if (return_url and len(return_url) <= URL_MAX
            and _origin(return_url) is not None):
        body["return_url"] = return_url
    try:
        async with _client(CREATE_TIMEOUT_S) as client:
            resp = await client.post("/payment/create", json=body)
    except httpx.HTTPError as exc:
        raise RikiPayError(
            f"no answer from Riki Pay ({type(exc).__name__})") from exc
    if resp.status_code != 200:
        raise RikiPayError(f"Riki Pay answered {resp.status_code}: "
                           f"{_without_key(resp.text)[:200]}")
    try:
        data = resp.json()
    except ValueError as exc:
        raise RikiPayError("Riki Pay's answer was not JSON") from exc
    if not isinstance(data, dict):
        raise RikiPayError("Riki Pay's answer was not a JSON object")
    return _read_created(data)


async def cancel_payment(payment_id: str) -> bool:
    """Tell Riki Pay a request is finished with. Best effort, by design: it
    is tidying their books, and nothing on our side waits for the answer or
    changes because of it. Never raises."""
    if not configured():
        return False
    try:
        async with _client(CANCEL_TIMEOUT_S) as client:
            resp = await client.post(
                "/payment/cancel",
                json={**_credentials(), "payment_id": payment_id})
    except httpx.HTTPError as exc:
        log.warning("rikipay.cancel_unanswered", payment_id=payment_id,
                    error=type(exc).__name__)
        return False
    if resp.status_code != 200:
        # Already paid, already expired, never existed — all fine, and all
        # of them answer something other than 200.
        log.info("rikipay.cancel_declined", payment_id=payment_id,
                 status=resp.status_code)
        return False
    return True
