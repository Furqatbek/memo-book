"""Riki Pay on an order (A114): asking for a payment, and hearing it was made.

`app/payments/rikipay.py` is the wire. This is what an order does about it,
and it is built on one idea: **a request for money is not the order.**

Riki Pay recognises a transfer by its amount, inside a time limit. So an
order can have any number of requests over its life — the customer looked at
the card last night, the time ran out, they came back this morning — and
each is a `PaymentAttempt` row. The order's own status is moved by exactly
one thing here, a signed `paid` for an order that is still waiting, and it
moves through the same `mark_paid` an operator's click goes through.

What this never does:

* **cancel an order.** A `cancel` from Riki Pay ends a request. The generic
  webhook path treats a provider cancel as the order being called off, which
  is right for an acquirer and would be a disaster here: every customer who
  took longer than the time limit would find their order gone.
* **trust an amount it is told.** A callback's amount is compared with the
  amount Riki Pay gave us when the request was opened, which we wrote down
  then. A payment we have no record of opening is accepted only inside a
  narrow window above the order's own price.
* **get in the way.** Riki Pay not answering, refusing, or answering in a
  shape nobody promised all end the same way: the customer is shown the
  manual card and the operator confirms by hand, which is how every order
  was paid before this existed.

Money that arrives where it was not expected — an order already confirmed,
already cancelled, already at the printer — is still recorded, and a person
is told. It is never dropped and never guessed at.
"""
import uuid
from datetime import UTC, datetime, timedelta
from enum import StrEnum

import structlog
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app import queue
from app.domain.errors import AmountMismatch, DomainError, ErrorCode
from app.domain.states import OrderStatus
from app.models.order import Order
from app.models.payment import PaymentAttempt
from app.payments import rikipay as api
from app.payments.base import ParsedEvent

log = structlog.get_logger()


class AttemptStatus(StrEnum):
    OPEN = "open"        # the customer has a card, an amount and a clock
    PAID = "paid"        # Riki Pay saw the money, and the order was waiting
    #                      for exactly that. Never changed again.
    # Riki Pay saw the money and the order was NOT waiting for it: already
    # confirmed, already cancelled, already at the printer, or priced
    # differently by now. Just as real, and kept — but it settles nothing by
    # itself, and a person was told. Never changed again either.
    UNEXPECTED = "unexpected"
    CLOSED = "closed"    # finished without money: time, a cancel, a newer one
    FAILED = "failed"    # Riki Pay never gave us one to show


# How far above the order's price the amount to transfer may be. Riki Pay
# adds a soʼm or two to tell equal prices apart; this is the ceiling on
# "or two". Above it the customer is being asked for a different price than
# the one they agreed to, and they get the manual card at the real one.
MAX_EXTRA_SUM = 100

# After Riki Pay fails to produce a request, do not ask again for this order
# for a while: the customer reloading the page must not wait out the same
# timeout every time.
RETRY_AFTER_FAILURE_S = 120

# The clock the customer sees ends this long before Riki Pay's own. A
# transfer made with five seconds showing still has to reach the bank and
# come back as a message.
EXPIRY_MARGIN_S = 30

# A time limit shorter than this is not one anybody can pay inside, so it is
# more likely to be a number in a unit we did not expect than a real limit.
# No clock is shown for it and the request stays open until Riki Pay says
# otherwise — which is the safe reading either way.
SHORTEST_BELIEVABLE_LIMIT_S = 120
LONGEST_LIMIT_S = 7 * 24 * 3600

# What the console and the attention panel look back over.
RECENT_FAILURE = timedelta(hours=24)


def _now() -> datetime:
    return datetime.now(UTC)


def _aware(value: datetime | None) -> datetime | None:
    """SQLite hands back naive datetimes, Postgres aware ones."""
    if value is None or value.tzinfo is not None:
        return value
    return value.replace(tzinfo=UTC)


# ---------- who, and what is already known ----------

