"""Checkout and order lifecycle (spec Parts 3 & 5).

Checkout gauntlet, in order:
1. auth + the book must still be an editable draft
2. confirmed_preview must be literally true (the recorded timestamp is the
   defence against "I didn't know I couldn't edit it")
3. the preview must exist, be ready, and match the current layout version
4. R1 tier gating — never allow checkout with fewer photos than pages
5. every page must actually hold a placement (a blank page is a refund)
Then: lock the book, create/reuse the order, write audit events.

`paid` and beyond arrive via payment webhooks (M9); every transition goes
through apply_transition, which enforces the state machine and appends an
OrderEvent row.
"""
import re
import secrets
import uuid
from datetime import UTC, datetime

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.domain.errors import DomainError, ErrorCode
from app.domain.states import (
    BookStatus,
    Effect,
    OrderStatus,
    transition_book,
    transition_order,
)
from app.models.book import Book
from app.models.order import Order, OrderEvent
from app.services.books import get_book_authed
from app.services.placement import _usable_photos
from app.services.preview import PREVIEW_READY
from app.services.pricing import price_minor_for_tier, require_sellable_prices

# No 0/O/1/I — the ref is read over the phone.
REF_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"


def _now() -> datetime:
    return datetime.now(UTC)


def _new_human_ref() -> str:
    return "UB-" + "".join(secrets.choice(REF_ALPHABET) for _ in range(5))


def normalize_phone(phone: str) -> str:
    return re.sub(r"\D", "", phone)


def record_event(session: AsyncSession, order: Order, from_status: str | None,
                 to_status: str, note: str | None = None) -> None:
    session.add(OrderEvent(order_id=order.id, from_status=from_status,
                           to_status=to_status, note=note, created_at=_now()))


def apply_transition(session: AsyncSession, order: Order, target: OrderStatus,
                     note: str | None = None) -> tuple[Effect, ...]:
    """The only legal way to change order.status. Validates against the state
    machine, appends the audit event, stamps lifecycle timestamps, and returns
    the effects the caller must execute."""
    current = OrderStatus(order.status)
    effects = transition_order(current, target)
    record_event(session, order, current.value, target.value, note)
    order.status = target.value
    now = _now()
    if target is OrderStatus.PAID:
        order.paid_at = now
    elif target is OrderStatus.RENDERED:
        order.rendered_at = now
    elif target is OrderStatus.SHIPPED:
        order.shipped_at = now
    return effects


def _require_fresh_preview(book: Book) -> None:
    if (book.preview_status != PREVIEW_READY
            or book.preview_layout_version != book.layout_version):
        raise DomainError(
            ErrorCode.PREVIEW_STALE,
            "the preview is missing or does not match the current layout — "
            "regenerate it and confirm again",
            {"preview_status": book.preview_status or "none",
             "preview_layout_version": book.preview_layout_version,
             "layout_version": book.layout_version},
        )


def _require_complete_pages(book: Book, usable_photo_ids: set[str]) -> None:
    pages = book.layout.get("pages", [])
    empty = [p["index"] for p in pages if not p.get("placements")]
    broken = [p["index"] for p in pages
              for pl in p.get("placements", [])
              if pl["photo_id"] not in usable_photo_ids]
    if empty or broken:
        raise DomainError(
            ErrorCode.PAGES_INCOMPLETE,
            "every page must hold a photo before checkout — blank printed "
            "pages are a guaranteed refund",
            {"empty_pages": empty, "pages_with_unavailable_photos": broken},
        )


