"""Persist the store's fulfillment result independently of local shipment links."""
from alembic import op
import sqlalchemy as sa

revision = "095"
down_revision = "094"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("orders", sa.Column("store_fulfillment_complete", sa.Boolean(), nullable=True))


def downgrade() -> None:
    op.drop_column("orders", "store_fulfillment_complete")
