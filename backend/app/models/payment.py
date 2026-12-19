import uuid
from datetime import datetime

import sqlalchemy as sa
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base
from app.models.book import JSONDoc


class PaymentEvent(Base):
    """Append-only audit + idempotency (R10): a webhook is processed at most
    once per (provider, provider_event_id, method)."""

    __tablename__ = "payment_events"
    __table_args__ = (
        sa.UniqueConstraint("provider", "provider_event_id", "method",
                            name="uq_payment_event"),
    )

    id: Mapped[uuid.UUID] = mapped_column(sa.Uuid, primary_key=True, default=uuid.uuid4)
    provider: Mapped[str] = mapped_column(sa.String(16))
    provider_event_id: Mapped[str] = mapped_column(sa.String(128))
    order_id: Mapped[uuid.UUID | None] = mapped_column(
        sa.Uuid, sa.ForeignKey("orders.id"), nullable=True
    )
    method: Mapped[str] = mapped_column(sa.String(32))
    raw_payload: Mapped[dict] = mapped_column(JSONDoc)
    received_at: Mapped[datetime] = mapped_column(sa.DateTime(timezone=True))


class PaymentAttempt(Base):
    """One request for money made to a provider on an order's behalf (A114).

    An order is not a payment. With an acquirer's hosted checkout the
    difference never shows; with Riki Pay it is the whole design: the
    customer is given a card, an EXACT amount and a time limit, and when the
    time runs out that request is finished while the order is still very
    much alive — they come back tomorrow and are given a new one. So the
    order keeps its own status, and each request is a row here.

    `amount_minor` is the amount the provider told us to show, which may be
    a few soʼm above `requested_minor`: that difference is how Riki Pay tells
    two people paying the same price apart. It is recorded at creation, from
    the provider's own answer, and it is what a later callback's amount is
    checked against — never the other way round.

    Rows are never deleted and a `paid` one is never changed: it is the
    record that money arrived.
    """

    __tablename__ = "payment_attempts"
    __table_args__ = (
        sa.UniqueConstraint("provider", "provider_payment_id",
                            name="uq_payment_attempt_provider_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(sa.Uuid, primary_key=True, default=uuid.uuid4)
    order_id: Mapped[uuid.UUID] = mapped_column(
        sa.Uuid, sa.ForeignKey("orders.id", ondelete="CASCADE"), index=True
    )
    provider: Mapped[str] = mapped_column(sa.String(16))
    # NULL for a request the provider never accepted (status `failed`).
    provider_payment_id: Mapped[str | None] = mapped_column(sa.String(128),
                                                            nullable=True)
    status: Mapped[str] = mapped_column(sa.String(16))  # open|paid|closed|failed
    requested_minor: Mapped[int] = mapped_column(sa.BigInteger)
    amount_minor: Mapped[int | None] = mapped_column(sa.BigInteger, nullable=True)
    card_number: Mapped[str | None] = mapped_column(sa.String(40), nullable=True)
    card_holder: Mapped[str | None] = mapped_column(sa.String(120), nullable=True)
    # The provider's own page for this request, for the customer who would
    # rather pay there. Stored only once it has been checked to lead to the
    # provider and nowhere else (`payments.rikipay.pay_page`), and at most
    # as long as that check allows.
    pay_url: Mapped[str | None] = mapped_column(sa.String(500), nullable=True)
    expires_at: Mapped[datetime | None] = mapped_column(
        sa.DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(sa.DateTime(timezone=True))
    paid_at: Mapped[datetime | None] = mapped_column(sa.DateTime(timezone=True),
                                                     nullable=True)
    closed_at: Mapped[datetime | None] = mapped_column(
        sa.DateTime(timezone=True), nullable=True)
    # Why it closed, or why it failed — for the operator, in the console.
    note: Mapped[str | None] = mapped_column(sa.Text, nullable=True)
    # The provider's answer to the create request, as it came.
    raw: Mapped[dict | None] = mapped_column(JSONDoc, nullable=True)


class PdfArtifact(Base):
    __tablename__ = "pdf_artifacts"

    id: Mapped[uuid.UUID] = mapped_column(sa.Uuid, primary_key=True, default=uuid.uuid4)
    order_id: Mapped[uuid.UUID] = mapped_column(
        sa.Uuid, sa.ForeignKey("orders.id", ondelete="CASCADE"), index=True
    )
    kind: Mapped[str] = mapped_column(sa.String(8))  # interior | cover
    storage_key: Mapped[str] = mapped_column(sa.String(255))
    sha256: Mapped[str] = mapped_column(sa.String(64))
    page_count: Mapped[int] = mapped_column(sa.Integer)
    size_bytes: Mapped[int] = mapped_column("bytes", sa.BigInteger)
    render_ms: Mapped[int] = mapped_column(sa.Integer)
    created_at: Mapped[datetime] = mapped_column(sa.DateTime(timezone=True))
