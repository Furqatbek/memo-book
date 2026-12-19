"""payment attempts: the link to the provider's own page (A114, continued)

Revision ID: 0023
Revises: 0022
Create Date: 2026-12-19

Riki Pay's answer to "expect this payment" carries a link to its own page
for it. The order page shows the card and the amount itself, and now offers
that link beside them, so the link has to be kept with the request it
belongs to.

A new revision rather than a line added to 0022: 0022 has been pushed, and
a server that has already run it would never get the column.

Nullable, and NULL for every existing row: a request without a link is
simply shown without one.
"""
import sqlalchemy as sa

from alembic import op

revision = "0023"
down_revision = "0022"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("payment_attempts",
                  sa.Column("pay_url", sa.String(500), nullable=True))


def downgrade() -> None:
    op.drop_column("payment_attempts", "pay_url")
