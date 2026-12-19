"""A114: Riki Pay — a card transfer that confirms itself.

Riki Pay is not an acquirer. The customer still transfers to the shop
owner's card; Riki Pay reads the bank's message and tells us which order the
money was for, which it can only know BY AMOUNT. Everything here follows
from that: a payment is a request (a card, an exact amount, a time limit),
an order can have any number of them, and the one thing that may move an
order is a signed "paid" for an order that was still waiting.

NOTHING IN THIS FILE TALKS TO RIKI PAY. `FakeRikiPay` stands in for it, and
it was written from the same description the integration was: the note
Riki Pay gives a shop owner, and its published OpenAPI document. So these
tests prove the code does what that description says. They cannot prove the
description is how the real service behaves — only a test shop can, and the
places where the description is silent (the shape of `card`, the unit of
`expires_in`) are tested as "read every plausible shape, refuse the rest".

The two tests to read first:

* `test_a_cancel_from_riki_pay_never_cancels_the_order` — the generic
  webhook path treats a provider's cancel as the order being called off.
  Here a cancel is what happens to every customer who takes longer than the
  time limit.
* `test_a_retry_finishes_what_the_first_delivery_did_not` — "we have seen
  this event before" is not a reason to do nothing.
"""
import asyncio
import hashlib
import hmac
import json
import sys
import uuid
from datetime import UTC, datetime, timedelta

import httpx
import pytest
import structlog
from sqlalchemy import select

from app.config import get_settings
from app.models.order import Order, OrderEvent
from app.models.outbox import OutboxMessage
from app.models.payment import PaymentAttempt, PaymentEvent, PdfArtifact
from app.payments import rikipay as wire
from app.rate_limit import limiter
from app.services import rikipay as svc
from app.services.orders import cancel_order
from tests.api.conftest import ADMIN_TOKEN
from tests.api.test_checkout import CUSTOMER, do_checkout, ready_book

KEY = "test-shop-key-7f3a9c1e5b"
SHOP = 7
PHONE = CUSTOMER["phone"]                 # "+998 90 123-45-67"
PRICE = 29_900_000                        # tiyin: the 16-page book
PRICE_SUM = PRICE // 100
CARD = "8600 1111 2222 3333"
CARD_DIGITS = "8600111122223333"
AUTH = {"X-Admin-Token": ADMIN_TOKEN}
WEBHOOK = "/api/v1/payments/rikipay/webhook"


class FakeRikiPay:
    """What stands in for pay.icefr.uz: records what it was sent, answers as
    told. Built from the integration note, not from the real service."""

    def __init__(self):
        self.requests: list[tuple[str, dict]] = []
        self.next_id = 1000
        self.bump = 0                    # soʼm added to tell payments apart
        self.expires_in = 900
        self.card = CARD
        self.extra: dict = {}            # more fields in the create answer
        self.create_answer = None        # body -> httpx.Response, to override
        self.cancel_status = 200
        self.down = False
        self.delay = 0.0

    async def handler(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        self.requests.append((request.url.path, body))
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.down:
            raise httpx.ConnectError("no route to host", request=request)
        if request.url.path == "/payment/create":
            if self.create_answer is not None:
                return self.create_answer(body)
            self.next_id += 1
            return httpx.Response(200, json={
                "payment_id": self.next_id,
                "amount": body["amount"] + self.bump,
                "card": self.card,
                "expires_in": self.expires_in,
                "pay_url": f"https://riki.test/pay/{self.next_id}",
                **self.extra,
            })
        if request.url.path == "/payment/cancel":
            return httpx.Response(self.cancel_status, json={"ok": True})
        return httpx.Response(404, json={"detail": "Not Found"})

    @property
    def created(self) -> list[dict]:
        return [b for path, b in self.requests if path == "/payment/create"]

    @property
    def cancelled(self) -> list[str]:
        return [str(b["payment_id"]) for path, b in self.requests
                if path == "/payment/cancel"]

    @property
    def paths(self) -> list[str]:
        return [path for path, _ in self.requests]


def _switch_on(monkeypatch, **env) -> None:
    settings = {"RIKIPAY_SHOP_ID": str(SHOP), "RIKIPAY_SHOP_KEY": KEY,
                "RIKIPAY_API_URL": "https://riki.test", "RIKIPAY_LIVE": "true",
                **env}
    for name, value in settings.items():
        monkeypatch.setenv(name, value)
    get_settings.cache_clear()


@pytest.fixture
def riki(monkeypatch):
    """Riki Pay switched on for everybody, and answered by the stand-in."""
    _switch_on(monkeypatch)
    fake = FakeRikiPay()
    monkeypatch.setattr(wire, "_transport", httpx.MockTransport(fake.handler))
    yield fake
    get_settings.cache_clear()


@pytest.fixture
def no_network(monkeypatch):
    """Any request to Riki Pay fails the test: for the cases whose whole
    point is that none is made."""
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.path)
        return httpx.Response(500)

    monkeypatch.setattr(wire, "_transport", httpx.MockTransport(handler))
    yield calls
    get_settings.cache_clear()


@pytest.fixture
def telegram(monkeypatch):
    """Every message the operator chat would receive."""
    from app.services import telegram as telegram_svc

    sent: list[str] = []
    monkeypatch.setattr(telegram_svc, "_post_telegram",
                        lambda text, markup=None: sent.append(text))
    return sent


@pytest.fixture
def clock(monkeypatch):
    """Move the service's clock forward without sleeping."""
    shift = {"by": timedelta(0)}
    monkeypatch.setattr(svc, "_now",
                        lambda: datetime.now(UTC) + shift["by"])

    def forward(seconds: float) -> None:
        shift["by"] += timedelta(seconds=seconds)

    return forward


@pytest.fixture
def logs():
    """Every log line the application writes while the test runs.

    `structlog.testing.capture_logs` by itself is not enough here. The app
    caches each module's logger the first time it is used
    (`cache_logger_on_first_use`), and a cached logger never sees the
    capture: the list comes back empty, and every "X is not in the log"
    passes without having looked at anything. So the caches are dropped on
    the way in — and again on the way out, or those loggers would go on
    writing into this test's list for the rest of the run.

    Proved every time rather than trusted: a line is written through the
    application's own logger, and it has to arrive.
    """
    lazy = type(structlog.get_logger())

    def forget() -> None:
        for name, module in list(sys.modules.items()):
            if name == "app" or name.startswith("app."):
                for value in list(vars(module).values()):
                    if isinstance(value, lazy):
                        vars(value).pop("bind", None)

    forget()
    try:
        with structlog.testing.capture_logs() as captured:
            wire.log.info("capture.probe")
            assert [entry["event"] for entry in captured] == [
                "capture.probe"], (
                "the log capture sees nothing, so every 'not in the log' "
                "check in this file would pass blind")
            captured.clear()
            yield captured
    finally:
        forget()


# ---------- helpers ----------

async def seeded(client, db, ref: str = "UB-SEED2",
                 status: str = "pending_payment", *, phone: str = PHONE,
                 amount: int = PRICE, provider: str | None = None) -> Order:
    """An order row without the book behind it being real. Enough for
    everything that does not make the order PAID — that needs a book that
    can be locked and rendered, and uses `checked_out`."""
    book = (await client.post("/api/v1/books", json={"page_count": 16})).json()
    now = datetime.now(UTC)
    order = Order(book_id=uuid.UUID(book["book_id"]), human_ref=ref,
                  customer_name="Aziza Karimova", customer_phone=phone,
                  customer_address="Tashkent", amount_minor=amount,
                  status=status, provider=provider,
                  preview_confirmed_at=now, created_at=now)
    db.add(order)
    await db.commit()
    return order


async def checked_out(client, db) -> str:
    """A real order from a real book, waiting for its payment."""
    book_id, headers = await ready_book(client, db)
    resp = await do_checkout(client, book_id, headers)
    assert resp.status_code == 201, resp.text
    assert resp.json()["amount_minor"] == PRICE
    return resp.json()["human_ref"]


async def ask(client, ref: str, phone: str = PHONE) -> httpx.Response:
    return await client.post(f"/api/v1/orders/{ref}/pay",
                             json={"phone": phone})


async def asked(client, ref: str, phone: str = PHONE) -> dict:
    resp = await ask(client, ref, phone)
    assert resp.status_code == 200, resp.text
    return resp.json()["pay_auto"]


async def status_of(client, ref: str, phone: str = PHONE) -> dict:
    resp = await client.get(f"/api/v1/orders/{ref}", params={"phone": phone})
    assert resp.status_code == 200, resp.text
    return resp.json()


async def order_of(db, ref: str) -> Order:
    return (await db.execute(
        select(Order).where(Order.human_ref == ref)
        .execution_options(populate_existing=True))).scalar_one()


async def attempts_of(db, ref: str) -> list[PaymentAttempt]:
    return list((await db.execute(
        select(PaymentAttempt)
        .join(Order, Order.id == PaymentAttempt.order_id)
        .where(Order.human_ref == ref)
        .order_by(PaymentAttempt.created_at)
        .execution_options(populate_existing=True))).scalars())


def callback(ref: str | None, payment_id, amount_sum, status: str = "paid", *,
             key: str = KEY, shop=SHOP, **more) -> dict:
    """A callback exactly as the note describes it, signed as it says."""
    body = {"shop_id": shop, "payment_id": payment_id, "order_id": ref,
            "amount": amount_sum, "requested_amount": amount_sum,
            "status": status, "reason": None,
            "paid_at": "2026-12-18T10:00:00+05:00", **more}
    text = (f"{body['shop_id']}:{body['payment_id']}:{body['order_id'] or ''}"
            f":{body['amount']}:{body['status']}")
    body["sign"] = hmac.new(key.encode(), text.encode(),
                            hashlib.sha256).hexdigest()
    return body


async def deliver(client, body: dict) -> httpx.Response:
    return await client.post(WEBHOOK, json=body)


def alerts(telegram: list[str]) -> list[str]:
    return [text for text in telegram if text.startswith("⚠️")]


def good_news(telegram: list[str]) -> list[str]:
    return [text for text in telegram if text.startswith("✅")]


# =====================================================================
# Off unless it is switched on
# =====================================================================

