"""Dependencies of saved receiving suggestions, independent of warehouse network access."""
from dataclasses import dataclass, field
from datetime import timezone
from hashlib import sha256

from sqlalchemy import func

from app.models import Item, Order, PaymentLineItem, Shipment, ShipmentItem, Store, TrackingReward


# Bump when changing matching rules so prior suggestions get rebuilt on first read.
MATCH_VERSION = 2


@dataclass
class ReviewInputs:
    """Track both positive and negative cross-group lookups during one match."""

    signature: str
    known: set[str]
    rewards: str | None = None
    checked: dict[str, bool] = field(default_factory=dict)
    returns: dict[str, bool] = field(default_factory=dict)

    def __contains__(self, key: str) -> bool:
        found = key in self.known
        self.checked[key] = found
        return found

    def state(self, cache, pending):
        return {
            "signature": self.signature,
            "rewards": self.rewards,
            "fetched": _stamp(cache.fetched_at),
            "pending": _stamp(pending.updated_at) if pending and pending.updated_at else None,
            "tracking": self.checked,
            "returns": self.returns,
        }

    def unchanged(self, cache, pending, applied_returns):
        previous = cache.review_state
        if not previous:
            return False
        current = self.state(cache, pending)
        current["tracking"] = {k: k in self.known for k in previous.get("tracking", {})}
        current["returns"] = {k: k in applied_returns for k in previous.get("returns", {})}
        return previous == current


def review_signatures(db, groups):
    """Hash the columns used in matching, including changes from imports and bulk SQL.

    Read narrow rows in batches instead of loading entire ORM graphs and warehouse
    payloads. Stable ordering catches deletes and moves between groups as well.
    """
    if not groups:
        return {}
    earliest = db.query(func.min(Order.purchase_date)).scalar()
    cutoff = _stamp(earliest)[:10] if earliest else None
    hashes = {g.id: sha256(repr((MATCH_VERSION, g.name, cutoff)).encode()) for g in groups}
    rows = (
        db.query(Order.buying_group_id, Order.id, Order.store_order_number, Order.status,
                 Store.name, Item.id, Item.description, Item.quantity, Item.status, Item.upc,
                 Item.price_sold, Item.reward, Item.submitted_at, Item.submission_id, Item.submission_api_id,
                 Item.scanned_at, Item.receipt_id,
                 Item.receipt_tracking_number, Item.receipt_upc, Item.receiving_return_id,
                 Shipment.id, Shipment.tracking_number, Shipment.notes)
        .select_from(Order).join(Store).join(Item, Item.order_id == Order.id)
        .outerjoin(ShipmentItem, ShipmentItem.item_id == Item.id)
        .outerjoin(Shipment, Shipment.id == ShipmentItem.shipment_id)
        .filter(Order.buying_group_id.in_(hashes.keys())).order_by(Item.id)
    )
    for row in rows.yield_per(1000):
        hashes[row[0]].update(repr(tuple(row)).encode())

    # Manual assignments preserve the current status of payment-linked lines.
    for gid, iid in (db.query(Order.buying_group_id, PaymentLineItem.item_id)
                     .select_from(Order).join(Item).join(PaymentLineItem)
                     .filter(Order.buying_group_id.in_(hashes.keys())).distinct()
                     .order_by(PaymentLineItem.item_id)):
        hashes[gid].update(f"payment:{iid},".encode())

    return {gid: h.hexdigest() for gid, h in hashes.items()}


def reward_signatures(db, group_ids):
    """Rewards can also be updated by payment sync, independently of receipt checks."""
    if not group_ids:
        return {}
    hashes = {gid: sha256() for gid in group_ids}
    for row in (db.query(TrackingReward.buying_group_id, TrackingReward.provider_identity,
                         TrackingReward.tracking_number, TrackingReward.aliases, TrackingReward.amount,
                         TrackingReward.receipt_id, TrackingReward.observed_at)
                .filter(TrackingReward.buying_group_id.in_(group_ids)).order_by(TrackingReward.id)):
        hashes[row[0]].update(repr(tuple(row)).encode())
    return {gid: h.hexdigest() for gid, h in hashes.items()}


def _stamp(value):
    # SQLite reads back naive UTC timestamps while PostgreSQL retains the offset.
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()
