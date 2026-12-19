"""Remember the inputs used to match each warehouse snapshot, including empty reviews."""
from alembic import op
import sqlalchemy as sa

revision = "096"
down_revision = "095"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("receiving_receipt_cache", sa.Column("review_state", sa.JSON(), nullable=True))


def downgrade() -> None:
    op.drop_column("receiving_receipt_cache", "review_state")