def offered(order: Order) -> bool:
    """Is this order one Riki Pay is used for at all?

    Whole soʼm only: Riki Pay has no smaller unit, and rounding a price to
    fit a payment method is not something to do quietly.
    """
    return (api.offered_to(order.customer_phone)
            and order.currency == "UZS"
            and order.amount_minor > 0
            and order.amount_minor % api.MINOR_PER_SUM == 0)


async def attempts_for(session: AsyncSession,
                       order_id: uuid.UUID) -> list[PaymentAttempt]:
    return list((await session.execute(
        select(PaymentAttempt)
        .where(PaymentAttempt.order_id == order_id,
               PaymentAttempt.provider == api.NAME)
        .order_by(PaymentAttempt.created_at)
    )).scalars())


def _round_start(order: Order) -> datetime:
    """When the checkout this order is CURRENTLY on began.

    An order cancelled and checked out again is the same row (A33), so
    "this order was paid" has to mean "since it was last checked out". The
    preview is confirmed at every checkout and at nothing else, which makes
    its timestamp exactly that moment.
    """
    return _aware(order.preview_confirmed_at)


def _settles(order: Order, paid_at: datetime | None,
             requested_minor: int) -> bool:
    """Does a payment Riki Pay confirmed settle what this order owes NOW?

    Since the current checkout, and for the current price. Money that came
    for an earlier checkout's price is real money — it is recorded and a
    person is told — but it does not close a bill of a different size.
    """
    return (paid_at is not None
            and _aware(paid_at) >= _round_start(order)
            and requested_minor == order.amount_minor)


def _confirmed_among(order: Order,
                     attempts: list[PaymentAttempt]) -> PaymentAttempt | None:
    paid = [a for a in attempts
            if a.status == AttemptStatus.PAID.value
            and _settles(order, a.paid_at, a.requested_minor)]
    return paid[-1] if paid else None


async def confirmed(session: AsyncSession,
                    order: Order) -> PaymentAttempt | None:
    """The payment Riki Pay confirmed for this checkout, if it has."""
    return _confirmed_among(order, await attempts_for(session, order.id))


async def confirmed_order_ids(session: AsyncSession,
                              orders: list[Order]) -> set[uuid.UUID]:
    """The same answer for a page of orders, in one query."""
    if not orders:
        return set()
    by_id = {o.id: o for o in orders}
    rows = (await session.execute(
        select(PaymentAttempt.order_id, PaymentAttempt.paid_at,
               PaymentAttempt.requested_minor)
        .where(PaymentAttempt.order_id.in_(by_id),
               PaymentAttempt.provider == api.NAME,
               PaymentAttempt.status == AttemptStatus.PAID.value)
    )).all()
    return {order_id for order_id, paid_at, requested in rows
            if _settles(by_id[order_id], paid_at, requested)}


# ---------- what the order page is told ----------

def _run_out(attempt: PaymentAttempt, now: datetime) -> bool:
    if attempt.expires_at is None:
        return False
    return now >= _aware(attempt.expires_at) - timedelta(seconds=EXPIRY_MARGIN_S)


def _open_view(order: Order, attempt: PaymentAttempt, now: datetime) -> dict:
    left = None
    if attempt.expires_at is not None:
        left = max(0, int((_aware(attempt.expires_at) - now).total_seconds())
                   - EXPIRY_MARGIN_S)
    return {
        "state": "open",
        # The EXACT amount to transfer, and how far it is above the price —
        # said out loud on the page, because a customer charged two soʼm
        # more than they were quoted is owed the reason.
        "amount_minor": attempt.amount_minor,
        "extra_minor": attempt.amount_minor - order.amount_minor,
        "card": {"number": attempt.card_number,
                 "holder": attempt.card_holder or ""},
        # Riki Pay's own page for this same payment, or null. An extra, not
        # the way to pay: everything needed is in the lines above.
        "pay_url": attempt.pay_url,
        # Counted here rather than sent as a time for the page to subtract
        # from: a phone whose clock is ten minutes out would otherwise show
        # ten minutes that do not exist.
        "seconds_left": left,
    }


def _just_failed(attempt: PaymentAttempt, now: datetime) -> bool:
    return (attempt.status == AttemptStatus.FAILED.value
            and now - _aware(attempt.created_at)
            < timedelta(seconds=RETRY_AFTER_FAILURE_S))