async def checkout(session: AsyncSession, book_id: uuid.UUID, edit_token: str, *,
                   name: str, phone: str, address: str, email: str | None,
                   confirmed_preview: bool, gift: dict | None = None) -> Order:
    # Asked before anything else, and before the book is even looked up: if
    # the shop is not open, every check below is work done to reach a refusal.
    # There is nothing to leak — it is the same answer for everybody (A74).
    require_sellable_prices()
    # And if the month's places are gone, they are gone (CR-003-8). Only
    # reachable when somebody has configured a real ceiling; with none set
    # this does nothing at all. Checked HERE rather than in the editor
    # alone, because a banner is a courtesy and this is the promise.
    await _require_a_place(session)

    book = await get_book_authed(session, book_id, edit_token)
    if book.status != BookStatus.DRAFT.value:
        raise DomainError(ErrorCode.BOOK_LOCKED,
                          "this book has already been checked out",
                          {"status": book.status})

    if confirmed_preview is not True:
        raise DomainError(ErrorCode.PREVIEW_NOT_CONFIRMED,
                          "you must confirm the preview — after payment the "
                          "book cannot be edited")
    _require_fresh_preview(book)

    photos = await _usable_photos(session, book_id)
    # A grid page holds several photos and a photo across the fold fills two
    # pages, so the gate is "can every page be filled", not one per page.
    from app.services.placement import layout_progress

    empty_pages, unplaced = layout_progress(book.layout,
                                            {str(p.id) for p in photos})
    if empty_pages > unplaced:
        raise DomainError(
            ErrorCode.PHOTOS_INSUFFICIENT,
            f"{empty_pages - unplaced} more photos are needed to fill this book",
            {"have": len(photos), "empty_pages": empty_pages,
             "unplaced_photos": unplaced, "shortfall": empty_pages - unplaced},
        )
    _require_complete_pages(book, {str(p.id) for p in photos})

    amount_minor = price_minor_for_tier(book.page_count)
    now = _now()

    existing = (await session.execute(
        select(Order).where(Order.book_id == book_id)
    )).scalar_one_or_none()

    if existing is None:
        order = Order(
            book_id=book_id, human_ref=await _unique_ref(session),
            customer_name=name, customer_phone=phone, customer_address=address,
            customer_email=email, amount_minor=amount_minor,
            status=OrderStatus.DRAFT_ORDER.value,
            preview_confirmed_at=now, created_at=now,
        )
        session.add(order)
        await session.flush()
        record_event(session, order, None, OrderStatus.DRAFT_ORDER.value, "created")
        apply_transition(session, order, OrderStatus.PENDING_PAYMENT,
                         "checkout submitted")
    elif existing.status == OrderStatus.CANCELLED.value:
        # Re-checkout after a cancelled payment: one order row per book,
        # refreshed details, full audit trail (A33).
        existing.customer_name = name
        existing.customer_phone = phone
        existing.customer_address = address
        existing.customer_email = email
        existing.amount_minor = amount_minor
        existing.preview_confirmed_at = now
        apply_transition(session, existing, OrderStatus.PENDING_PAYMENT,
                         "re-checkout after cancellation")
        order = existing
    else:
        raise DomainError(ErrorCode.BOOK_LOCKED,
                          "an active order already exists for this book",
                          {"order_status": existing.status})

    # A gift (CR-003-3). The BUYER stays the order's customer — they pay,
    # they are told what is happening, and they are who we contact if
    # anything is wrong. The recipient is where the box goes and nothing
    # else; they never hear from us, because a present they were told
    # about in advance is not a present.
    if gift:
        await _save_gift(session, order, gift)

    transition_book(BookStatus(book.status), BookStatus.LOCKED)
    book.status = BookStatus.LOCKED.value
    await session.commit()
    await session.refresh(order)
    return order


async def _require_a_place(session: AsyncSession) -> None:
    """Refuse a new order once the month's real capacity is spoken for.

    Existing orders are untouched — somebody who already paid keeps their
    place — and an order being RE-checked out after a cancellation is not
    a new one, so it is allowed through below by the caller's ordering.
    """
    from app.services import campaign

    window = await campaign.current(session)
    if window is not None and window.sold_out:
        raise DomainError(
            ErrorCode.CAMPAIGN_FULL,
            f"we are full for {window.label} — every book we can make this "
            "month is already spoken for. Your book is saved and nothing has "
            "been charged; order any time for delivery after the rush.",
            {"label": window.label, "capacity": window.capacity})


async def _save_gift(session: AsyncSession, order: Order, gift: dict) -> None:
    from app.models.gift import GiftDetails

    existing = (await session.execute(
        select(GiftDetails).where(GiftDetails.order_id == order.id)
    )).scalar_one_or_none()
    if existing is not None:
        await session.delete(existing)       # re-checkout replaces it
        await session.flush()
    session.add(GiftDetails(
        order_id=order.id,
        recipient_name=gift["recipient_name"],
        recipient_phone=gift["recipient_phone"],
        recipient_address=gift["recipient_address"],
        gift_message=(gift.get("gift_message") or None),
        deliver_after=gift.get("deliver_after"),
        hide_price=bool(gift.get("hide_price", True)),
        created_at=_now(),
    ))


