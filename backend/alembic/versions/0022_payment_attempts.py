"""payment attempts: a request for money is not the order (A114)

Revision ID: 0022
Revises: 0021
Create Date: 2026-12-18

Riki Pay confirms a card transfer by its amount, inside a time limit. When
the time runs out that request is finished and the order is not: the
customer comes back and is given another. So each request gets a row of its
own, with the exact amount the provider told us to show — the amount a later
"paid" callback is checked against.

Nothing existing changes. An order that never used a provider has no rows
here and behaves exactly as before.
"""
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "0022"
down_revision = "0021"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "payment_attempts",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("order_id", sa.Uuid(),
                  sa.ForeignKey("orders.id", ondelete="CASCADE"),
                  nullable=False),
        sa.Column("provider", sa.String(16), nullable=False),
        sa.Column("provider_payment_id", sa.String(128), nullable=True),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("requested_minor", sa.BigInteger(), nullable=False),
        sa.Column("amount_minor", sa.BigInteger(), nullable=True),
        sa.Column("card_number", sa.String(40), nullable=True),
        sa.Column("card_holder", sa.String(120), nullable=True),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("paid_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("closed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("raw", postgresql.JSONB(), nullable=True),
        sa.UniqueConstraint("provider", "provider_payment_id",
                            name="uq_payment_attempt_provider_id"),
    )
    op.create_index("ix_payment_attempts_order_id", "payment_attempts",
                    ["order_id"])


def downgrade() -> None:
    op.drop_index("ix_payment_attempts_order_id",
                  table_name="payment_attempts")
    op.drop_table("payment_attempts")