class TestSwitchedOff:
    async def test_without_keys_the_webhook_is_an_unknown_provider(
            self, client, db):
        """A deployment that never heard of Riki Pay answers its webhook
        exactly as it answers any other made-up provider name."""
        resp = await deliver(client, callback("UB-AAAAA", 1, PRICE_SUM))
        made_up = await client.post("/api/v1/payments/nosuch/webhook",
                                    json={})
        assert resp.status_code == made_up.status_code == 404
        assert resp.json()["error"]["code"] == "NOT_FOUND"

    async def test_without_keys_nothing_is_asked_and_the_card_is_the_manual_one(
            self, client, db, monkeypatch, no_network):
        monkeypatch.setenv("PAY_CARD_NUMBER", "8600 9999 8888 7777")
        get_settings.cache_clear()
        await seeded(client, db)
        status = await status_of(client, "UB-SEED2")
        assert "pay_auto" not in status
        assert status["pay_card"]["number"] == "8600 9999 8888 7777"
        assert await asked(client, "UB-SEED2") is None
        assert no_network == []
        assert await attempts_of(db, "UB-SEED2") == []

    async def test_a_shop_id_without_its_key_is_off(self, client, db,
                                                    monkeypatch, no_network):
        """Half a configuration cannot sign, check or ask for anything, and
        must not look half switched on."""
        _switch_on(monkeypatch, RIKIPAY_SHOP_KEY="")
        await seeded(client, db)
        assert await asked(client, "UB-SEED2") is None
        assert (await deliver(client, callback("UB-SEED2", 1, PRICE_SUM)
                              )).status_code == 404
        assert no_network == []

    async def test_a_shop_id_that_is_not_a_number_is_off(self, monkeypatch):
        _switch_on(monkeypatch, RIKIPAY_SHOP_ID="shop-7")
        assert wire.configured() is False

    async def test_until_it_is_live_only_the_listed_phones_are_offered_it(
            self, client, db, monkeypatch, riki):
        """What makes a trial on the live server safe: a test shop shows
        whatever card it has at Riki Pay, and a real customer must never be
        sent there."""
        _switch_on(monkeypatch, RIKIPAY_LIVE="false",
                   RIKIPAY_TEST_PHONES="+998 93 555 01 77, 90 123 45 67")
        await seeded(client, db, "UB-TESTR", phone="+998 (90) 123-45-67")
        await seeded(client, db, "UB-REAL2", phone="+998 91 700 00 01")

        assert (await status_of(client, "UB-TESTR", "+998901234567")
                )["pay_auto"] == {"state": "none"}
        offered = await asked(client, "UB-TESTR", "+998901234567")
        assert offered["state"] == "open"

        real = await status_of(client, "UB-REAL2", "+998917000001")
        assert "pay_auto" not in real
        assert await asked(client, "UB-REAL2", "+998917000001") is None
        assert len(riki.created) == 1
        assert riki.created[0]["order_id"] == "UB-TESTR"

    async def test_keys_with_nobody_listed_offer_it_to_nobody(
            self, client, db, monkeypatch, riki):
        _switch_on(monkeypatch, RIKIPAY_LIVE="false", RIKIPAY_TEST_PHONES="")
        await seeded(client, db)
        assert await asked(client, "UB-SEED2") is None
        assert riki.requests == []

    async def test_once_live_everybody_is_offered_it(self, client, db, riki):
        await seeded(client, db, phone="+998 91 700 00 01")
        assert (await asked(client, "UB-SEED2", "+998917000001")
                )["state"] == "open"

    def test_a_short_number_does_not_match_by_its_tail(self):
        """The last nine digits are compared only between two numbers that
        HAVE nine digits — otherwise "67" would be every phone ending 67."""
        assert wire._same_phone("+998 90 123 45 67", "90 123 45 67")
        assert wire._same_phone("998901234567", "+998-90-123-45-67")
        assert not wire._same_phone("+998 90 123 45 67", "67")
        assert not wire._same_phone("+998 90 123 45 67", "")
        assert not wire._same_phone("+998 90 123 45 67", "+998 90 123 45 68")


# =====================================================================
# Asking Riki Pay for a payment
# =====================================================================

class TestAskingForAPayment:
    async def test_it_answers_with_the_card_the_amount_and_the_time(
            self, client, db, riki):
        await seeded(client, db)
        got = await asked(client, "UB-SEED2")
        assert got["state"] == "open"
        assert got["amount_minor"] == PRICE
        assert got["extra_minor"] == 0
        assert got["card"] == {"number": CARD_DIGITS, "holder": ""}
        # Riki Pay's limit less the safety margin, counted by the server.
        assert 900 - svc.EXPIRY_MARGIN_S - 5 <= got["seconds_left"] \
            <= 900 - svc.EXPIRY_MARGIN_S

    async def test_riki_pay_is_sent_whole_som_and_the_order_reference(
            self, client, db, riki):
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        assert riki.created == [{"shop_id": SHOP, "shop_key": KEY,
                                 "amount": PRICE_SUM, "order_id": "UB-SEED2",
                                 "return_url": "http://test/editor/#order"}]

    async def test_what_was_asked_and_answered_is_written_down(
            self, client, db, riki):
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert attempt.status == "open"
        assert attempt.provider == "rikipay"
        assert attempt.provider_payment_id == "1001"
        assert attempt.requested_minor == PRICE
        assert attempt.amount_minor == PRICE
        assert attempt.card_number == CARD_DIGITS
        assert attempt.expires_at is not None
        assert attempt.paid_at is None and attempt.closed_at is None

    async def test_the_status_page_says_the_same(self, client, db, riki,
                                                 monkeypatch):
        monkeypatch.setenv("PAY_CARD_NUMBER", "8600 9999 8888 7777")
        get_settings.cache_clear()
        await seeded(client, db)
        before = await status_of(client, "UB-SEED2")
        assert before["pay_auto"] == {"state": "none"}
        got = await asked(client, "UB-SEED2")
        after = await status_of(client, "UB-SEED2")
        assert after["pay_auto"]["state"] == "open"
        assert after["pay_auto"]["amount_minor"] == got["amount_minor"]
        assert after["pay_auto"]["card"] == got["card"]
        # The manual card rides along: it is what the page falls back to the
        # moment Riki Pay has nothing to show.
        assert after["pay_card"]["number"] == "8600 9999 8888 7777"
        assert after["receipt_accepted"] is True
        assert after["transfer_confirmed_at"] is None

    async def test_looking_at_the_status_never_opens_a_request(
            self, client, db, riki):
        """The page polls every three seconds. Opening a request starts a
        clock at somebody else's service; reading must never do it."""
        await seeded(client, db)
        for _ in range(3):
            assert (await status_of(client, "UB-SEED2")
                    )["pay_auto"] == {"state": "none"}
        assert riki.requests == []
        assert await attempts_of(db, "UB-SEED2") == []

    async def test_asking_twice_hands_back_the_same_request(
            self, client, db, riki):
        """A double tap, a second tab, a reload: one request at Riki Pay."""
        await seeded(client, db)
        first = await asked(client, "UB-SEED2")
        second = await asked(client, "UB-SEED2")
        assert len(riki.created) == 1
        assert second["amount_minor"] == first["amount_minor"]
        assert second["card"] == first["card"]
        assert len(await attempts_of(db, "UB-SEED2")) == 1

    async def test_a_few_som_above_the_price_is_shown_and_said(
            self, client, db, riki):
        """Riki Pay tells equal prices apart by adding a soʼm or two. The
        customer is asked for the exact figure and told how far above the
        price it is — never charged it quietly."""
        riki.bump = 2
        await seeded(client, db)
        got = await asked(client, "UB-SEED2")
        assert got["amount_minor"] == PRICE + 200
        assert got["extra_minor"] == 200
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert attempt.requested_minor == PRICE
        assert attempt.amount_minor == PRICE + 200

    @pytest.mark.parametrize("bump", [svc.MAX_EXTRA_SUM + 1, 5000, -1, -PRICE_SUM + 1])
    async def test_an_amount_that_is_not_the_price_is_refused_and_handed_back(
            self, client, db, riki, bump):
        """Above the ceiling, or below the price: the customer would be
        asked for a different price than the one they agreed to. They get
        the manual card at the real one, and Riki Pay gets its request
        back."""
        riki.bump = bump
        await seeded(client, db)
        assert await asked(client, "UB-SEED2") == {"state": "unavailable"}
        assert riki.cancelled == ["1001"]
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert attempt.status == "failed"
        assert attempt.provider_payment_id is None
        assert str(PRICE_SUM) in attempt.note

    async def test_the_ceiling_itself_is_allowed(self, client, db, riki):
        riki.bump = svc.MAX_EXTRA_SUM
        await seeded(client, db)
        got = await asked(client, "UB-SEED2")
        assert got["extra_minor"] == svc.MAX_EXTRA_SUM * 100

    async def test_a_price_with_tiyin_in_it_is_not_offered(
            self, client, db, riki):
        """Riki Pay has no unit smaller than a soʼm, and rounding a price to
        fit a payment method is not something to do quietly."""
        await seeded(client, db, amount=PRICE + 50)
        assert "pay_auto" not in await status_of(client, "UB-SEED2")
        assert await asked(client, "UB-SEED2") is None
        assert riki.requests == []

    async def test_an_order_in_another_currency_is_not_offered(
            self, client, db, riki):
        """Riki Pay moves soʼm between Uzbek cards and nothing else. Every
        order is in soʼm today; this is for the day one is not."""
        order = await seeded(client, db)
        order.currency = "USD"
        await db.commit()
        assert "pay_auto" not in await status_of(client, "UB-SEED2")
        assert await asked(client, "UB-SEED2") is None
        assert riki.requests == []

    async def test_a_wrong_phone_looks_like_an_unknown_reference(
            self, client, db, riki):
        await seeded(client, db)
        wrong = await ask(client, "UB-SEED2", "+998 91 000 00 00")
        unknown = await ask(client, "UB-NOPE2", PHONE)
        assert wrong.status_code == unknown.status_code == 404
        assert wrong.json()["error"]["code"] == "ORDER_NOT_FOUND"
        assert wrong.json()["error"]["message"] == \
            unknown.json()["error"]["message"]
        assert riki.requests == []

    async def test_the_phone_may_be_written_differently(self, client, db,
                                                        riki):
        await seeded(client, db)
        assert (await asked(client, "ub-seed2", "998901234567")
                )["state"] == "open"

    @pytest.mark.parametrize("body", [{}, {"phone": "1"},
                                      {"phone": PHONE, "amount": 1}])
    async def test_a_malformed_request_is_refused(self, client, db, riki,
                                                  body):
        await seeded(client, db)
        resp = await client.post("/api/v1/orders/UB-SEED2/pay", json=body)
        assert resp.status_code == 422
        assert riki.requests == []

    @pytest.mark.parametrize("status", ["sent_to_production", "printing",
                                        "shipped", "delivered", "cancelled",
                                        "refunded"])
    async def test_an_order_that_owes_nothing_is_not_asked_for(
            self, client, db, riki, status):
        await seeded(client, db, status=status)
        assert "pay_auto" not in await status_of(client, "UB-SEED2")
        assert await asked(client, "UB-SEED2") is None
        assert riki.requests == []

    async def test_an_order_confirmed_by_hand_is_not_asked_for(
            self, client, db, riki):
        await seeded(client, db, status="rendered", provider="card-transfer")
        assert await asked(client, "UB-SEED2") is None
        assert riki.requests == []

    @pytest.mark.parametrize("status", ["paid", "rendering", "render_failed",
                                        "rendered"])
    async def test_a_trust_first_order_still_owes_its_transfer(
            self, client, db, riki, status):
        """In the trust-first pilot an order is `paid` the moment it is
        placed. The status says the book is being made, not that the money
        came."""
        await seeded(client, db, status=status, provider="dev")
        assert (await status_of(client, "UB-SEED2")
                )["pay_auto"] == {"state": "none"}
        assert (await asked(client, "UB-SEED2"))["state"] == "open"


# =====================================================================
# Reading an answer nobody promised the shape of
# =====================================================================

def _answer(**fields) -> dict:
    return {"payment_id": 77, "amount": PRICE_SUM, "card": CARD,
            "expires_in": 900, **fields}