async def gift_for(session: AsyncSession, order_id: uuid.UUID):
    from app.models.gift import GiftDetails

    return (await session.execute(
        select(GiftDetails).where(GiftDetails.order_id == order_id)
    )).scalar_one_or_none()


async def _unique_ref(session: AsyncSession) -> str:
    for _ in range(20):
        ref = _new_human_ref()
        exists = (await session.execute(
            select(Order.id).where(Order.human_ref == ref)
        )).scalar_one_or_none()
        if exists is None:
            return ref
    raise RuntimeError("could not allocate a unique order reference")


async def cancel_order(session: AsyncSession, order_id: uuid.UUID,
                       note: str = "cancelled") -> Order:
    """Provider cancel / timeout: order -> cancelled, book unlocks to draft."""
    order = (await session.execute(
        select(Order).where(Order.id == order_id)
    )).scalar_one()
    from app.services import rikipay

    apply_transition(session, order, OrderStatus.CANCELLED, note)
    book = (await session.execute(
        select(Book).where(Book.id == order.book_id)
    )).scalar_one()
    transition_book(BookStatus(book.status), BookStatus.DRAFT)
    book.status = BookStatus.DRAFT.value
    # A cancelled order must stop asking for money: whatever request is
    # still open at Riki Pay is closed with it (A114).
    released = await rikipay.release(session, order, "the order was cancelled")
    await session.commit()
    await rikipay.cancel_remote(released)
    return order


# While the card is on screen, the customer still owes us a transfer — which
# is exactly the window in which a receipt means anything. Lifted out of
# `public_status` so the receipt endpoint cannot drift from it: one rule, one
# place, or the card and the upload box would eventually disagree about when
# payment is still outstanding (A100).
PAY_CARD_STATUSES = frozenset({
    OrderStatus.PENDING_PAYMENT.value, OrderStatus.PAID.value,
    OrderStatus.RENDERING.value, OrderStatus.RENDER_FAILED.value,
    OrderStatus.RENDERED.value,
})


# The operator's own confirmation, as `mark_paid` records it when the button
# in the console is pressed (services/admin_orders.py).
CONFIRMED_BY_HAND = "card-transfer"


def outstanding_given(order: Order, confirmed_by_provider: bool) -> bool:
    """Does this order still owe a transfer nobody has confirmed?

    Three things settle that, and the status alone is none of them:

    * the status has to be one in which the card is shown at all;
    * the operator pressing "the transfer arrived" settles it — `provider`
      is only meaningful once the order has left `pending_payment`, because
      a re-checkout keeps the previous round's value until it is paid again;
    * so does Riki Pay confirming the transfer by itself (A114).

    In the trust-first pilot an order is `paid` the moment it is placed and
    stays "outstanding" all the way to the printer, which is exactly what
    that pilot means: the status says the book is being made, not that the
    money came.
    """
    if order.status not in PAY_CARD_STATUSES:
        return False
    if (order.status != OrderStatus.PENDING_PAYMENT.value
            and order.provider == CONFIRMED_BY_HAND):
        return False
    return not confirmed_by_provider


async def payment_outstanding(session: AsyncSession, order: Order) -> bool:
    """One rule, one place: the card, the receipt box, Riki Pay's request
    and the console's "still to check" all ask this, so they cannot come to
    disagree about whether money is still owed (A100, A114)."""
    from app.services import rikipay

    if order.status not in PAY_CARD_STATUSES:
        return False
    return outstanding_given(
        order, await rikipay.confirmed(session, order) is not None)


async def order_for_payment(session: AsyncSession, human_ref: str,
                            phone: str) -> Order:
    """The order a customer is asking to pay, or a refusal (A114).

    The same door as the status page and the receipt: reference plus the
    phone on the order, and a wrong phone answers exactly like an unknown
    reference.

    LOCKED, which the other two are not. Opening a request at Riki Pay is
    the one thing on this page that must not happen twice at once — two tabs,
    a double tap — and the row lock is what makes the second caller wait and
    then find the first one's request already there.
    """
    order = (await session.execute(
        select(Order).where(Order.human_ref == human_ref.strip().upper())
        .with_for_update()
    )).scalar_one_or_none()
    if order is None or normalize_phone(order.customer_phone) != normalize_phone(phone):
        raise DomainError(ErrorCode.ORDER_NOT_FOUND, "order not found")
    return order