def _current(order: Order,
             attempts: list[PaymentAttempt]) -> PaymentAttempt | None:
    start = _round_start(order)
    mine = [a for a in attempts if _aware(a.created_at) >= start]
    return mine[-1] if mine else None


def _view(order: Order, attempts: list[PaymentAttempt], now: datetime) -> dict:
    last = _current(order, attempts)
    if last is None:
        return {"state": "none"}
    if last.status == AttemptStatus.OPEN.value:
        if _run_out(last, now):
            return {"state": "expired"}
        return _open_view(order, last, now)
    if last.status == AttemptStatus.FAILED.value:
        return {"state": "unavailable" if _just_failed(last, now) else "none"}
    # Closed: by time, by Riki Pay, or because somebody cancelled it there.
    # (A PAID one is never asked about: an order whose payment is confirmed
    # owes nothing, and this is only consulted for orders that still do.)
    return {"state": "expired"}


async def public_state(session: AsyncSession, order: Order,
                       now: datetime | None = None) -> dict:
    """Where this order's Riki Pay request stands, for the order page.

    Read-only on purpose — the page asks every three seconds. Opening a
    request is `start`, which the page calls once and the customer calls by
    pressing a button.
    """
    return _view(order, await attempts_for(session, order.id), now or _now())


# ---------- opening a request ----------

def _close(attempt: PaymentAttempt, now: datetime, why: str) -> None:
    attempt.status = AttemptStatus.CLOSED.value
    attempt.closed_at = now
    attempt.note = why


async def cancel_remote(payment_ids: list[str | None]) -> None:
    """Tell Riki Pay these are finished with.

    Always AFTER the commit that closed them here, and with no row locked:
    if Riki Pay answers a cancel by calling our webhook before it answers
    us, that call must find the door open. Never able to fail anything.
    """
    for payment_id in payment_ids:
        if payment_id:
            await api.cancel_payment(payment_id)


def _return_url() -> str | None:
    """Where Riki Pay's own page sends the customer back to: the order page.

    Without the reference in it, on purpose. The order page opens the order
    this browser placed, which is the one whose link was just followed; a
    reference in a URL handed to another service is a reference in that
    service's logs. An absolute link or nothing (`public_links`): a relative
    one means nothing to Riki Pay.
    """
    from app.services import public_links

    base = public_links.base_url()
    return f"{base}/editor/#order" if base else None


def _deadline(asked_at: datetime, expires_in_s: int | None,
              order_ref: str) -> datetime | None:
    if expires_in_s is None:
        return None
    if expires_in_s < SHORTEST_BELIEVABLE_LIMIT_S:
        log.warning("rikipay.odd_time_limit", order=order_ref,
                    expires_in=expires_in_s)
        return None
    return asked_at + timedelta(seconds=min(expires_in_s, LONGEST_LIMIT_S))


async def _locked(session: AsyncSession, order: Order) -> Order:
    """The order's row, locked until this transaction ends, and read again.

    Everything here that DECIDES something about an order's payment — open
    a request, apply a callback — does it holding this. Two tabs asking at
    once, a callback and its own retry, a callback and a request still being
    opened: each pair queues up instead of both acting on what they read.
    (SQLite has no row locks and ignores the request; it also has one
    writer, and is not what production runs on.)
    """
    return (await session.execute(
        select(Order).where(Order.id == order.id).with_for_update()
        .execution_options(populate_existing=True)
    )).scalar_one()


def _standing(order: Order, attempts: list[PaymentAttempt],
              now: datetime) -> dict | None:
    """The answer that needs nothing asked of Riki Pay, if there is one."""
    last = _current(order, attempts)
    if last is None:
        return None
    if last.status == AttemptStatus.OPEN.value and not _run_out(last, now):
        return _open_view(order, last, now)
    if _just_failed(last, now):
        return {"state": "unavailable"}
    return None