class TestReadingAnAnswer:
    @pytest.mark.parametrize("fields,number,holder", [
        ({"card": "8600 1111 2222 3333"}, CARD_DIGITS, None),
        ({"card": "8600111122223333"}, CARD_DIGITS, None),
        ({"card": 8600111122223333}, CARD_DIGITS, None),
        ({"card": {"number": "8600-1111-2222-3333", "holder": "A KARIMOVA"}},
         CARD_DIGITS, "A KARIMOVA"),
        ({"card": {"card": CARD, "name": "A K"}}, CARD_DIGITS, "A K"),
        ({"card": {"pan": CARD}}, CARD_DIGITS, None),
        ({"card": CARD, "card_holder": " Aziza K "}, CARD_DIGITS, "Aziza K"),
        ({"card": CARD, "holder": "AK"}, CARD_DIGITS, "AK"),
        ({"card": "9860 1234 5678 9012"}, "9860123456789012", None),
    ])
    def test_the_card_is_found_wherever_it_is(self, riki, fields, number,
                                              holder):
        created = wire._read_created(_answer(**fields))
        assert created.card_number == number
        assert created.card_holder == holder

    @pytest.mark.parametrize("fields", [
        {"card": None}, {"card": ""}, {"card": "8600 **** **** 3333"},
        {"card": "12345"}, {"card": {"holder": "A"}}, {"card": True},
        {"card": ["8600111122223333"]}, {"card": "1" * 20},
    ])
    def test_no_usable_card_is_no_answer(self, riki, fields):
        with pytest.raises(wire.RikiPayError) as caught:
            wire._read_created(_answer(**fields))
        # It did create something, so the caller can hand it back.
        assert caught.value.payment_id == "77"

    @pytest.mark.parametrize("amount,expected", [
        (299000, 299000), (299000.0, 299000), ("299000", 299000),
        (" 299001 ", 299001), ("299000.00", 299000),
    ])
    def test_a_whole_amount_is_read_however_it_is_written(
            self, riki, amount, expected):
        assert wire._read_created(_answer(amount=amount)).amount_sum == expected

    @pytest.mark.parametrize("amount", [None, 0, -5, 299000.5, "299000.50",
                                        "abc", "", True, [299000],
                                        {"value": 299000}, "1e5"])
    def test_anything_else_is_not_an_amount(self, riki, amount):
        with pytest.raises(wire.RikiPayError) as caught:
            wire._read_created(_answer(amount=amount))
        assert caught.value.payment_id == "77"

    @pytest.mark.parametrize("payment_id,expected", [
        (77, "77"), ("77", "77"), (" pay_ab12 ", "pay_ab12"),
        ("3f2b8c1e-7a4d-4e9b-9c0a-1d2e3f4a5b6c",
         "3f2b8c1e-7a4d-4e9b-9c0a-1d2e3f4a5b6c"),
    ])
    def test_the_payment_id_is_text_whatever_it_arrived_as(
            self, riki, payment_id, expected):
        assert wire._read_created(_answer(payment_id=payment_id)
                                  ).payment_id == expected

    @pytest.mark.parametrize("payment_id", [None, "", "   ", True, 7.5,
                                            ["77"], "x" * 129])
    def test_without_a_payment_id_there_is_nothing_to_hand_back(
            self, riki, payment_id):
        with pytest.raises(wire.RikiPayError) as caught:
            wire._read_created(_answer(payment_id=payment_id))
        assert caught.value.payment_id is None

    @pytest.mark.parametrize("expires,expected", [
        (900, 900), ("900", 900), (900.0, 900), (None, None), (0, None),
        (-10, None), ("soon", None), (True, None),
    ])
    def test_a_time_limit_is_read_or_there_is_none(self, riki, expires,
                                                   expected):
        assert wire._read_created(_answer(expires_in=expires)
                                  ).expires_in_s == expected

    def test_the_link_to_riki_pays_own_page_is_kept_apart_from_the_rest(
            self, riki):
        """In one place and checked. What is stored of the answer as it
        arrived never has it: a stored URL is one somebody opens."""
        created = wire._read_created(_answer(pay_url="https://riki.test/pay/77"))
        assert created.pay_url == "https://riki.test/pay/77"
        assert "pay_url" not in created.raw
        assert created.raw["payment_id"] == 77
        refused = wire._read_created(_answer(pay_url="https://pay.example/x"))
        assert refused.pay_url is None
        assert "pay_url" not in refused.raw

    def test_the_link_must_lead_where_the_answer_came_from(self, monkeypatch):
        """The rule is "the same place", not a list of good addresses: a
        development stand-in on plain http is held to its own address in
        exactly the same way the live service is held to its https one."""
        _switch_on(monkeypatch, RIKIPAY_API_URL="http://127.0.0.1:9433/")
        assert wire.pay_page("http://127.0.0.1:9433/pay/5") == (
            "http://127.0.0.1:9433/pay/5")
        assert wire.pay_page("http://127.0.0.1:9434/pay/5") is None
        assert wire.pay_page("https://127.0.0.1:9433/pay/5") is None
        assert wire.pay_page("http://localhost:9433/pay/5") is None
        # An address that is not one leads nowhere, so nothing matches it.
        _switch_on(monkeypatch, RIKIPAY_API_URL="riki.test")
        assert wire.pay_page("https://riki.test/pay/5") is None
        get_settings.cache_clear()

    def test_an_answer_that_quotes_the_key_back_is_kept_without_it(
            self, riki):
        """The answers are untyped, so nothing promises one of them will not
        echo the request — and the request carries the shop key."""
        created = wire._read_created(_answer(
            shop_key=KEY, request={"shop_key": KEY, "shop_id": SHOP},
            notes=[f"key={KEY}", {"deep": {"shop_key": KEY, "k": KEY}}]))
        assert KEY not in json.dumps(created.raw)
        assert "shop_key" not in json.dumps(created.raw)
        assert created.raw["request"] == {"shop_id": SHOP}


class TestAnUnusableAnswer:
    """Every way of not getting a card and an amount ends the same way: the
    customer is shown the manual card, and the operator confirms by hand —
    which is how every order was paid before this existed."""

    @pytest.mark.parametrize("answer", [
        lambda body: httpx.Response(500, text="Internal Server Error"),
        lambda body: httpx.Response(401, json={"detail": "bad shop key"}),
        lambda body: httpx.Response(422, json={"detail": [{"loc": ["amount"]}]}),
        lambda body: httpx.Response(200, text="<html>maintenance</html>"),
        lambda body: httpx.Response(200, json=["not", "an", "object"]),
        lambda body: httpx.Response(200, json={"error": "shop is blocked"}),
        lambda body: httpx.Response(200, json={"payment_id": 9, "card": CARD}),
        lambda body: httpx.Response(200, json={"payment_id": 9,
                                               "amount": body["amount"]}),
        lambda body: httpx.Response(200, json={"payment_id": 9,
                                               "amount": body["amount"],
                                               "card": "8600 **** **** 3333"}),
    ])
    async def test_it_falls_back_to_the_manual_card(self, client, db, riki,
                                                    monkeypatch, answer):
        monkeypatch.setenv("PAY_CARD_NUMBER", "8600 9999 8888 7777")
        get_settings.cache_clear()
        riki.create_answer = answer
        await seeded(client, db)
        assert await asked(client, "UB-SEED2") == {"state": "unavailable"}
        status = await status_of(client, "UB-SEED2")
        assert status["pay_auto"] == {"state": "unavailable"}
        assert status["pay_card"]["number"] == "8600 9999 8888 7777"
        assert status["receipt_accepted"] is True
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert attempt.status == "failed"
        assert attempt.note
        # The order itself is untouched.
        assert (await order_of(db, "UB-SEED2")).status == "pending_payment"

    async def test_a_request_riki_pay_did_make_is_handed_back(
            self, client, db, riki):
        riki.create_answer = lambda body: httpx.Response(
            200, json={"payment_id": "p-55", "amount": body["amount"]})
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        assert riki.cancelled == ["p-55"]

    async def test_an_answer_naming_another_orders_payment_is_not_used(
            self, client, db, riki):
        """Riki Pay answers one order's request with a payment this server
        already holds for another. Showing that card and amount here would
        have two customers paying into one request, and the first transfer
        to arrive confirmed for whichever order Riki Pay has in mind."""
        await seeded(client, db, "UB-ONE22")
        await seeded(client, db, "UB-TWO22")
        first = await asked(client, "UB-ONE22")                # payment 1001
        assert first["state"] == "open"
        riki.create_answer = lambda body: httpx.Response(200, json={
            "payment_id": 1001, "amount": body["amount"], "card": CARD,
            "expires_in": 900})

        assert await asked(client, "UB-TWO22") == {"state": "unavailable"}
        [theirs] = await attempts_of(db, "UB-TWO22")
        assert theirs.status == "failed"
        assert theirs.provider_payment_id is None
        assert "belongs to another order" in theirs.note
        # The first order's request is exactly as it was…
        [mine] = await attempts_of(db, "UB-ONE22")
        assert (mine.status, mine.provider_payment_id) == ("open", "1001")
        assert (await status_of(client, "UB-ONE22")
                )["pay_auto"]["state"] == "open"
        # …and is not handed back to Riki Pay: it is somebody's live request.
        assert riki.cancelled == []

    async def test_riki_pay_not_answering_at_all(self, client, db, riki):
        riki.down = True
        await seeded(client, db)
        assert await asked(client, "UB-SEED2") == {"state": "unavailable"}
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert attempt.status == "failed"
        assert "no answer" in attempt.note

    async def test_it_is_not_asked_again_straight_away(self, client, db,
                                                       riki, clock):
        """A customer reloading the page must not wait out the same timeout
        every time."""
        riki.down = True
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        assert await asked(client, "UB-SEED2") == {"state": "unavailable"}
        assert len(riki.created) == 1

        clock(svc.RETRY_AFTER_FAILURE_S + 1)
        assert (await status_of(client, "UB-SEED2")
                )["pay_auto"] == {"state": "none"}
        riki.down = False
        assert (await asked(client, "UB-SEED2"))["state"] == "open"
        assert len(riki.created) == 2
        assert [a.status for a in await attempts_of(db, "UB-SEED2")] == [
            "failed", "open"]

    async def test_an_error_that_quotes_the_key_is_kept_without_it(
            self, client, db, riki, logs):
        riki.create_answer = lambda body: httpx.Response(
            400, json={"detail": f"shop_key {body['shop_key']} is not valid"})
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert KEY not in attempt.note
        assert "***" in attempt.note
        # The line that says why it failed is there, and says it without it.
        [failed] = [entry for entry in logs
                    if entry["event"] == "rikipay.create_failed"]
        assert "***" in failed["reason"]
        assert KEY not in repr(logs)

    async def test_the_key_is_never_stored_or_logged_on_the_way_through(
            self, client, db, riki, telegram, logs):
        """Asked, answered (with the request echoed back), paid, replayed,
        refused: the key appears in no row and no log line."""
        riki.extra = {"shop_key": KEY, "echo": {"shop_key": KEY}}
        ref = await checked_out(client, db)
        logs.clear()
        await asked(client, ref)
        await deliver(client, {**callback(ref, 1001, PRICE_SUM),
                               "sign": "0" * 64})
        await deliver(client, callback(ref, 1001, PRICE_SUM))
        await deliver(client, callback(ref, 1001, PRICE_SUM))
        # Every step did write its line — so the next one is a real look.
        assert {"rikipay.created", "rikipay.callback_refused",
                "rikipay.paid"} <= {entry["event"] for entry in logs}
        assert KEY not in repr(logs)
        for attempt in await attempts_of(db, ref):
            assert KEY not in json.dumps(attempt.raw or {})
            assert KEY not in (attempt.note or "")
        for event in (await db.execute(select(PaymentEvent))).scalars():
            assert KEY not in json.dumps(event.raw_payload)
        for message in (await db.execute(select(OutboxMessage))).scalars():
            assert KEY not in json.dumps(message.payload)
        assert KEY not in "\n".join(telegram)