async def order_for_receipt(session: AsyncSession, human_ref: str,
                            phone: str) -> Order:
    """The order a receipt is being attached to, or a refusal (A100).

    The same door as `public_status`, deliberately: reference plus the phone
    on the order, and a wrong phone answers exactly like an unknown
    reference. Anything else here would be a second, weaker way to reach an
    order, which is how a boundary stops being one.
    """
    order = (await session.execute(
        select(Order).where(Order.human_ref == human_ref.strip().upper())
    )).scalar_one_or_none()
    if order is None or normalize_phone(order.customer_phone) != normalize_phone(phone):
        raise DomainError(ErrorCode.ORDER_NOT_FOUND, "order not found")
    if not await payment_outstanding(session, order):
        # Past this point the payment has been matched — by the operator
        # sending the book to be printed, or by a confirmation of the
        # transfer itself. Accepting a receipt would file evidence against a
        # decision that has been made, where nobody is going to look at it.
        raise DomainError(
            ErrorCode.ILLEGAL_TRANSITION,
            "this order is past the payment stage",
            {"order_status": order.status})
    return order


async def public_status(session: AsyncSession, human_ref: str, phone: str) -> dict:
    """Public lookup by reference + phone. A wrong phone is indistinguishable
    from an unknown reference."""
    order = (await session.execute(
        select(Order).where(Order.human_ref == human_ref.strip().upper())
    )).scalar_one_or_none()
    if order is None or normalize_phone(order.customer_phone) != normalize_phone(phone):
        raise DomainError(ErrorCode.ORDER_NOT_FOUND, "order not found")
    book = (await session.execute(
        select(Book).where(Book.id == order.book_id)
    )).scalar_one()
    from app.services import rikipay

    confirmed = (await rikipay.confirmed(session, order)
                 if order.status in PAY_CARD_STATUSES else None)
    outstanding = outstanding_given(order, confirmed is not None)
    payload = {
        "human_ref": order.human_ref,
        "status": order.status,
        "page_count": book.page_count,
        "amount_minor": order.amount_minor,
        "currency": order.currency,
        "created_at": order.created_at,
        "paid_at": order.paid_at,
        # The fact, never the file. This endpoint is guarded by a phone
        # number, which is a weaker thing than a login, and a receipt can
        # carry a bank balance across it (A100).
        "receipt_uploaded_at": order.receipt_uploaded_at,
        "receipt_accepted": outstanding,
        # Riki Pay saw the money (A114). Said as its own fact because in the
        # trust-first pilot the status cannot say it: the order has been
        # `paid` since the moment it was placed.
        "transfer_confirmed_at": confirmed.paid_at if confirmed else None,
    }
    # Card-transfer pilot: show where to send the money. With auto-confirmed
    # orders the flow proceeds without a payment callback, so the card stays
    # visible until the operator (who verifies the transfer) sends the order
    # to production — or until the transfer is confirmed, by them or by Riki
    # Pay, after which asking again would be asking somebody to pay twice.
    # Nothing secret here — it's the number customers must see.
    from app.config import get_settings

    settings = get_settings()
    if outstanding and settings.pay_card_number:
        payload["pay_card"] = {
            "number": settings.pay_card_number,
            "holder": settings.pay_card_holder,
        }
    # Riki Pay, for the orders it is offered to (A114). Present means "the
    # page should be showing Riki Pay's card and amount, not the one above",
    # and `state` says how far that has got. The manual card stays in the
    # payload beside it: it is what the page falls back to the moment Riki
    # Pay has nothing to show.
    if outstanding and rikipay.offered(order):
        payload["pay_auto"] = await rikipay.public_state(session, order)
    # DEV ENVIRONMENTS ONLY: hand the print PDFs to the order screen so
    # local testing needs no scripts. In production (ENV=prod) the files
    # reach the operator via Telegram, never the public status page.
    if settings.env == "dev":
        from app import storage
        from app.models.payment import PdfArtifact

        artifacts = (await session.execute(
            select(PdfArtifact).where(PdfArtifact.order_id == order.id)
        )).scalars()
        urls = {a.kind: storage.presign_get(a.storage_key) for a in artifacts}
        if urls:
            payload["artifact_urls"] = urls
    return payload