async def _failed(session: AsyncSession, order: Order, asked_at: datetime,
                  why: str, cancel: str | None = None) -> dict:
    """Riki Pay gave us nothing we can show. Written down, so the page stops
    asking for a while and the operator can see why; then the customer gets
    the manual card."""
    session.add(PaymentAttempt(
        order_id=order.id, provider=api.NAME, provider_payment_id=None,
        status=AttemptStatus.FAILED.value,
        requested_minor=order.amount_minor, created_at=asked_at,
        note=why[:500]))
    await session.commit()
    log.warning("rikipay.create_failed", order=order.human_ref, reason=why)
    await cancel_remote([cancel])
    return {"state": "unavailable"}


async def start(session: AsyncSession, order: Order) -> dict | None:
    """Make sure this order has a live request, and say what to show.

    Idempotent while one is live: pressing twice, or two tabs, get the same
    card and the same amount. `None` means Riki Pay has nothing to do with
    this order right now — it is not offered it, or it owes nothing.

    The caller holds the order row locked (`orders.order_for_payment`), so
    two of these for one order queue up rather than each opening a request.
    """
    from app.services.orders import payment_outstanding

    if not offered(order) or not await payment_outstanding(session, order):
        return None

    now = _now()
    attempts = await attempts_for(session, order.id)
    answer = _standing(order, attempts, now)
    if answer is not None:
        return answer

    # One live request per order. Whatever is still open has run out of time
    # by our clock; it is closed here and at Riki Pay BEFORE the new one is
    # asked for, or the new one would be given a different amount just to
    # tell it apart from its own predecessor.
    stale = [a for a in attempts if a.status == AttemptStatus.OPEN.value]
    if stale:
        for attempt in stale:
            _close(attempt, now, "its time ran out")
        await session.commit()          # this lets go of the order's row…
        await cancel_remote([a.provider_payment_id for a in stale])
        # …so it is taken again, and the question asked again: somebody may
        # have been quicker, or the money may have just arrived.
        order = await _locked(session, order)
        if not await payment_outstanding(session, order):
            return None
        attempts = await attempts_for(session, order.id)
        answer = _standing(order, attempts, _now())
        if answer is not None:
            return answer

    order_sum = order.amount_minor // api.MINOR_PER_SUM
    asked_at = _now()
    try:
        created = await api.create_payment(order_sum, order.human_ref,
                                           return_url=_return_url())
    except api.RikiPayError as exc:
        return await _failed(session, order, asked_at, str(exc),
                             cancel=exc.payment_id)
    extra = created.amount_sum - order_sum
    if not 0 <= extra <= MAX_EXTRA_SUM:
        # Not the price this customer agreed to. They are shown the manual
        # card at the real one, and the request is handed back.
        return await _failed(
            session, order, asked_at,
            f"Riki Pay asked for {created.amount_sum} soʼm for an order of "
            f"{order_sum}", cancel=created.payment_id)

    # Is this a request we already have a row for? Two ways it can be: Riki
    # Pay's own callback for it arrived before its answer to us did; or Riki
    # Pay hands back the request it already has open for an order, rather
    # than making a second one.
    attempt = (await session.execute(
        select(PaymentAttempt)
        .where(PaymentAttempt.provider == api.NAME,
               PaymentAttempt.provider_payment_id == created.payment_id)
    )).scalar_one_or_none()
    if attempt is not None and attempt.order_id != order.id:
        # Never cancelled at Riki Pay: it is somebody else's live request.
        return await _failed(
            session, order, asked_at,
            f"Riki Pay answered with payment {created.payment_id}, which "
            "belongs to another order")
    if attempt is not None and attempt.status == AttemptStatus.PAID.value:
        return (None if not await payment_outstanding(session, order)
                else await public_state(session, order))
    if attempt is None:
        attempt = PaymentAttempt(order_id=order.id, provider=api.NAME,
                                 provider_payment_id=created.payment_id)
        session.add(attempt)
    attempt.status = AttemptStatus.OPEN.value
    attempt.requested_minor = order.amount_minor
    attempt.amount_minor = created.amount_sum * api.MINOR_PER_SUM
    attempt.card_number = created.card_number
    attempt.card_holder = created.card_holder
    attempt.pay_url = created.pay_url
    attempt.expires_at = _deadline(asked_at, created.expires_in_s,
                                   order.human_ref)
    attempt.created_at = asked_at
    attempt.closed_at = None
    attempt.note = None
    attempt.raw = created.raw
    try:
        await session.commit()
    except IntegrityError:
        # Only without row locks (SQLite): the callback wrote this payment's
        # row between our looking and our writing. Whatever it decided
        # stands.
        await session.rollback()
        await session.refresh(order)
        return (None if not await payment_outstanding(session, order)
                else await public_state(session, order))
    # The first real answer is the first time anybody sees what Riki Pay
    # actually sends, so its shape goes in the log (never its key, and never
    # the link to its page — only whether there was one we could use).
    log.info("rikipay.created", order=order.human_ref,
             payment_id=created.payment_id, amount=created.amount_sum,
             expires_in=created.expires_in_s, answer=sorted(created.raw),
             pay_page=created.pay_url is not None)
    return _open_view(order, attempt, _now())