# =====================================================================
# The link to Riki Pay's own page
# =====================================================================

NOT_RIKI_PAYS_PAGE = [
    "http://riki.test/pay/1001",                 # the answer came over https
    "https://evil.example/pay/1001",
    "https://riki.test.evil.example/pay/1001",
    "https://riki.test@evil.example/pay/1001",   # reads as one, opens another
    "https://evil.example@riki.test/pay/1001",
    "https://@riki.test/pay/1001",
    "https://riki.test:8443/pay/1001",
    "https://riki.test./pay/1001",
    "javascript:alert(document.cookie)",
    "data:text/html,<script>alert(1)</script>",
    "//riki.test/pay/1001",
    "/pay/1001",
    "riki.test/pay/1001",
    "https:riki.test/pay/1001",
    "https://riki.test/pay/1001 onmouseover=alert(1)",
    'https://riki.test/"><script>alert(1)</script>',
    "https://riki.test\\@evil.example/",
    "https://evil.example\\@riki.test/",
    "https://riki.test/pay/тест",
    "https://riki.test/" + "a" * 500,
    # Not URLs at all. Python's own parser raises on the first two, and a
    # link that cannot be read must cost the link, never the request.
    "https://[riki.test/pay/1001",
    "https://riki.test]/pay/1001",
    "https://[::1]/pay/1001",
    "https://riki.test:99999/pay/1001",
    "https://riki.test:https/pay/1001",
    "https://riki%2etest/pay/1001",
    "https://evil.example#@riki.test/pay/1001",
    "https://evil.example?@riki.test/pay/1001",
    "ftp://riki.test/pay/1001",
    "   ",
    "",
    1001,
    10.5,
    True,
    ["https://riki.test/pay/1001"],
    {"href": "https://riki.test/pay/1001"},
]


class TestTheLinkToRikiPaysOwnPage:
    """The order page shows the card and the amount itself. The link is an
    extra, for the customer who would rather look at Riki Pay's own page —
    and since it arrives in an untyped answer and ends up under somebody's
    thumb, it is passed on only when it leads where the answer came from."""

    async def test_it_is_handed_to_the_page_and_kept_with_the_request(
            self, client, db, riki):
        await seeded(client, db)
        got = await asked(client, "UB-SEED2")
        assert got["pay_url"] == "https://riki.test/pay/1001"
        assert (await status_of(client, "UB-SEED2")
                )["pay_auto"]["pay_url"] == "https://riki.test/pay/1001"
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert attempt.pay_url == "https://riki.test/pay/1001"
        # One place, checked — never also as it arrived.
        assert "pay_url" not in json.dumps(attempt.raw)

    async def test_an_answer_without_one_is_a_request_without_one(
            self, client, db, riki):
        riki.create_answer = lambda body: httpx.Response(200, json={
            "payment_id": 5, "amount": body["amount"], "card": CARD,
            "expires_in": 900})
        await seeded(client, db)
        got = await asked(client, "UB-SEED2")
        assert got["state"] == "open"
        assert got["pay_url"] is None
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert attempt.pay_url is None

    @pytest.mark.parametrize("link", NOT_RIKI_PAYS_PAGE)
    async def test_a_link_to_anywhere_else_is_not_passed_on(
            self, client, db, riki, link):
        """And nothing else is lost with it: the card and the amount in the
        same answer are still good, so the request is too."""
        riki.extra = {"pay_url": link}
        await seeded(client, db)
        got = await asked(client, "UB-SEED2")
        assert got["state"] == "open"
        assert got["card"]["number"] == CARD_DIGITS
        assert got["pay_url"] is None
        assert (await status_of(client, "UB-SEED2")
                )["pay_auto"]["pay_url"] is None
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert (attempt.status, attempt.pay_url) == ("open", None)

    @pytest.mark.parametrize("link", [
        "https://riki.test/pay/1001?lang=uz#top",
        "https://RIKI.test:443/pay/1001",
        "  https://riki.test/pay/1001\n",
    ])
    async def test_the_same_address_written_another_way_is_still_it(
            self, client, db, riki, link):
        riki.extra = {"pay_url": link}
        await seeded(client, db)
        assert (await asked(client, "UB-SEED2"))["pay_url"] == link.strip()

    async def test_a_refused_link_is_said_in_the_log_by_its_host_only(
            self, client, db, riki, logs):
        """A link that never appears needs a reason somebody can find — and
        a payment link is the payment's address, so the reason is where it
        pointed and what was wrong with it, and nothing more of it."""
        riki.extra = {"pay_url": "https://evil.example/pay/token-4f9a7c"}
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        [refused] = [entry for entry in logs
                     if entry["event"] == "rikipay.pay_url_refused"]
        assert refused["host"] == "evil.example"
        assert refused["why"] == "another host than RIKIPAY_API_URL"
        assert refused["payment_id"] == "1001"
        assert "token-4f9a7c" not in repr(logs)

    @pytest.mark.parametrize("link,why,host", [
        # The three a first trial is most likely to meet: Riki Pay's page
        # on plain http, on another name, or on another port than its API.
        ("http://riki.test/pay/token-4f9a7c",
         "another scheme than RIKIPAY_API_URL", "riki.test"),
        ("https://pay.riki.test/pay/token-4f9a7c",
         "another host than RIKIPAY_API_URL", "pay.riki.test"),
        ("https://riki.test:8443/pay/token-4f9a7c",
         "another port than RIKIPAY_API_URL", "riki.test"),
        ("https://shop@riki.test/pay/token-4f9a7c", "a user@ part",
         "riki.test"),
        ("/pay/token-4f9a7c", "not an http(s) URL", None),
        ("https://[riki.test/pay/token-4f9a7c", "not a URL", None),
        ("https://riki.test/pay/token-4f9a7c?" + "a" * 500, "too long",
         "riki.test"),
        ("https://riki.test/pay/token-4f9a7c <b>", "characters no URL has",
         "riki.test"),
        (1001, "not text", None),
    ])
    async def test_the_log_says_what_was_wrong_with_a_refused_link(
            self, client, db, riki, logs, link, why, host):
        """So that a button which does not appear on the first trial needs
        one look at the log and no guessing — still without the link."""
        riki.extra = {"pay_url": link}
        await seeded(client, db)
        assert (await asked(client, "UB-SEED2"))["pay_url"] is None
        [refused] = [entry for entry in logs
                     if entry["event"] == "rikipay.pay_url_refused"]
        assert (refused["why"], refused["host"]) == (why, host)
        assert "token-4f9a7c" not in repr(logs)

    async def test_a_link_that_is_passed_on_is_not_written_to_the_log(
            self, client, db, riki, logs):
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        assert "riki.test/pay" not in repr(logs)
        [created] = [entry for entry in logs
                     if entry["event"] == "rikipay.created"]
        assert created["pay_page"] is True
        assert [entry for entry in logs
                if entry["event"] == "rikipay.pay_url_refused"] == []

    async def test_no_link_at_all_is_not_a_refusal(self, client, db, riki,
                                                   logs):
        riki.extra = {"pay_url": None}
        await seeded(client, db)
        assert (await asked(client, "UB-SEED2"))["pay_url"] is None
        assert [entry for entry in logs
                if entry["event"] == "rikipay.pay_url_refused"] == []
        [created] = [entry for entry in logs
                     if entry["event"] == "rikipay.created"]
        assert created["pay_page"] is False

    async def test_it_goes_when_the_request_does(self, client, db, riki,
                                                 clock):
        """A link to a request whose time is up is a link to nothing."""
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        clock(1000)
        assert (await status_of(client, "UB-SEED2")
                )["pay_auto"] == {"state": "expired"}
        # The next request brings its own.
        again = await asked(client, "UB-SEED2")
        assert again["pay_url"] == "https://riki.test/pay/1002"

    async def test_riki_pay_is_told_where_to_send_the_customer_back(
            self, client, db, riki, monkeypatch):
        """Its own page needs a way back to the order. The order page opens
        the order this browser placed, so the link does not name it: the
        reference travels as `order_id` and nowhere else."""
        monkeypatch.setenv("PUBLIC_BASE_URL", "https://shop.test/")
        get_settings.cache_clear()
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        assert riki.created[0]["return_url"] == "https://shop.test/editor/#order"
        assert "UB-SEED2" not in riki.created[0]["return_url"]

    @pytest.mark.parametrize("base", [
        "", "https://shop.test/" + "a" * 500,
        "shop.test",                # typed without its https://
        "//shop.test", "ftp://shop.test", "https://",
    ])
    async def test_no_way_back_is_sent_rather_than_a_broken_one(
            self, client, db, riki, monkeypatch, base):
        """No public address, one too long for Riki Pay to take, or one that
        is not a whole http(s) address: the field is optional there, a
        request refused over a courtesy would cost the customer the whole of
        Riki Pay, and half an address would send somebody who has just paid
        to a page that does not exist."""
        monkeypatch.setenv("PUBLIC_BASE_URL", base)
        get_settings.cache_clear()
        await seeded(client, db)
        assert (await asked(client, "UB-SEED2"))["state"] == "open"
        assert "return_url" not in riki.created[0]

    @pytest.mark.parametrize("base,way_back", [
        ("", None),
        ("https://shop.test", "https://shop.test/editor/#order"),
        ("https://shop.test/", "https://shop.test/editor/#order"),
    ])
    def test_the_way_back_is_a_whole_address_or_none(
            self, riki, monkeypatch, base, way_back):
        """Said of the address itself, apart from what is done with it: the
        sending refuses half an address too, so without this a way back of
        "/editor/#order" would be made here and nobody would see."""
        # `riki` for its clean-up: the settings read here are let go of
        # when the test ends, not left for whichever test runs next.
        monkeypatch.setenv("PUBLIC_BASE_URL", base)
        get_settings.cache_clear()
        assert svc._return_url() == way_back

    async def test_a_payment_this_server_never_opened_has_no_link(
            self, client, db, riki):
        """Nothing was ever answered to us about it, so there is nothing
        that could have been checked."""
        await seeded(client, db, status="rendered", provider="dev")
        resp = await deliver(client, callback("UB-SEED2", 5555, PRICE_SUM))
        assert resp.status_code == 200, resp.text
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert (attempt.status, attempt.pay_url) == ("paid", None)


# =====================================================================
# The clock
# =====================================================================

class TestTheClock:
    async def test_it_counts_down(self, client, db, riki, clock):
        await seeded(client, db)
        first = (await asked(client, "UB-SEED2"))["seconds_left"]
        clock(100)
        later = (await status_of(client, "UB-SEED2"))["pay_auto"]
        assert later["state"] == "open"
        assert first - 102 <= later["seconds_left"] <= first - 98

    async def test_it_ends_before_riki_pays_own_does(self, client, db, riki,
                                                     clock):
        """A transfer made with five seconds showing still has to reach the
        bank and come back as a message."""
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        clock(900 - svc.EXPIRY_MARGIN_S - 2)
        assert (await status_of(client, "UB-SEED2")
                )["pay_auto"]["state"] == "open"
        clock(4)
        assert (await status_of(client, "UB-SEED2")
                )["pay_auto"] == {"state": "expired"}

    async def test_the_margin_is_a_real_one(self, client, db, riki, clock):
        """Whatever the constant is called: with fifteen seconds of Riki
        Pay's own limit left, the page has already stopped asking."""
        await seeded(client, db)
        got = await asked(client, "UB-SEED2")
        assert 0 < got["seconds_left"] <= 900 - 15
        clock(900 - 15)
        assert (await status_of(client, "UB-SEED2")
                )["pay_auto"] == {"state": "expired"}

    async def test_asking_again_closes_the_old_request_before_opening_a_new_one(
            self, client, db, riki, clock):
        """Before, not after: with the old one still open Riki Pay would
        give the new one a different amount just to tell it apart from its
        own predecessor."""
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        clock(1000)
        again = await asked(client, "UB-SEED2")
        assert again["state"] == "open"
        assert riki.paths == ["/payment/create", "/payment/cancel",
                              "/payment/create"]
        assert riki.cancelled == ["1001"]
        old, new = await attempts_of(db, "UB-SEED2")
        assert (old.status, old.note) == ("closed", "its time ran out")
        assert old.closed_at is not None
        assert (new.status, new.provider_payment_id) == ("open", "1002")

    async def test_a_cancel_that_riki_pay_refuses_changes_nothing(
            self, client, db, riki, clock):
        """Already paid, already expired, never existed — all of them answer
        something other than 200, and none of them is our problem."""
        riki.cancel_status = 409
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        clock(1000)
        assert (await asked(client, "UB-SEED2"))["state"] == "open"

    async def test_asking_again_while_riki_pay_is_down_is_the_manual_card(
            self, client, db, riki, clock):
        """The old request cannot be handed back and a new one cannot be
        made. Neither is an error the customer should ever see."""
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        clock(1000)
        riki.down = True
        assert await asked(client, "UB-SEED2") == {"state": "unavailable"}
        old, new = await attempts_of(db, "UB-SEED2")
        assert (old.status, new.status) == ("closed", "failed")
        assert (await order_of(db, "UB-SEED2")).status == "pending_payment"

    @pytest.mark.parametrize("expires_in", [None, 15, 60, 119])
    async def test_a_limit_nobody_could_pay_inside_shows_no_clock(
            self, client, db, riki, clock, expires_in):
        """Shorter than two minutes is more likely a number in a unit we did
        not expect than a real limit. No clock is shown and the request
        stays open until Riki Pay says otherwise — the safe reading either
        way."""
        riki.expires_in = expires_in
        await seeded(client, db)
        got = await asked(client, "UB-SEED2")
        assert got["state"] == "open"
        assert got["seconds_left"] is None
        clock(24 * 3600)
        assert (await status_of(client, "UB-SEED2")
                )["pay_auto"]["state"] == "open"
        assert len(riki.created) == 1

    async def test_two_minutes_is_believed(self, client, db, riki):
        riki.expires_in = 120
        await seeded(client, db)
        got = await asked(client, "UB-SEED2")
        assert 0 < got["seconds_left"] <= 120 - svc.EXPIRY_MARGIN_S

    async def test_an_absurdly_long_limit_is_capped(self, client, db, riki):
        riki.expires_in = 10 ** 9
        await seeded(client, db)
        got = await asked(client, "UB-SEED2")
        assert got["seconds_left"] <= svc.LONGEST_LIMIT_S


# =====================================================================
# The signature
# =====================================================================

class TestTheSignature:
    def test_it_is_the_one_riki_pay_describes(self):
        """HMAC-SHA256 over `shop_id:payment_id:order_id:amount:status`, in
        hex. The two reference values were computed OUTSIDE this code, with
        `openssl dgst -sha256 -hmac`, so this does not check the formula
        against itself."""
        assert wire.sign("known-answer-key", 7, 1001, "UB-ABCDE", 299001,
                         "paid") == ("1970f60f6555c54eb836e7c1b6b42d91"
                                     "aca1487b96274fb78fde70746c83b8c4")
        # No order id is the empty string, by Riki Pay's own rule.
        assert wire.sign("known-answer-key", 7, 1002, "", 50000,
                         "cancel") == ("7a4c216ecd0d1ad475c3a2a130bd6736"
                                       "1ef780dee8992833dab4d90ac6936bd9")

    async def test_a_callback_signed_with_the_wrong_key_changes_nothing(
            self, client, db, riki):
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        resp = await deliver(client, callback("UB-SEED2", 1001, PRICE_SUM,
                                              key="somebody-elses-key"))
        assert resp.status_code == 403
        assert resp.json()["error"]["code"] == "SIGNATURE_INVALID"
        # Not even the audit table: an unsigned callback is nobody's event.
        assert (await db.execute(select(PaymentEvent))).scalars().all() == []
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert attempt.status == "open"
        assert (await order_of(db, "UB-SEED2")).status == "pending_payment"

    @pytest.mark.parametrize("field,value", [
        ("amount", PRICE_SUM - 1), ("amount", 1), ("status", "cancel"),
        ("order_id", "UB-OTHER"), ("payment_id", 1002), ("shop_id", 8),
    ])
    async def test_changing_any_signed_field_breaks_it(self, client, db, riki,
                                                       field, value):
        await seeded(client, db)
        body = {**callback("UB-SEED2", 1001, PRICE_SUM), field: value}
        assert (await deliver(client, body)).status_code == 403

    async def test_another_shops_callback_is_refused_even_when_signed(
            self, client, db, riki):
        """Correctly signed with our key and naming somebody else's shop:
        the signature proves who sent it, and it is still not ours."""
        await seeded(client, db)
        resp = await deliver(client, callback("UB-SEED2", 1001, PRICE_SUM,
                                              shop=8))
        assert resp.status_code == 403

    @pytest.mark.parametrize("sign", [None, "", "   ", 12345, ["a"],
                                      "ж" * 64, "not-hex", "0" * 64])
    async def test_a_missing_or_meaningless_signature_is_a_refusal_not_a_crash(
            self, client, db, riki, sign):
        await seeded(client, db)
        body = callback("UB-SEED2", 1001, PRICE_SUM)
        if sign is None:
            del body["sign"]
        else:
            body["sign"] = sign
        assert (await deliver(client, body)).status_code == 403

    async def test_an_amount_with_a_decimal_point_is_refused_not_guessed(
            self, client, db, riki):
        """A float would be signed as "299000" or "299000.0" depending on
        the sender's language. Guessing which is how a signature check
        turns into a coin toss."""
        await seeded(client, db)
        for amount, text in ((299000.0, "299000.0"), (299000.0, "299000")):
            body = callback("UB-SEED2", 1001, PRICE_SUM)
            body["amount"] = amount
            body["sign"] = hmac.new(
                KEY.encode(), f"{SHOP}:1001:UB-SEED2:{text}:paid".encode(),
                hashlib.sha256).hexdigest()
            assert (await deliver(client, body)).status_code == 403

    @pytest.mark.parametrize("amount", ["abc", "", None, True, -5, "29 9000",
                                        "299000.0"])
    async def test_an_amount_that_is_not_a_whole_number_is_refused(
            self, client, db, riki, amount):
        await seeded(client, db)
        body = callback("UB-SEED2", 1001, PRICE_SUM)
        body["amount"] = amount
        assert (await deliver(client, body)).status_code == 403

    @pytest.mark.parametrize("signed_as", ["1001.0", "1001"])
    async def test_a_payment_id_with_a_decimal_point_is_refused_too(
            self, client, db, riki, signed_as):
        """The same coin toss in another field, and here a wrong guess is
        worse than a refusal: "1001.0" is no request this server opened, so
        it would be taken for a new one and accepted on its amount."""
        await seeded(client, db, status="rendered", provider="dev")
        await asked(client, "UB-SEED2")
        body = callback("UB-SEED2", 1001, PRICE_SUM)
        body["payment_id"] = 1001.0
        body["sign"] = hmac.new(
            KEY.encode(),
            f"{SHOP}:{signed_as}:UB-SEED2:{PRICE_SUM}:paid".encode(),
            hashlib.sha256).hexdigest()
        assert (await deliver(client, body)).status_code == 403
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert attempt.status == "open"
        assert (await status_of(client, "UB-SEED2")
                )["transfer_confirmed_at"] is None

    async def test_the_signature_may_be_in_capitals(self, client, db, riki):
        await seeded(client, db, status="rendered", provider="dev")
        await asked(client, "UB-SEED2")
        body = callback("UB-SEED2", 1001, PRICE_SUM)
        body["sign"] = body["sign"].upper()
        assert (await deliver(client, body)).status_code == 200

    async def test_numbers_sent_as_text_are_the_same_numbers(self, client, db,
                                                             riki):
        await seeded(client, db, status="rendered", provider="dev")
        await asked(client, "UB-SEED2")
        resp = await deliver(client, callback("UB-SEED2", "1001",
                                              str(PRICE_SUM), shop=str(SHOP)))
        assert resp.status_code == 200
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert attempt.status == "paid"

    async def test_no_order_id_is_signed_as_nothing_and_finds_no_order(
            self, client, db, riki):
        resp = await deliver(client, callback(None, 1001, PRICE_SUM))
        assert resp.status_code == 404         # signed correctly; no order
        assert resp.json()["error"]["code"] == "ORDER_NOT_FOUND"

    async def test_an_unknown_order_is_recorded_and_refused(self, client, db,
                                                            riki):
        resp = await deliver(client, callback("UB-NOPE2", 1001, PRICE_SUM))
        assert resp.status_code == 404
        [event] = (await db.execute(select(PaymentEvent))).scalars().all()
        assert event.provider == "rikipay"
        assert event.order_id is None

    async def test_a_status_nobody_described_is_refused(self, client, db,
                                                        riki):
        await seeded(client, db)
        resp = await deliver(client, callback("UB-SEED2", 1001, PRICE_SUM,
                                              status="refunded"))
        assert resp.status_code == 422

    async def test_a_body_that_is_not_an_object_is_refused(self, client, db,
                                                           riki):
        resp = await client.post(WEBHOOK, json=["paid"])
        assert resp.status_code == 422

    async def test_the_reference_is_looked_up_the_way_we_write_it(
            self, client, db, riki):
        """Signed over exactly what was sent; looked up as every other door
        in this system writes a reference."""
        await seeded(client, db, status="rendered", provider="dev")
        await asked(client, "UB-SEED2")
        resp = await deliver(client, callback(" ub-seed2 ", 1001, PRICE_SUM))
        assert resp.status_code == 200


# =====================================================================
# The money arrives — an order that was waiting to start
# =====================================================================