async def release(session: AsyncSession, order: Order, why: str) -> list[str]:
    """This order no longer wants money through Riki Pay — it was confirmed
    by hand, or cancelled. Close what is open, in the CALLER'S transaction,
    and hand back what to cancel at Riki Pay once that has committed.

    Without it a customer whose transfer the operator had just confirmed
    would go on being shown a card and a clock.
    """
    now = _now()
    released = []
    for attempt in await attempts_for(session, order.id):
        if attempt.status == AttemptStatus.OPEN.value:
            _close(attempt, now, why)
            released.append(attempt.provider_payment_id)
    return released


# ---------- hearing from Riki Pay ----------

def _ok(order: Order, duplicate: bool) -> dict:
    return {"status": "ok", "order_status": order.status,
            "duplicate": duplicate}


def _sum(amount_minor: int | None) -> str:
    from app.services.telegram import format_amount

    return f"{format_amount(amount_minor or 0)} UZS"


def _tell_operator(session: AsyncSession, order: Order, reason: str,
                   detail: str) -> None:
    from app.services import outbox

    outbox.enqueue(session, outbox.TOPIC_ORDER_ATTENTION,
                   outbox.attention_payload(order, reason, detail))


async def _deliver_if_eager(session: AsyncSession) -> None:
    from app.services import outbox

    if queue.eager():
        await outbox.deliver_pending(session)


async def settle(session: AsyncSession, order: Order, event: ParsedEvent,
                 duplicate: bool) -> dict:
    """A signed callback, already recorded once in the audit table.

    `duplicate` says Riki Pay has sent this before. It is NOT a reason to do
    nothing: if the first delivery died half way, the retry is the only
    thing that will ever finish the job. What decides is the state — a
    request already marked paid is left alone, whoever asks.
    """
    order = await _locked(session, order)
    attempt = (await session.execute(
        select(PaymentAttempt)
        .where(PaymentAttempt.provider == api.NAME,
               PaymentAttempt.provider_payment_id == event.event_id)
        .execution_options(populate_existing=True)
    )).scalar_one_or_none()

    if attempt is not None and attempt.order_id != order.id:
        # Correctly signed, and naming a payment we opened for somebody
        # else's order. Nothing is touched.
        if not duplicate:
            _tell_operator(
                session, order,
                "Riki Pay named a payment that belongs to another order",
                f"Payment {event.event_id}. Nothing was changed.")
            await session.commit()
            await _deliver_if_eager(session)
        raise DomainError(ErrorCode.VALIDATION_ERROR,
                          "this payment was opened for a different order")

    if event.method == "cancel":
        return await _closed_by_riki_pay(session, order, attempt, event,
                                         duplicate)
    return await _paid(session, order, attempt, event, duplicate)


async def _closed_by_riki_pay(session: AsyncSession, order: Order,
                              attempt: PaymentAttempt | None,
                              event: ParsedEvent, duplicate: bool) -> dict:
    """The request ended without money. The ORDER is untouched: the
    customer is offered a new request the next time they look."""
    if attempt is not None and attempt.status == AttemptStatus.OPEN.value:
        reason = event.raw.get("reason")
        why = "closed by Riki Pay"
        if isinstance(reason, str) and reason.strip():
            why += f": {reason.strip()[:200]}"
        _close(attempt, _now(), why)
        await session.commit()
    return _ok(order, duplicate)