class TestTheMoneyArrives:
    async def test_the_order_is_paid_and_its_book_is_made(self, client, db,
                                                          riki, telegram):
        ref = await checked_out(client, db)
        await asked(client, ref)
        resp = await deliver(client, callback(ref, 1001, PRICE_SUM))
        assert resp.status_code == 200, resp.text
        assert resp.json() == {"status": "ok", "order_status": "rendered",
                               "duplicate": False}

        order = await order_of(db, ref)
        assert order.status == "rendered"          # eager render in tests
        assert order.paid_at is not None
        assert order.provider == "rikipay"
        assert order.provider_txn_id == "1001"
        [attempt] = await attempts_of(db, ref)
        assert attempt.status == "paid"
        assert attempt.paid_at is not None

        paid = [e for e in (await db.execute(
            select(OrderEvent).where(OrderEvent.order_id == order.id)
        )).scalars() if e.to_status == "paid"]
        assert len(paid) == 1
        assert "Riki Pay" in paid[0].note and "1001" in paid[0].note
        kinds = {a.kind for a in (await db.execute(
            select(PdfArtifact).where(PdfArtifact.order_id == order.id)
        )).scalars()}
        assert kinds == {"interior", "cover"}

    async def test_the_customers_page_stops_asking_for_money(
            self, client, db, riki, monkeypatch):
        monkeypatch.setenv("PAY_CARD_NUMBER", "8600 9999 8888 7777")
        get_settings.cache_clear()
        ref = await checked_out(client, db)
        await asked(client, ref)
        await deliver(client, callback(ref, 1001, PRICE_SUM))
        status = await status_of(client, ref)
        assert "pay_auto" not in status
        assert "pay_card" not in status
        assert status["receipt_accepted"] is False
        assert status["transfer_confirmed_at"] is not None
        assert await asked(client, ref) is None
        assert len(riki.created) == 1

    async def test_a_receipt_is_no_longer_wanted(self, client, db, riki):
        """The upload box and the card open and close together — and the
        card has just closed."""
        ref = await checked_out(client, db)
        await asked(client, ref)
        await deliver(client, callback(ref, 1001, PRICE_SUM))
        resp = await client.post(
            f"/api/v1/orders/{ref}/receipt", data={"phone": PHONE},
            files={"receipt": ("r.png", b"\x89PNG\r\n\x1a\n" + b"\0" * 64,
                               "image/png")})
        assert resp.status_code == 409

    async def test_the_operator_is_told_it_needs_no_checking(
            self, client, db, riki, telegram):
        ref = await checked_out(client, db)
        await asked(client, ref)
        await deliver(client, callback(ref, 1001, PRICE_SUM))
        [note] = good_news(telegram)
        assert ref in note
        assert "299 000 UZS" in note
        assert "Riki Pay" in note and "1001" in note
        assert "now paid" in note
        # Reference and money only, like everything sent to this chat (A76).
        assert CUSTOMER["name"] not in note
        assert "123" not in note.replace("299 000", "")
        assert alerts(telegram) == []

    async def test_both_amounts_are_said_when_they_differ(
            self, client, db, riki, telegram):
        riki.bump = 1
        ref = await checked_out(client, db)
        await asked(client, ref)
        resp = await deliver(client, callback(ref, 1001, PRICE_SUM + 1))
        assert resp.status_code == 200, resp.text
        [note] = good_news(telegram)
        assert "299 001 UZS" in note and "299 000" in note

    async def test_the_same_callback_again_changes_nothing(
            self, client, db, riki, telegram):
        """Riki Pay re-sends after 3, 10, 30 and 60 seconds unless it gets a
        200 — and may get one and re-send anyway."""
        ref = await checked_out(client, db)
        await asked(client, ref)
        body = callback(ref, 1001, PRICE_SUM)
        first = await deliver(client, body)
        again = await deliver(client, body)
        assert first.status_code == again.status_code == 200
        assert again.json()["duplicate"] is True
        order = await order_of(db, ref)
        events = (await db.execute(select(OrderEvent).where(
            OrderEvent.order_id == order.id))).scalars().all()
        assert [e.to_status for e in events].count("paid") == 1
        assert len((await db.execute(select(PdfArtifact).where(
            PdfArtifact.order_id == order.id))).scalars().all()) == 2
        assert len((await db.execute(select(PaymentEvent))).scalars().all()) == 1
        assert len(good_news(telegram)) == 1

    async def test_a_retry_finishes_what_the_first_delivery_did_not(
            self, client, db, riki, telegram):
        """The first delivery was written into the audit table and then the
        process died. Every later delivery is, by that table, a duplicate —
        and it is the only thing that will ever mark this order paid. What
        decides is the state of the request, not having seen the event."""
        ref = await checked_out(client, db)
        await asked(client, ref)
        body = callback(ref, 1001, PRICE_SUM)
        order = await order_of(db, ref)
        db.add(PaymentEvent(provider="rikipay", provider_event_id="1001",
                            order_id=order.id, method="pay", raw_payload=body,
                            received_at=datetime.now(UTC)))
        await db.commit()

        resp = await deliver(client, body)
        assert resp.status_code == 200, resp.text
        assert (await order_of(db, ref)).status == "rendered"
        assert len(good_news(telegram)) == 1

    async def test_money_for_a_request_whose_time_had_run_out_still_counts(
            self, client, db, riki, clock, telegram):
        """The customer paid the first amount after asking for a second.
        The money is on the card; the order is paid; the second request is
        closed and handed back."""
        ref = await checked_out(client, db)
        await asked(client, ref)
        clock(1000)
        await asked(client, ref)                       # 1002, 1001 closed
        resp = await deliver(client, callback(ref, 1001, PRICE_SUM))
        assert resp.status_code == 200, resp.text
        assert (await order_of(db, ref)).status == "rendered"
        first, second = await attempts_of(db, ref)
        assert first.status == "paid"
        assert (second.status, second.note) == (
            "closed", "another payment for this order was confirmed")
        assert riki.cancelled == ["1001", "1002"]
        assert alerts(telegram) == []

    async def test_a_payment_we_never_opened_is_accepted_on_its_amount(
            self, client, db, riki, telegram):
        """Our request timed out after Riki Pay had accepted it, or somebody
        made one for this order in Riki Pay's own panel. The signature says
        it is real; the amount still has to be this order's."""
        ref = await checked_out(client, db)
        resp = await deliver(client, callback(ref, "manual-9", PRICE_SUM + 1))
        assert resp.status_code == 200, resp.text
        assert (await order_of(db, ref)).status == "rendered"
        [attempt] = await attempts_of(db, ref)
        assert attempt.status == "paid"
        assert attempt.provider_payment_id == "manual-9"
        assert attempt.amount_minor == PRICE + 100
        assert "not opened by this server" in attempt.note

    @pytest.mark.parametrize("amount_sum", [PRICE_SUM - 1, 1,
                                            PRICE_SUM + svc.MAX_EXTRA_SUM + 1,
                                            PRICE_SUM * 2])
    async def test_a_payment_we_never_opened_for_another_amount_is_not(
            self, client, db, riki, telegram, amount_sum):
        await seeded(client, db)
        body = callback("UB-SEED2", "manual-9", amount_sum)
        resp = await deliver(client, body)
        assert resp.status_code == 400
        assert resp.json()["error"]["code"] == "AMOUNT_MISMATCH"
        assert (await order_of(db, "UB-SEED2")).status == "pending_payment"
        assert await attempts_of(db, "UB-SEED2") == []
        [alert] = alerts(telegram)
        assert "UB-SEED2" in alert and "does not match" in alert
        # Riki Pay re-sends a refused callback four times. One alert.
        for _ in range(4):
            assert (await deliver(client, body)).status_code == 400
        assert len(alerts(telegram)) == 1

    async def test_an_amount_that_is_not_the_requests_is_refused(
            self, client, db, riki, telegram):
        """Compared with what Riki Pay told us when the request was opened,
        which we wrote down then — never with what the callback says it
        asked for."""
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        resp = await deliver(client, callback("UB-SEED2", 1001, PRICE_SUM + 1))
        assert resp.status_code == 400
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert attempt.status == "open"
        assert (await order_of(db, "UB-SEED2")).status == "pending_payment"
        assert len(alerts(telegram)) == 1

    async def test_a_payment_opened_for_another_order_is_refused(
            self, client, db, riki, telegram):
        await seeded(client, db, "UB-ONE22")
        await seeded(client, db, "UB-TWO22")
        await asked(client, "UB-ONE22")                # payment 1001
        body = callback("UB-TWO22", 1001, PRICE_SUM)
        resp = await deliver(client, body)
        assert resp.status_code == 422
        [attempt] = await attempts_of(db, "UB-ONE22")
        assert attempt.status == "open"
        assert await attempts_of(db, "UB-TWO22") == []
        [alert] = alerts(telegram)
        assert "UB-TWO22" in alert and "another order" in alert
        await deliver(client, body)
        assert len(alerts(telegram)) == 1


# =====================================================================
# A cancel from Riki Pay
# =====================================================================

class TestACancelFromRikiPay:
    async def test_a_cancel_from_riki_pay_never_cancels_the_order(
            self, client, db, riki, telegram):
        """The time ran out. That ends the REQUEST. An order cancelled here
        would be every customer who took longer than the limit finding
        their order gone."""
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        resp = await deliver(client, callback("UB-SEED2", 1001, PRICE_SUM,
                                              status="cancel",
                                              reason="expired"))
        assert resp.status_code == 200
        assert resp.json()["order_status"] == "pending_payment"
        order = await order_of(db, "UB-SEED2")
        assert order.status == "pending_payment"
        events = (await db.execute(select(OrderEvent).where(
            OrderEvent.order_id == order.id))).scalars().all()
        assert [e.to_status for e in events if e.to_status == "cancelled"] == []
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert attempt.status == "closed"
        assert attempt.note == "closed by Riki Pay: expired"
        assert telegram == []

    async def test_the_customer_is_offered_a_new_request(self, client, db,
                                                         riki):
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        await deliver(client, callback("UB-SEED2", 1001, PRICE_SUM,
                                       status="cancel"))
        assert (await status_of(client, "UB-SEED2")
                )["pay_auto"] == {"state": "expired"}
        again = await asked(client, "UB-SEED2")
        assert again["state"] == "open"
        # Nothing left open to hand back first: Riki Pay closed it itself.
        assert riki.cancelled == []
        assert [a.provider_payment_id
                for a in await attempts_of(db, "UB-SEED2")] == ["1001", "1002"]

    async def test_a_cancel_for_a_payment_we_never_opened_is_only_noted(
            self, client, db, riki, telegram):
        await seeded(client, db)
        resp = await deliver(client, callback("UB-SEED2", 4242, PRICE_SUM,
                                              status="cancel"))
        assert resp.status_code == 200
        assert await attempts_of(db, "UB-SEED2") == []
        assert (await order_of(db, "UB-SEED2")).status == "pending_payment"
        assert telegram == []

    async def test_a_cancel_after_the_money_came_undoes_nothing(
            self, client, db, riki):
        await seeded(client, db, status="rendered", provider="dev")
        await asked(client, "UB-SEED2")
        await deliver(client, callback("UB-SEED2", 1001, PRICE_SUM))
        resp = await deliver(client, callback("UB-SEED2", 1001, PRICE_SUM,
                                              status="cancel"))
        assert resp.status_code == 200
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert attempt.status == "paid"
        assert (await status_of(client, "UB-SEED2")
                )["transfer_confirmed_at"] is not None

    async def test_money_after_a_cancel_still_counts(self, client, db, riki,
                                                     telegram):
        """Riki Pay said the request was over, and then that it was paid.
        The second one is the one about money."""
        await seeded(client, db, status="rendered", provider="dev")
        await asked(client, "UB-SEED2")
        await deliver(client, callback("UB-SEED2", 1001, PRICE_SUM,
                                       status="cancel"))
        resp = await deliver(client, callback("UB-SEED2", 1001, PRICE_SUM))
        assert resp.status_code == 200
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert attempt.status == "paid"
        assert len(good_news(telegram)) == 1