async def _paid(session: AsyncSession, order: Order,
                attempt: PaymentAttempt | None, event: ParsedEvent,
                duplicate: bool) -> dict:
    from app.services import outbox
    from app.services.orders import payment_outstanding
    from app.services.payments import mark_paid

    now = _now()
    mismatch = None
    if attempt is None:
        # A payment this server has no record of opening: the request timed
        # out after Riki Pay had already accepted it, or somebody made one
        # for this order in Riki Pay's own panel. The signature says it is
        # real; the amount still has to be this order's price, give or take
        # the soʼm Riki Pay adds.
        extra = event.amount_minor - order.amount_minor
        if not 0 <= extra <= MAX_EXTRA_SUM * api.MINOR_PER_SUM:
            mismatch = (f"Riki Pay confirmed {_sum(event.amount_minor)} "
                        f"(payment {event.event_id}), and this order costs "
                        f"{_sum(order.amount_minor)}.")
        else:
            attempt = PaymentAttempt(
                order_id=order.id, provider=api.NAME,
                provider_payment_id=event.event_id,
                status=AttemptStatus.OPEN.value,
                requested_minor=order.amount_minor,
                amount_minor=event.amount_minor, created_at=now,
                note="not opened by this server — accepted on Riki Pay's "
                     "signature and its amount")
            session.add(attempt)
    elif attempt.amount_minor != event.amount_minor:
        mismatch = (f"Riki Pay confirmed {_sum(event.amount_minor)} for "
                    f"payment {event.event_id}, which was opened for "
                    f"{_sum(attempt.amount_minor)}.")

    if mismatch is not None:
        if not duplicate:
            _tell_operator(
                session, order,
                "Riki Pay reported a payment whose amount does not match",
                mismatch + " Nothing was marked paid — check the bank.")
            await session.commit()
            await _deliver_if_eager(session)
        raise AmountMismatch(
            "callback amount does not match the payment it names",
            {"received_minor": event.amount_minor})

    if attempt.status in (AttemptStatus.PAID.value,
                          AttemptStatus.UNEXPECTED.value):
        return _ok(order, duplicate=True)

    # Asked BEFORE this payment is counted, because the question is whether
    # the order was still waiting for it.
    waiting = await payment_outstanding(session, order)
    same_price = attempt.requested_minor == order.amount_minor

    attempt.status = (AttemptStatus.PAID.value if waiting and same_price
                      else AttemptStatus.UNEXPECTED.value)
    attempt.paid_at = now
    attempt.closed_at = now
    others = [a for a in await attempts_for(session, order.id)
              if a.id != attempt.id and a.status == AttemptStatus.OPEN.value]
    for other in others:
        _close(other, now, "another payment for this order was confirmed")

    payment = attempt.provider_payment_id
    if waiting and same_price:
        outbox.enqueue(session, outbox.TOPIC_ORDER_TRANSFER,
                       outbox.transfer_payload(order, attempt))
        if order.status == OrderStatus.PENDING_PAYMENT.value:
            # The order was waiting to start: this is the payment, and it
            # goes through the one door every payment goes through.
            await mark_paid(session, order,
                            note=f"Riki Pay confirmed the transfer "
                                 f"(payment {payment})",
                            provider=api.NAME, txn_id=payment)
        else:
            # Trust-first: the book is already being made and what was
            # outstanding was the operator's check of the bank. That check
            # is what just happened.
            await session.commit()
        log.info("rikipay.paid", order=order.human_ref, payment_id=payment)
    else:
        reason, detail = _unexpected(order, attempt)
        attempt.note = reason
        _tell_operator(session, order, reason, detail)
        await session.commit()
        log.warning("rikipay.unexpected_money", order=order.human_ref,
                    payment_id=payment, order_status=order.status)

    await cancel_remote([a.provider_payment_id for a in others])
    await _deliver_if_eager(session)
    return _ok(order, duplicate)