# =====================================================================
# Trust-first: the book is already being made
# =====================================================================

class TestTrustFirst:
    async def test_the_real_flow_end_to_end(self, client, db, riki, telegram,
                                            monkeypatch):
        """What the live server does today: the order is confirmed at
        checkout, the book is made, and the transfer is checked afterwards.
        Riki Pay does that check."""
        monkeypatch.setenv("AUTO_CONFIRM_ORDERS", "true")
        monkeypatch.setenv("PAY_CARD_NUMBER", "8600 9999 8888 7777")
        get_settings.cache_clear()
        book_id, headers = await ready_book(client, db)
        resp = await do_checkout(client, book_id, headers)
        assert resp.json()["order_status"] == "rendered"
        ref = resp.json()["human_ref"]
        telegram.clear()                    # the printer's message, not ours

        before = await status_of(client, ref)
        assert before["status"] == "rendered"
        assert before["pay_auto"] == {"state": "none"}
        assert before["receipt_accepted"] is True

        assert (await asked(client, ref))["state"] == "open"
        resp = await deliver(client, callback(ref, 1001, PRICE_SUM))
        assert resp.status_code == 200, resp.text
        assert resp.json()["order_status"] == "rendered"

        order = await order_of(db, ref)
        assert order.status == "rendered"
        assert order.provider == "dev"      # how it was confirmed at checkout
        events = (await db.execute(select(OrderEvent).where(
            OrderEvent.order_id == order.id))).scalars().all()
        assert [e.to_status for e in events].count("paid") == 1

        after = await status_of(client, ref)
        assert "pay_auto" not in after and "pay_card" not in after
        assert after["receipt_accepted"] is False
        assert after["transfer_confirmed_at"] is not None

        [note] = good_news(telegram)
        assert ref in note and "No need to look for this one" in note
        assert alerts(telegram) == []

    async def test_the_console_says_whether_the_money_still_has_to_be_found(
            self, client, db, riki, admin):
        await seeded(client, db, status="rendered", provider="dev")
        row = (await client.get("/api/v1/admin/orders", headers=AUTH)
               ).json()["orders"][0]
        assert row["awaiting_payment_check"] is True
        detail = (await client.get("/api/v1/admin/orders/UB-SEED2",
                                   headers=AUTH)).json()
        assert detail["awaiting_payment_check"] is True
        assert detail["transfer"] == {"offered": True, "confirmed_at": None,
                                      "confirmed_minor": None, "attempts": []}

        await asked(client, "UB-SEED2")
        await deliver(client, callback("UB-SEED2", 1001, PRICE_SUM))

        row = (await client.get("/api/v1/admin/orders", headers=AUTH)
               ).json()["orders"][0]
        assert row["awaiting_payment_check"] is False
        detail = (await client.get("/api/v1/admin/orders/UB-SEED2",
                                   headers=AUTH)).json()
        assert detail["awaiting_payment_check"] is False
        assert detail["transfer"]["confirmed_at"] is not None
        assert detail["transfer"]["confirmed_minor"] == PRICE
        [attempt] = detail["transfer"]["attempts"]
        assert attempt["status"] == "paid"
        assert attempt["payment_id"] == "1001"

    async def test_a_confirmed_payment_settles_only_the_price_it_was_asked_for(
            self, client, db, riki, admin):
        """Today a price changes only at a new checkout, and that starts a
        new round anyway. This holds the rule itself, for the day anything
        else changes a price: the money that came was for the old one, and
        the bill is owed again — to the customer's page and to the console."""
        order = await seeded(client, db, status="rendered", provider="dev")
        await asked(client, "UB-SEED2")
        await deliver(client, callback("UB-SEED2", 1001, PRICE_SUM))
        assert (await status_of(client, "UB-SEED2"))["transfer_confirmed_at"]

        order.amount_minor = PRICE + 10_000_000
        await db.commit()

        status = await status_of(client, "UB-SEED2")
        assert status["transfer_confirmed_at"] is None
        assert status["receipt_accepted"] is True
        assert "pay_auto" in status
        row = (await client.get("/api/v1/admin/orders", headers=AUTH)
               ).json()["orders"][0]
        assert row["awaiting_payment_check"] is True
        detail = (await client.get("/api/v1/admin/orders/UB-SEED2",
                                   headers=AUTH)).json()
        assert detail["transfer"]["confirmed_at"] is None
        # And asking again opens a request for the price as it now is.
        fresh = await asked(client, "UB-SEED2")
        assert fresh["state"] == "open"
        assert fresh["amount_minor"] == PRICE + 10_000_000
        assert riki.created[-1]["amount"] == PRICE_SUM + 100_000

    async def test_sending_the_order_on_closes_what_is_still_open(
            self, client, db, riki, admin):
        """From there the customer is shown no card, so no request for money
        may stay open behind their back either."""
        await seeded(client, db, status="rendered", provider="dev")
        await asked(client, "UB-SEED2")
        resp = await client.post("/api/v1/admin/orders/UB-SEED2/status",
                                 headers=AUTH,
                                 json={"target": "sent_to_production"})
        assert resp.status_code == 200, resp.text
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert attempt.status == "closed"
        assert "sent to production" in attempt.note
        assert riki.cancelled == ["1001"]

    async def test_money_after_the_order_went_on_is_recorded_and_flagged(
            self, client, db, riki, admin, telegram):
        """The operator checked the bank and sent the book to the printer.
        Then Riki Pay confirms a transfer. The same money they saw, or a
        second one? That is theirs to say — never guessed here."""
        riki.cancel_status = 409             # Riki Pay had already matched it
        await seeded(client, db, status="rendered", provider="dev")
        await asked(client, "UB-SEED2")
        await client.post("/api/v1/admin/orders/UB-SEED2/status",
                          headers=AUTH, json={"target": "sent_to_production"})
        telegram.clear()
        body = callback("UB-SEED2", 1001, PRICE_SUM)
        resp = await deliver(client, body)
        assert resp.status_code == 200       # so Riki Pay stops re-sending
        assert (await order_of(db, "UB-SEED2")).status == "sent_to_production"
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert attempt.status == "unexpected"
        assert attempt.paid_at is not None
        [alert] = alerts(telegram)
        assert "after this order went on to production" in alert
        assert "299 000 UZS" in alert
        assert good_news(telegram) == []
        await deliver(client, body)
        assert len(alerts(telegram)) == 1
        detail = (await client.get("/api/v1/admin/orders/UB-SEED2",
                                   headers=AUTH)).json()
        assert detail["transfer"]["confirmed_at"] is None
        assert detail["transfer"]["attempts"][0]["status"] == "unexpected"


# =====================================================================
# Confirmed by hand, cancelled, checked out again
# =====================================================================

class TestByHand:
    async def test_confirming_by_hand_closes_the_request(self, client, db,
                                                         riki, admin,
                                                         monkeypatch):
        """Otherwise the customer would go on being shown a card and a clock
        for a transfer that has just been confirmed."""
        monkeypatch.setenv("PAY_CARD_NUMBER", "8600 9999 8888 7777")
        get_settings.cache_clear()
        ref = await checked_out(client, db)
        await asked(client, ref)
        resp = await client.post(f"/api/v1/admin/orders/{ref}/confirm-payment",
                                 headers=AUTH)
        assert resp.status_code == 200, resp.text
        assert resp.json()["provider"] == "card-transfer"
        assert resp.json()["awaiting_payment_check"] is False
        [attempt] = await attempts_of(db, ref)
        assert (attempt.status, attempt.note) == (
            "closed", "the transfer was confirmed by hand")
        assert riki.cancelled == ["1001"]
        status = await status_of(client, ref)
        assert "pay_auto" not in status
        assert "pay_card" not in status
        assert status["receipt_accepted"] is False
        assert await asked(client, ref) is None

    async def test_riki_pay_confirming_it_afterwards_is_flagged_not_applied(
            self, client, db, riki, admin, telegram):
        """Most likely the same money the operator just saw. Possibly a
        second transfer. The order is already paid either way, so nothing
        moves — and a person is told once."""
        riki.cancel_status = 409
        ref = await checked_out(client, db)
        await asked(client, ref)
        await client.post(f"/api/v1/admin/orders/{ref}/confirm-payment",
                          headers=AUTH)
        telegram.clear()
        body = callback(ref, 1001, PRICE_SUM)
        resp = await deliver(client, body)
        assert resp.status_code == 200
        order = await order_of(db, ref)
        assert order.provider == "card-transfer"
        events = (await db.execute(select(OrderEvent).where(
            OrderEvent.order_id == order.id))).scalars().all()
        assert [e.to_status for e in events].count("paid") == 1
        [attempt] = await attempts_of(db, ref)
        assert attempt.status == "unexpected"
        [alert] = alerts(telegram)
        assert "second card transfer may have arrived" in alert
        await deliver(client, body)
        assert len(alerts(telegram)) == 1

    async def test_cancelling_the_order_closes_the_request(self, client, db,
                                                           riki):
        ref = await checked_out(client, db)
        await asked(client, ref)
        order = await order_of(db, ref)
        await cancel_order(db, order.id, note="customer declined on the call")
        [attempt] = await attempts_of(db, ref)
        assert (attempt.status, attempt.note) == (
            "closed", "the order was cancelled")
        assert riki.cancelled == ["1001"]
        assert "pay_auto" not in await status_of(client, ref)

    async def test_riki_pay_being_unreachable_does_not_stop_a_confirmation(
            self, client, db, riki, admin):
        """Telling Riki Pay a request is finished with is tidying ITS books.
        Nothing here waits for the answer — least of all the operator
        confirming a transfer they can see in the bank."""
        ref = await checked_out(client, db)
        await asked(client, ref)
        riki.down = True
        resp = await client.post(f"/api/v1/admin/orders/{ref}/confirm-payment",
                                 headers=AUTH)
        assert resp.status_code == 200, resp.text
        assert (await order_of(db, ref)).status == "rendered"
        [attempt] = await attempts_of(db, ref)
        assert attempt.status == "closed"
        assert riki.cancelled == ["1001"]            # it was tried

    async def test_riki_pay_being_unreachable_does_not_stop_a_cancellation(
            self, client, db, riki):
        ref = await checked_out(client, db)
        await asked(client, ref)
        riki.down = True
        order = await order_of(db, ref)
        await cancel_order(db, order.id, note="customer declined on the call")
        assert (await order_of(db, ref)).status == "cancelled"
        [attempt] = await attempts_of(db, ref)
        assert attempt.status == "closed"

    async def test_money_for_a_cancelled_order_is_recorded_and_flagged(
            self, client, db, riki, telegram):
        riki.cancel_status = 409
        ref = await checked_out(client, db)
        await asked(client, ref)
        order = await order_of(db, ref)
        await cancel_order(db, order.id, note="customer declined on the call")
        resp = await deliver(client, callback(ref, 1001, PRICE_SUM))
        assert resp.status_code == 200
        assert (await order_of(db, ref)).status == "cancelled"
        [attempt] = await attempts_of(db, ref)
        assert attempt.status == "unexpected"
        [alert] = alerts(telegram)
        assert "cancelled order" in alert and "refund" in alert