def _unexpected(order: Order, attempt: PaymentAttempt) -> tuple[str, str]:
    """Money arrived that this order was not waiting for. What to tell the
    operator: it is recorded, nothing else was changed, and what they have
    to settle. Never guessed at — whether it is the same money they already
    saw or a second transfer is theirs to say."""
    from app.services.orders import PAY_CARD_STATUSES

    said = (f"Riki Pay confirmed {_sum(attempt.amount_minor)} "
            f"(payment {attempt.provider_payment_id})")
    if attempt.requested_minor != order.amount_minor:
        return ("a card transfer arrived for this order's old price",
                f"{said} for a request of {_sum(attempt.requested_minor)}; "
                f"the order now costs {_sum(order.amount_minor)}. Nothing "
                "was changed — settle the difference with the customer.")
    if order.status in (OrderStatus.CANCELLED.value,
                        OrderStatus.REFUNDED.value):
        return (f"a card transfer arrived for a {order.status} order",
                f"{said}. Nothing was changed — refund it, or ask the "
                "customer to place the order again.")
    if order.status in PAY_CARD_STATUSES:
        return ("a second card transfer may have arrived for this order",
                f"{said}, and this order's payment had already been "
                "confirmed. The same money: nothing to do. Paid twice: "
                "refund one.")
    return ("a card transfer was confirmed after this order went on to "
            "production",
            f"{said}. If it is the transfer you checked before sending the "
            "order on: nothing to do. If it is a second one: refund it.")


# ---------- for the operator ----------

def _attempt_row(attempt: PaymentAttempt) -> dict:
    return {
        "status": attempt.status,
        "payment_id": attempt.provider_payment_id,
        "requested_minor": attempt.requested_minor,
        "amount_minor": attempt.amount_minor,
        "created_at": attempt.created_at,
        "expires_at": attempt.expires_at,
        "paid_at": attempt.paid_at,
        "closed_at": attempt.closed_at,
        "note": attempt.note,
    }


async def admin_view(session: AsyncSession, order: Order) -> dict | None:
    """Everything Riki Pay did for this order, newest first — or None when
    it never had anything to do with it, so the console can say nothing
    rather than "none"."""
    attempts = await attempts_for(session, order.id)
    if not attempts and not offered(order):
        return None
    paid = _confirmed_among(order, attempts)
    return {
        "offered": offered(order),
        "confirmed_at": paid.paid_at if paid else None,
        "confirmed_minor": paid.amount_minor if paid else None,
        "attempts": [_attempt_row(a) for a in reversed(attempts[-10:])],
    }


async def trouble(session: AsyncSession,
                  now: datetime | None = None) -> list[dict]:
    """For the attention panel: is Riki Pay failing right now?

    One row, and only while the MOST RECENT request for anybody failed —
    the moment one succeeds again this goes away by itself. A row per
    failure would be a wall of the same sentence during an outage, which is
    when the operator most needs to be able to read the panel.
    """
    now = now or _now()
    last = (await session.execute(
        select(PaymentAttempt, Order.human_ref)
        .join(Order, Order.id == PaymentAttempt.order_id)
        .where(PaymentAttempt.provider == api.NAME)
        .order_by(PaymentAttempt.created_at.desc()).limit(1)
    )).first()
    if last is None:
        return []
    attempt, human_ref = last
    if (attempt.status != AttemptStatus.FAILED.value
            or now - _aware(attempt.created_at) > RECENT_FAILURE):
        return []
    return [{
        "kind": "payments",
        "human_ref": human_ref,
        "status": None,
        "customer_name": None,
        "summary": "Riki Pay did not give the last customer a payment to "
                   "make — they were shown the manual card instead",
        "detail": attempt.note,
        "action": "Nothing is lost: confirm their transfer by hand, as "
                  "before. If it keeps happening, check the Riki Pay panel "
                  "(is the subscription paid, is Telegram still connected) "
                  "and RIKIPAY_SHOP_ID / RIKIPAY_SHOP_KEY.",
    }]