class TestANewCheckout:
    """An order cancelled and checked out again is the same row (A33), so
    "this order was paid" has to mean "since it was last checked out"."""

    async def test_a_payment_for_the_last_checkout_does_not_pay_this_one(
            self, client, db, riki):
        book_id, headers = await ready_book(client, db)
        ref = (await do_checkout(client, book_id, headers)).json()["human_ref"]
        await asked(client, ref)
        await deliver(client, callback(ref, 1001, PRICE_SUM))
        assert (await status_of(client, ref))["transfer_confirmed_at"]

        order = await order_of(db, ref)
        await cancel_order(db, order.id, note="refunded, customer re-ordering")
        again = await do_checkout(client, book_id, headers)
        assert again.status_code == 201, again.text
        assert again.json()["human_ref"] == ref

        status = await status_of(client, ref)
        assert status["status"] == "pending_payment"
        assert status["transfer_confirmed_at"] is None
        assert status["pay_auto"] == {"state": "none"}
        assert status["receipt_accepted"] is True
        fresh = await asked(client, ref)
        assert fresh["state"] == "open"
        assert [a.status for a in await attempts_of(db, ref)] == ["paid",
                                                                  "open"]
        # And Riki Pay re-sending the OLD confirmation changes nothing.
        resp = await deliver(client, callback(ref, 1001, PRICE_SUM))
        assert resp.status_code == 200
        assert (await order_of(db, ref)).status == "pending_payment"

    async def test_late_money_for_the_old_request_pays_the_same_price(
            self, client, db, riki, telegram):
        """Cancelled, checked out again at the same price, and the customer
        then pays the amount from the first time. It is this order, this
        price, and the money is on the card."""
        riki.cancel_status = 409
        book_id, headers = await ready_book(client, db)
        ref = (await do_checkout(client, book_id, headers)).json()["human_ref"]
        await asked(client, ref)                               # 1001
        order = await order_of(db, ref)
        await cancel_order(db, order.id, note="changed their mind")
        await do_checkout(client, book_id, headers)
        await asked(client, ref)                               # 1002
        resp = await deliver(client, callback(ref, 1001, PRICE_SUM))
        assert resp.status_code == 200, resp.text
        assert (await order_of(db, ref)).status == "rendered"
        old, new = await attempts_of(db, ref)
        assert old.status == "paid"
        assert new.status == "closed"
        assert alerts(telegram) == []
        assert len(good_news(telegram)) == 1

    async def test_money_for_an_old_price_settles_nothing_by_itself(
            self, client, db, riki, telegram):
        """Real money, recorded, and a person is told — but it does not
        close a bill of a different size."""
        order = await seeded(client, db)
        await asked(client, "UB-SEED2")
        # What cancelling and checking out again at a new price leaves.
        [attempt] = await attempts_of(db, "UB-SEED2")
        attempt.status = "closed"
        order.amount_minor = PRICE + 10_000_000
        order.preview_confirmed_at = datetime.now(UTC)
        await db.commit()

        resp = await deliver(client, callback("UB-SEED2", 1001, PRICE_SUM))
        assert resp.status_code == 200
        assert (await order_of(db, "UB-SEED2")).status == "pending_payment"
        [attempt] = await attempts_of(db, "UB-SEED2")
        assert attempt.status == "unexpected"
        [alert] = alerts(telegram)
        assert "old price" in alert
        assert "299 000 UZS" in alert and "399 000 UZS" in alert
        status = await status_of(client, "UB-SEED2")
        assert status["transfer_confirmed_at"] is None
        assert status["pay_auto"] == {"state": "none"}
        assert status["receipt_accepted"] is True


# =====================================================================
# What the operator can see
# =====================================================================

class TestWhatTheOperatorSees:
    async def test_nothing_at_all_for_an_order_it_never_touched(
            self, client, db, admin):
        await seeded(client, db)
        detail = (await client.get("/api/v1/admin/orders/UB-SEED2",
                                   headers=AUTH)).json()
        assert detail["transfer"] is None
        assert detail["awaiting_payment_check"] is True

    async def test_every_request_newest_first(self, client, db, riki, admin,
                                              clock):
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        clock(1000)
        await asked(client, "UB-SEED2")
        detail = (await client.get("/api/v1/admin/orders/UB-SEED2",
                                   headers=AUTH)).json()
        assert [(a["payment_id"], a["status"])
                for a in detail["transfer"]["attempts"]] == [
            ("1002", "open"), ("1001", "closed")]
        assert detail["transfer"]["attempts"][1]["note"] == "its time ran out"

    async def test_riki_pay_failing_is_said_in_the_console(
            self, client, db, riki, admin, clock):
        """It is silent by design — the customer is simply shown the manual
        card — so the panel is the only place it is ever said. One row, and
        only while the MOST RECENT request failed."""
        riki.down = True
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        items = (await client.get("/api/v1/admin/attention", headers=AUTH)
                 ).json()["items"]
        [item] = [i for i in items if i["kind"] == "payments"]
        assert item["human_ref"] == "UB-SEED2"
        assert "manual card" in item["summary"]
        assert "no answer" in item["detail"]

        riki.down = False
        clock(svc.RETRY_AFTER_FAILURE_S + 1)
        await asked(client, "UB-SEED2")
        items = (await client.get("/api/v1/admin/attention", headers=AUTH)
                 ).json()["items"]
        assert [i for i in items if i["kind"] == "payments"] == []

    async def test_an_old_failure_is_not_news(self, client, db, riki):
        riki.down = True
        await seeded(client, db)
        await asked(client, "UB-SEED2")
        assert len(await svc.trouble(db)) == 1
        later = datetime.now(UTC) + svc.RECENT_FAILURE + timedelta(minutes=1)
        assert await svc.trouble(db, later) == []

    async def test_half_a_configuration_is_reported(self, client, db, admin,
                                                    monkeypatch):
        _switch_on(monkeypatch, RIKIPAY_SHOP_KEY="")
        items = (await client.get("/api/v1/admin/attention", headers=AUTH)
                 ).json()["items"]
        [item] = [i for i in items if "Riki Pay" in i["summary"]]
        assert "half set up" in item["summary"]
        assert KEY not in json.dumps(items)

    async def test_keys_offered_to_nobody_are_reported(self, client, db,
                                                       admin, monkeypatch):
        _switch_on(monkeypatch, RIKIPAY_LIVE="false", RIKIPAY_TEST_PHONES=" , ")
        items = (await client.get("/api/v1/admin/attention", headers=AUTH)
                 ).json()["items"]
        [item] = [i for i in items if "Riki Pay" in i["summary"]]
        assert "offered to nobody" in item["summary"]

    @pytest.mark.parametrize("env", [
        {}, {"RIKIPAY_LIVE": "false", "RIKIPAY_TEST_PHONES": "+998901234567"},
        {"RIKIPAY_SHOP_ID": "", "RIKIPAY_SHOP_KEY": ""},
    ])
    async def test_a_sound_configuration_reports_nothing(
            self, client, db, admin, monkeypatch, env):
        _switch_on(monkeypatch, **env)
        items = (await client.get("/api/v1/admin/attention", headers=AUTH)
                 ).json()["items"]
        assert [i for i in items if "Riki Pay" in i["summary"]] == []

    def test_a_note_that_never_arrived_is_explained(self):
        from app.services.attention import UNDELIVERED_MEANING
        from app.services.outbox import HANDLERS, TOPIC_ORDER_TRANSFER

        assert TOPIC_ORDER_TRANSFER in HANDLERS
        assert "Riki Pay" in UNDELIVERED_MEANING[TOPIC_ORDER_TRANSFER]


# =====================================================================
# The door itself
# =====================================================================

class TestTheDoor:
    async def test_it_is_throttled_and_does_not_eat_the_status_pages_allowance(
            self, client, db, riki, monkeypatch):
        """Guessing reference × phone through this door is the same attack
        as through the status page (A77). It has half that page's limit,
        and its own count — the page already spends its whole allowance
        polling, and this must not be the request that gets refused."""
        await seeded(client, db)
        monkeypatch.setenv("RATE_LIMIT_ENABLED", "true")
        monkeypatch.setenv("RATE_LIMIT_ORDER_STATUS_PER_MIN", "8")
        get_settings.cache_clear()
        limiter.reset()
        try:
            for _ in range(8):
                assert (await client.get("/api/v1/orders/UB-SEED2",
                                         params={"phone": PHONE})
                        ).status_code == 200
            codes = [(await ask(client, "UB-SEED2")).status_code
                     for _ in range(6)]
            assert codes == [200, 200, 200, 200, 429, 429]
        finally:
            limiter.reset()
            get_settings.cache_clear()

    async def test_riki_pay_is_not_a_provider_the_checkout_starts(
            self, client, db, riki):
        """A request starts a clock, so it is opened from the order page,
        when the customer is looking — never at checkout."""
        book_id, headers = await ready_book(client, db)
        resp = await do_checkout(client, book_id, headers)
        assert resp.json()["payment"]["providers_available"] == ["dev"]
        assert riki.requests == []


# =====================================================================
# Two at once (needs a database with row locks)
# =====================================================================

def _has_row_locks(db) -> bool:
    return db.bind.dialect.name == "postgresql"


class TestTwoAtOnce:
    async def test_two_tabs_asking_together_open_one_request(
            self, client, db, riki):
        if not _has_row_locks(db):
            pytest.skip("SQLite has no row locks; production is PostgreSQL")
        riki.delay = 0.3
        await seeded(client, db)
        first, second = await asyncio.gather(ask(client, "UB-SEED2"),
                                             ask(client, "UB-SEED2"))
        assert first.status_code == second.status_code == 200
        assert len(riki.created) == 1
        assert first.json()["pay_auto"]["amount_minor"] == \
            second.json()["pay_auto"]["amount_minor"]
        assert len(await attempts_of(db, "UB-SEED2")) == 1

    async def test_a_callback_and_its_own_retry_pay_the_order_once(
            self, client, db, riki, telegram):
        if not _has_row_locks(db):
            pytest.skip("SQLite has no row locks; production is PostgreSQL")
        ref = await checked_out(client, db)
        await asked(client, ref)
        body = callback(ref, 1001, PRICE_SUM)
        results = await asyncio.gather(*(deliver(client, body)
                                         for _ in range(3)))
        assert [r.status_code for r in results] == [200, 200, 200]
        order = await order_of(db, ref)
        events = (await db.execute(select(OrderEvent).where(
            OrderEvent.order_id == order.id))).scalars().all()
        assert [e.to_status for e in events].count("paid") == 1
        assert len(good_news(telegram)) == 1
