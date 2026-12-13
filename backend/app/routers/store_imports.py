"""Store order import API — in-memory import flow.

The browser extension sends the normalized payload directly to the frontend via
URL hash.  The frontend calls these endpoints:

  POST /orders/diff   – read-only diff against an existing order
  POST /orders/apply  – create/update order, items, shipments in one shot
"""
import re
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Dict
from collections import defaultdict
import secrets
import math
from threading import Lock
from time import monotonic
from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy import func, select
from sqlalchemy.orm import Session, joinedload

from app.auth import get_current_user, get_current_user_optional
from app.browser_automation import best_buy_import
from app.database import get_db
from app.models import (
    BuyingGroup,
    IgnoredZipCode,
    Item,
    Order,
    OrderPaymentMethod,
    PaymentMethod,
    Shipment,
    ShipmentItem,
    Store,
    StoreAccount,
    User,
)
from app.models.item import (
    ItemStatus,
    RETURN_PROCESS_STATUSES,
    advance_item_to_shipped,
    item_locked_for_store_reimport,
)
from app.schemas.store_import import (
    BestBuyOrderPreviewRequest,
    DirectApplyBody,
    DirectApplyResponse,
    StoreOrderDiffResponse,
    StoreOrderImportPayload,
    BulkStoreOrderDiffRequest,
    BulkStoreOrderDiffResponse,
    BulkImportSessionCreate,
    BulkImportSessionResponse,
    BulkImportSessionPayloads,
)
from app.utils.ignored_zip_codes import (
    is_ignored_postal_code,
    shipping_postal_code_from_payload,
)
from app.utils.invoices import invoice_pdf_needs_replacement, prewarm_invoice_pdf, render_invoice_pdf, save_invoice_pdf
from app.utils.costco_software import (
    bundled_no_payment_names, costco_sales_tax, default_costco_item_taxes, default_costco_payouts,
)
from app.bfmr_orders import capture_import_metadata, enqueue_order, import_identity, matching_import_upc
from app.utils.costco_import import deduplicate_costco_items
from app.utils.product_upc import product_upc
from app.utils.store_delivery import store_status_is_delivered

router = APIRouter(prefix="/integrations/stores", tags=["integrations"])


# In-memory store for short-lived bulk import sessions.
_bulk_sessions: Dict[str, list[StoreOrderImportPayload]] = {}
_bulk_session_owners: dict[str, tuple[int | None, int | None]] = {}


@dataclass(frozen=True)
class _BulkImportSource:
    user_id: int
    url: str
    expires_at: float
    order_id: int | None


_bulk_session_sources: dict[str, _BulkImportSource] = {}
_bulk_sessions_lock = Lock()
_best_buy_apply_lock = Lock()


# ---------------------------------------------------------------------------
# Shared helpers
# ---------------------------------------------------------------------------


def _server_local_now() -> datetime:
    """Current time in the server's local timezone (from the host clock)."""
    return datetime.now().astimezone()


def _combine_date_with_server_local_now(day: datetime) -> datetime:
    """Attach the current server local time-of-day to a calendar date.

    Stores like Amazon only provide a date. Using a fixed UTC noon made those
    orders show as ~5 AM in US Pacific; using "now" matches manual order create.
    """
    now = _server_local_now()
    return datetime(
        day.year,
        day.month,
        day.day,
        now.hour,
        now.minute,
        now.second,
        tzinfo=now.tzinfo,
    )


def _parse_order_date_str(value: str | None) -> datetime | None:
    """Parse store orderDate into a timezone-aware datetime for Order.purchase_date.

    Date-only values get the current server local time of day.
    """
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", raw):
        return _combine_date_with_server_local_now(datetime.strptime(raw, "%Y-%m-%d"))
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=_server_local_now().tzinfo or timezone.utc)
        if dt.hour == 0 and dt.minute == 0 and dt.second == 0 and dt.microsecond == 0:
            return _combine_date_with_server_local_now(dt)
        return dt
    except ValueError:
        pass
    for fmt in ("%b %d, %Y", "%B %d, %Y", "%m/%d/%Y", "%Y-%m-%d"):
        try:
            return _combine_date_with_server_local_now(datetime.strptime(raw, fmt))
        except ValueError:
            continue
    return None


def _normalize_iso_datetime_str(value: str | None) -> str | None:
    """Return a canonical calendar date (YYYY-MM-DD) for purchase_date comparison.

    Store payloads are often date-only; the time we attach on create is synthetic
    (server local "now"), so diffs must ignore time-of-day.
    """
    if not isinstance(value, str) or not value.strip():
        return None
    key = _shipment_delivery_calendar_key(value)
    if key:
        return key
    return value.strip()


def _normalize_iso_date_str(value: str | None) -> str | None:
    """Return a canonical YYYY-MM-DD string for date-only comparison.

    For shipment delivery dates we only care about the calendar date, not the
    exact timestamp or timezone offset, so we collapse any valid ISO datetime
    down to its date component.
    """
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip()
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        # If we can't parse it as a datetime, fall back to the raw string so
        # obviously different values still count as changes.
        return raw
    return dt.date().isoformat()


def _shipment_delivery_calendar_key(value: Any) -> str | None:
    """Normalize any store shipment delivery string to YYYY-MM-DD for comparison.

    Walmart often sends human-readable dates (e.g. \"Mar 15, 2026\") while the DB
    stores ISO datetimes. Comparing raw strings falsely flags perpetual diffs.
    """
    if value is None:
        return None
    if not isinstance(value, str):
        return None
    raw = value.strip()
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        return dt.date().isoformat()
    except ValueError:
        pass
    for fmt in ("%b %d, %Y", "%B %d, %Y", "%m/%d/%Y", "%Y-%m-%d"):
        try:
            return datetime.strptime(raw, fmt).date().isoformat()
        except ValueError:
            continue
    return None


def _delivery_string_to_utc_datetime(value: str | None) -> datetime | None:
    """Parse store deliveryDate into a timezone-aware datetime for Shipment.delivered_at."""
    key = _shipment_delivery_calendar_key(value)
    if not key:
        return None
    return datetime.strptime(key, "%Y-%m-%d").replace(tzinfo=timezone.utc)


_WALMART_FULFILLMENT_STATUSES = {
    "placed": "Placed",
    "order_placed": "Placed",
    "preparing": "Preparing",
    "processing": "Preparing",
    "shipped": "On the way",
    "on_the_way": "On the way",
    "in_transit": "On the way",
    "out_for_delivery": "On the way",
    "delivered": "Delivered",
    "arriving": "On the way",
    "arrives": "On the way",
    "canceled": "Canceled",
    "cancelled": "Canceled",
    # Match specific delayed stages before the generic delayed prefix.
    "delayed_preparing": "Delayed (Preparing)",
    "delayed_on_the_way": "Delayed (On the way)",
    "delayed": "Delayed",
}


def _walmart_status_label(value: Any) -> str | None:
    token = re.sub(r"[^a-z0-9]+", "_", _normalize_fulfillment_token(value)).strip("_")
    for code, label in _WALMART_FULFILLMENT_STATUSES.items():
        if token == code or token.startswith(code + "_"):
            return label
    return None


def _walmart_delay_status(status: str | None, previous: str | None, tracking: str | None) -> str | None:
    if status != "Delayed":
        return status
    stage = _walmart_status_label(previous)
    if stage in ("Preparing", "Delayed (Preparing)"):
        return "Delayed (Preparing)"
    if stage in ("On the way", "Delayed (On the way)") or tracking:
        return "Delayed (On the way)"
    return status


def _incoming_shipment_status(
    status_info: dict[str, Any] | None, *, is_walmart: bool = False
) -> str | None:
    """Extract the status string we would persist from a normalized shipment slice."""
    if not status_info:
        return None
    status_message = status_info.get("message")
    status_type = status_info.get("statusType") or status_info.get("rawStatusType")
    if is_walmart:
        labels = [
            label for value in (status_type, status_info.get("normalizedStatus"), status_message)
            if (label := _walmart_status_label(value))
        ]
        if labels:
            if labels[0] in ("Delivered", "Canceled"):
                return labels[0]
            if "Delayed" in labels:
                stage = next((label for label in labels if label != "Delayed"), None)
                return _walmart_delay_status("Delayed", stage, None)
            return labels[0]
    if isinstance(status_message, str) and status_message.strip():
        return status_message.strip()
    if isinstance(status_type, str) and status_type.strip():
        return status_type.strip()
    return None


def _shipment_statuses_differ_for_diff(
    existing_status: str | None,
    incoming_status: str | None,
) -> bool:
    if not incoming_status:
        return False
    existing_norm = (existing_status or "").strip()
    return existing_norm != incoming_status


def _get_or_create_store(db: Session, store_name: str, user_id: int | None) -> Store:
    match = Store.name == store_name
    if store_name == best_buy_import.STORE_NAME:
        match = func.lower(func.trim(Store.name)) == store_name.lower()
    store = db.query(Store).filter(match).first()
    if store:
        return store
    store = Store(user_id=user_id, name=store_name)
    db.add(store)
    db.flush()
    return store


def _parse_external_order_fields(
    payload: StoreOrderImportPayload,
) -> tuple[str, str | None]:
    ext = payload.externalOrder or {}
    external_order_id = str(ext.get("id") or "").strip()
    if not external_order_id:
        raise HTTPException(status_code=400, detail="externalOrder.id is required")
    external_order_url = ext.get("url")
    if isinstance(external_order_url, str):
        external_order_url = external_order_url.strip() or None
    else:
        external_order_url = None
    return external_order_id, external_order_url


def _resolve_store_name(store_raw: str) -> str:
    """Normalize the store string for DB lookup/creation."""
    name = store_raw.strip()
    if name.lower() == "walmart":
        name = "Walmart"
    elif name.lower() == "amazon":
        name = "Amazon"
    elif name.lower() == "best buy":
        name = best_buy_import.STORE_NAME
    return name


def _find_import_order(db: Session, external_order_id: str, store_name: str) -> Order | None:
    query = db.query(Order).filter(Order.store_order_number == external_order_id)
    if _resolve_store_name(store_name) == best_buy_import.STORE_NAME:
        query = query.join(Store).filter(func.lower(func.trim(Store.name)) == "best buy")
    return query.first()


_WALMART_IGNORED_TRACKING = "sent via email"


def _is_ignored_walmart_tracking(tracking_raw: Any) -> bool:
    """True for Walmart's email-delivery placeholder tracking value."""
    if not isinstance(tracking_raw, str):
        return False
    return tracking_raw.strip().lower() == _WALMART_IGNORED_TRACKING


def _strip_ignored_walmart_import_slices(normalized: dict[str, Any]) -> dict[str, Any]:
    """Remove Walmart shipments/items with tracking 'Sent via email'.

    These are digital/email deliveries and should not appear on import, be
    persisted, or count as changes to existing orders.
    """
    store = (normalized.get("store") or "").strip().lower()
    if store != "walmart":
        return normalized

    shipments = normalized.get("shipments") or []
    ignored_shipment_ids: set[str] = set()
    kept_shipments: list[Any] = []
    for shipment in shipments:
        if not isinstance(shipment, dict):
            continue
        if _is_ignored_walmart_tracking(shipment.get("trackingNumber")):
            sid = shipment.get("shipmentId")
            if sid is not None and str(sid).strip():
                ignored_shipment_ids.add(str(sid).strip())
            continue
        kept_shipments.append(shipment)

    items = normalized.get("items") or []
    kept_items: list[Any] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        item_ships = item.get("shipments") or []
        if any(
            isinstance(slice_, dict)
            and slice_.get("shipmentId") is not None
            and str(slice_.get("shipmentId")).strip() in ignored_shipment_ids
            for slice_ in item_ships
        ):
            continue
        kept_items.append(item)

    if len(kept_shipments) == len(shipments) and len(kept_items) == len(items):
        return normalized

    out = dict(normalized)
    out["shipments"] = kept_shipments
    out["items"] = kept_items
    return out


def _sanitize_store_import_payload_dict(payload: StoreOrderImportPayload) -> dict[str, Any]:
    """Normalize retailer duplicate lines and ignored email-delivery slices."""
    return deduplicate_costco_items(
        _strip_ignored_walmart_import_slices(payload.model_dump(mode="json"))
    )


def _sanitize_store_import_payload(
    payload: StoreOrderImportPayload,
) -> StoreOrderImportPayload:
    """Return a payload with ignored Walmart email-delivery slices removed."""
    return StoreOrderImportPayload.model_validate(
        _sanitize_store_import_payload_dict(payload)
    )

# Walmart "Delivery from store" / Spark / internalized last-mile fulfillment types.
# These often lack a carrier tracking number; we use the order id as tracking.
_WALMART_STORE_DELIVERY_FULFILLMENT_TYPES = frozenset(
    {
        "sc_delivery",
        "dfs",
        "internalized_parcel",
        "store_delivery",
        "delivery_from_store",
    }
)


def _normalize_fulfillment_token(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip().lower().replace("-", "_").replace(" ", "_")


def _is_walmart_555_tracking(tracking_trimmed: str) -> bool:
    """True for Walmart's internal 20-digit 555… store-delivery tracking numbers."""
    compact = tracking_trimmed.replace(" ", "").replace("-", "")
    return len(compact) == 20 and compact.startswith("555") and compact.isdigit()


def _is_walmart_store_delivery_fulfillment(fulfillment_type: Any) -> bool:
    """True when Walmart group fulfillment indicates delivery-from-store / Spark."""
    normalized = _normalize_fulfillment_token(fulfillment_type)
    if not normalized:
        return False
    if normalized in _WALMART_STORE_DELIVERY_FULFILLMENT_TYPES:
        return True
    if "store" in normalized and "deliver" in normalized:
        return True
    return False


def _shipment_fulfillment_type(shipment: dict[str, Any] | None) -> Any:
    if not isinstance(shipment, dict):
        return None
    return shipment.get("fulfillmentType") or shipment.get("detailedGroupType")


def _normalize_tracking_for_store(
    store_name: str,
    external_order_id: str | None,
    tracking_raw: Any,
    fulfillment_type: Any = None,
    shipment_status: dict[str, Any] | None = None,
) -> tuple[str | None, str | None]:
    """Return a canonical tracking key and optional Walmart-original tracking.

    For Walmart store-delivery shipments we treat the order id as the tracking
    number in our system:
    - classic internal trackers: 20-digit values starting with 555
    - fulfillment types such as SC_DELIVERY / DFS / INTERNALIZED_PARCEL
      (including when Walmart no longer supplies a 555 tracker)

    Any distinct original Walmart tracking value is preserved for notes / matching.
    """
    tracking_trimmed = tracking_raw.strip() if isinstance(tracking_raw, str) else ""
    compact = tracking_trimmed.replace(" ", "").replace("-", "") if tracking_trimmed else ""

    store_lower = (store_name or "").strip().lower()
    order_id = str(external_order_id).strip() if external_order_id else ""
    if order_id and store_lower == "walmart":
        is_555 = bool(compact) and _is_walmart_555_tracking(tracking_trimmed)
        is_store_delivery = _is_walmart_store_delivery_fulfillment(fulfillment_type)
        if is_555 or is_store_delivery:
            if not _walmart_delivery_has_shipped(shipment_status):
                return None, None
            if is_555:
                original = compact
            elif tracking_trimmed and tracking_trimmed != order_id:
                original = tracking_trimmed
            else:
                original = None
            return order_id, original

    if not tracking_trimmed:
        return None, None
    return tracking_trimmed, None


def _walmart_delivery_has_shipped(status: dict[str, Any] | None) -> bool:
    """Require shipment progress before saving Walmart store-delivery tracking."""
    status = status or {}
    # Prefer the retailer's code over its customer-facing message.
    value = next((status.get(key) for key in (
        "rawStatusType", "statusType", "normalizedStatus", "message"
    ) if status.get(key)), "")
    token = _normalize_fulfillment_token(value)
    return token in {
        "shipped", "on_the_way", "in_transit", "out_for_delivery", "delivered",
    }


def _walmart_tracking_from_notes(notes: str | None) -> str | None:
    if not notes:
        return None
    prefix = "Walmart tracking: "
    for line in notes.splitlines():
        stripped = line.strip()
        if stripped.startswith(prefix):
            value = stripped[len(prefix) :].strip()
            return value or None
    return None


def _db_shipment_lookup_key(
    store_name: str,
    external_order_id: str | None,
    tracking_raw: Any,
    fulfillment_type: Any = None,
    shipment_status: dict[str, Any] | None = None,
) -> tuple[str | None, str | None, str | None]:
    """Return canonical tracking, optional Walmart original, and a DB match key.

    The DB match key is always derived from tracking data — never from the store's
    ephemeral shipmentId — so re-imports match existing FedEx/UPS/etc. shipments.
    """
    tracking_key, walmart_original = _normalize_tracking_for_store(
        store_name, external_order_id, tracking_raw, fulfillment_type=fulfillment_type,
        shipment_status=shipment_status,
    )
    db_key = walmart_original or tracking_key
    # A delay can replace SHIPPED on a store delivery. Match the saved package
    # without assigning order-id tracking to a still-pending delivery.
    if (
        not db_key and store_name.strip().lower() == "walmart"
        and (_is_walmart_store_delivery_fulfillment(fulfillment_type)
             or (isinstance(tracking_raw, str) and _is_walmart_555_tracking(tracking_raw)))
        and _incoming_shipment_status(shipment_status, is_walmart=True) == "Delayed"
    ):
        original = str(tracking_raw or "").strip()
        db_key = original.replace(" ", "").replace("-", "") if _is_walmart_555_tracking(original) else original or external_order_id
    return tracking_key, walmart_original, db_key


def _item_slice_key(
    store_name: str,
    external_order_id: str | None,
    tracking_raw: Any,
    shipment_id: str | None = None,
    fulfillment_type: Any = None,
    shipment_status: dict[str, Any] | None = None,
) -> tuple[str | None, str | None, str]:
    """Return tracking fields plus a dedup key for item/shipment slices within one import."""
    tracking_key, walmart_original, db_key = _db_shipment_lookup_key(
        store_name, external_order_id, tracking_raw, fulfillment_type=fulfillment_type,
        shipment_status=shipment_status,
    )
    if walmart_original:
        return tracking_key, walmart_original, walmart_original
    # Synthesized order-id tracking for store delivery without a unique Walmart
    # tracker must not collapse multiple packages onto one slice key.
    if (
        tracking_key
        and external_order_id
        and tracking_key == str(external_order_id).strip()
        and shipment_id
        and _is_walmart_store_delivery_fulfillment(fulfillment_type)
    ):
        return tracking_key, walmart_original, shipment_id
    if tracking_key and db_key:
        return tracking_key, walmart_original, db_key
    if shipment_id:
        return tracking_key, walmart_original, shipment_id
    return tracking_key, walmart_original, ""


def _find_existing_shipment(
    by_key: dict[str, Shipment],
    *,
    db_key: str | None,
    tracking_key: str | None,
) -> Shipment | None:
    """Match an incoming shipment against existing DB rows by tracking."""
    if db_key and db_key in by_key:
        return by_key[db_key]
    if tracking_key and tracking_key in by_key:
        return by_key[tracking_key]
    return None


def _shipment_db_keys(shipment: Shipment) -> set[str]:
    keys: set[str] = set()
    walmart_original = _walmart_tracking_from_notes(shipment.notes)
    if walmart_original:
        keys.add(walmart_original)
    tracking = (shipment.tracking_number or "").strip()
    if tracking:
        keys.add(tracking)
    return keys


def _shipments_by_lookup_key(shipments: list[Shipment]) -> dict[str, Shipment]:
    by_key: dict[str, Shipment] = {}
    for shipment in shipments:
        for key in _shipment_db_keys(shipment):
            if key not in by_key:
                by_key[key] = shipment
    return by_key


def _normalize_price_for_diff(value: Any) -> float | None:
    if value is None:
        return None
    if isinstance(value, (int, float)) and math.isfinite(value):
        return float(value)
    try:
        parsed = float(value)
        return parsed if math.isfinite(parsed) else None
    except (TypeError, ValueError):
        return None


def _prices_differ_for_diff(a: float | None, b: float | None) -> bool:
    if a is None and b is None:
        return False
    if a is None or b is None:
        return True
    return abs(a - b) >= 0.005


def _coerce_status_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, (int, float, bool)):
        return str(value)
    if isinstance(value, dict):
        for key in ("status", "state", "code", "type", "normalizedStatus", "rawStatusCode"):
            nested = value.get(key)
            if isinstance(nested, str):
                return nested
            if isinstance(nested, (int, float, bool)):
                return str(nested)
    return ""


def _status_text_indicates_canceled(value: Any) -> bool:
    s = _coerce_status_text(value).strip().lower()
    return bool(s) and "partial" not in s and ("canceled" in s or "cancelled" in s)


def _incoming_item_is_canceled(item_data: dict[str, Any]) -> bool:
    status = item_data.get("status")
    if isinstance(status, dict):
        if _status_text_indicates_canceled(status.get("normalizedStatus")):
            return True
        if _status_text_indicates_canceled(status.get("rawStatusCode")):
            return True
    elif _status_text_indicates_canceled(status):
        return True
    return False


def _store_fulfillment_complete(normalized: dict[str, Any]) -> bool | None:
    """Check fulfillment coverage using the retailer's lines and package statuses."""
    items = normalized.get("items") or []
    if not items:
        return None

    retailer = str(normalized.get("store") or "").strip().lower()
    shipments = normalized.get("shipments") or []
    complete_shipments = set()
    for shipment in shipments:
        status_info = shipment.get("status") or {}
        if retailer == "amazon" and len(shipments) > 1 and not status_info.get("normalizedStatus"):
            # Amazon can copy the order header (the first package's status)
            # into rawStatusType when another package has no status of its own.
            status_info = {"message": status_info.get("message")}
        status = _incoming_shipment_status(status_info, is_walmart=retailer == "walmart")
        shipment_id = shipment.get("shipmentId")
        if shipment_id and (store_status_is_delivered(status) or _status_text_indicates_canceled(status)):
            complete_shipments.add(shipment_id)

    for item in items:
        if _incoming_item_is_canceled(item):
            continue
        parts = item.get("shipments") or []
        if not parts:
            if not store_status_is_delivered(_coerce_status_text(item.get("status"))):
                return False
            continue
        if any(part.get("shipmentId") not in complete_shipments for part in parts):
            return False
        ordered = (item.get("quantities") or {}).get("ordered") or 1
        try:
            if sum(int(part.get("quantity") or 1) for part in parts) < int(ordered):
                return False
        except (TypeError, ValueError, OverflowError):
            return False
    return True


def _normalized_order_is_canceled(normalized: dict[str, Any]) -> bool:
    """Return whether the payload explicitly marks the whole order canceled.

    Item and shipment statuses describe only their own records. Retailers may
    also report a partially canceled fulfillment state when another item in the
    same order has shipped, which must not cancel the shipped sibling.
    """
    candidates: list[Any] = [
        normalized.get("status"),
        normalized.get("orderStatus"),
    ]
    external = normalized.get("externalOrder") or {}
    if isinstance(external, dict):
        status_type = external.get("statusType")
        if str(normalized.get("store") or "").lower() == "walmart":
            # Older Walmart normalizers promoted any canceled group to this
            # field. A sibling group with an active status disproves that
            # synthesized whole-order cancellation.
            for shipment in normalized.get("shipments") or []:
                status = shipment.get("status") or {}
                status_text = _coerce_status_text(status).strip()
                if status_text and (
                    "partial" in status_text.lower()
                    or not _status_text_indicates_canceled(status)
                ):
                    status_type = None
                    break
        candidates.extend(
            [
                external.get("status"),
                external.get("orderStatus"),
                external.get("fulfillmentStatus"),
                external.get("state"),
                status_type,
            ]
        )

    for candidate in candidates:
        status_text = _coerce_status_text(candidate).strip().lower()
        if (
            "partial" not in status_text
            and ("canceled" in status_text or "cancelled" in status_text)
        ):
            return True

    # Do not treat cancellations.orderLevel / itemLevelReasons as cancel proof.
    # Walmart (and similar) payloads include those as reason catalogs on active
    # orders; real cancel state comes from status fields above.

    return False


def _mark_item_canceled(item: Item) -> None:
    if item.status == ItemStatus.CANCELED:
        return
    item.status = ItemStatus.CANCELED
    if item.canceled_at is None:
        item.canceled_at = datetime.now(timezone.utc)


def _items_have_tracking(db: Session, items: list[Item]) -> dict[int, bool]:
    shipment_ids = {
        si.shipment_id
        for item in items
        for si in (item.shipment_items or [])
    }
    tracked_shipment_ids: set[int] = set()
    if shipment_ids:
        for s in db.query(Shipment).filter(Shipment.id.in_(shipment_ids)):
            if (s.tracking_number or "").strip():
                tracked_shipment_ids.add(s.id)
    return {
        item.id: any(
            si.shipment_id in tracked_shipment_ids for si in (item.shipment_items or [])
        )
        for item in items
    }


def _status_after_uncancel(item: Item, *, has_tracking: bool) -> ItemStatus:
    """Infer pre-cancel status from retained timestamps / tracking."""
    if item.scanned_at is not None:
        return ItemStatus.SCANNED
    if item.submitted_at is not None:
        return ItemStatus.SUBMITTED
    if has_tracking:
        return ItemStatus.SHIPPED
    return ItemStatus.PURCHASED


def _uncancel_item(item: Item, *, has_tracking: bool) -> None:
    if item.status != ItemStatus.CANCELED:
        return
    item.status = _status_after_uncancel(item, has_tracking=has_tracking)
    item.canceled_at = None


def _apply_canceled_statuses(
    existing_items: list[Item],
    normalized: dict[str, Any],
    incoming_by_name: dict[str, dict[str, Any]] | None = None,
    *,
    db: Session | None = None,
) -> None:
    order_canceled = _normalized_order_is_canceled(normalized)
    best_buy_statuses = _best_buy_canceled_lines(normalized)
    if incoming_by_name is None:
        incoming_by_name = _aggregate_incoming_items_by_name(normalized.get("items") or [])

    tracking_by_id = _items_have_tracking(db, existing_items) if db is not None else {}

    for item in existing_items:
        desc = (item.description or "").strip()
        incoming = incoming_by_name.get(desc)
        item_incoming_canceled = bool(incoming and incoming.get("is_canceled"))
        if best_buy_statuses is not None:
            if item.import_line_key not in best_buy_statuses and not order_canceled:
                continue
            item_incoming_canceled = best_buy_statuses.get(item.import_line_key, False)
        if order_canceled or item_incoming_canceled:
            _mark_item_canceled(item)
        elif item.status == ItemStatus.CANCELED:
            _uncancel_item(
                item,
                has_tracking=tracking_by_id.get(item.id, False),
            )


def _best_buy_canceled_lines(normalized: dict[str, Any]) -> dict[str, bool] | None:
    if _resolve_store_name(normalized.get("store") or "") != best_buy_import.STORE_NAME:
        return None
    return {
        key: _incoming_item_is_canceled(row)
        for row in normalized.get("items") or []
        for key in (row.get("logicalItemId"), row.get("legacyLogicalItemId")) if key
    }


def _restore_best_buy_line_ids(normalized: dict, order: Order) -> dict:
    """Keep known retailer line ids across incomplete API or page captures."""
    saved = (order.best_buy_details or {}).get("items", [])
    if not saved:
        return normalized
    legacy_by_key = {row["id"]: row["legacyLogicalItemId"] for row in saved if row.get("legacyLogicalItemId")}
    details = normalized.get("bestBuyDetails")
    current_items = (details or {}).get("items") or []
    current_by_key = {row["id"]: row for row in current_items}
    items = normalized.get("items") or []
    active_keys = {row.get("logicalItemId") for row in items}
    key_by_legacy = {
        legacy: key for key, legacy in legacy_by_key.items()
        if key not in active_keys and (not current_by_key or key in current_by_key)
    }
    result = {**normalized, "items": [
        {**row, "logicalItemId": key_by_legacy.get(row.get("logicalItemId"), row.get("logicalItemId"))}
        for row in items
    ]}
    if details and current_items:
        result["bestBuyDetails"] = {
            **details, "items": [
                {"legacyLogicalItemId": legacy_by_key.get(row["id"]), **row}
                if row["id"] in legacy_by_key else row
                for row in current_items
            ],
            "shipments": [
                {**shipment, "lineIds": [key_by_legacy.get(key, key) for key in shipment["lineIds"]]}
                for shipment in details.get("shipments", [])
            ],
        }
    return result


def _aggregate_incoming_items_by_name(
    incoming_items: list[dict[str, Any]],
) -> dict[str, dict[str, Any]]:
    """Collapse duplicate line items (e.g. one per Walmart shipment group) by name."""
    by_name: dict[str, dict[str, Any]] = {}
    for inc_item in incoming_items:
        name = (inc_item.get("name") or "").strip()
        if not name:
            continue
        pricing = inc_item.get("pricing") or {}
        quantities = inc_item.get("quantities") or {}
        inc_qty = quantities.get("ordered") or 1
        inc_price = _normalize_price_for_diff(pricing.get("unitPrice"))
        inc_line_total = _normalize_price_for_diff(pricing.get("lineTotal"))

        if name not in by_name:
            by_name[name] = {
                "total_quantity": 0,
                "unit_price": inc_price,
                "line_total": 0.0 if inc_line_total is not None else None,
                "is_canceled": False,
            }
        by_name[name]["total_quantity"] += inc_qty
        if _incoming_item_is_canceled(inc_item):
            by_name[name]["is_canceled"] = True
        if inc_line_total is not None:
            current_total = by_name[name]["line_total"]
            by_name[name]["line_total"] = (
                inc_line_total if current_total is None else current_total + inc_line_total
            )
    return by_name


def _unique_titles_by_upc(lines: Iterable[tuple[str, str | None]]) -> dict[str, str]:
    """Require a one-to-one mapping even when a product spans shipment rows."""
    titles: dict[str, set[str]] = defaultdict(set)
    barcodes: dict[str, set[str | None]] = defaultdict(set)
    for name, raw_upc in lines:
        upc = product_upc(raw_upc)
        barcodes[name].add(upc)
        if upc:
            titles[upc].add(name)
    return {
        upc: name for upc, names in titles.items() if len(names) == 1
        for name in names if name and len(barcodes[name]) == 1
    }


def _match_retitled_items(
    normalized: dict[str, Any], existing_items: list[Item], existing_shipments: list[Shipment]
) -> dict[str, Any]:
    """Reuse an unambiguous shipment line when the retailer changes its title.

    Tracking alone is insufficient: packages can contain multiple products.
    Match a single product per tracking number or a unique Walmart UPC.
    Require equal quantity and equal unit cost.
    Preserve the local description and all downstream receipt/payment data.
    """
    incoming = normalized.get("items") or []
    store = _resolve_store_name(normalized.get("store") or "")
    if store == best_buy_import.STORE_NAME:
        titles_by_line: dict[str, set[str]] = defaultdict(set)
        for item in existing_items:
            if item.import_line_key and item.description:
                titles_by_line[item.import_line_key].add(item.description)
        titles = {key: next(iter(names)) for key, names in titles_by_line.items() if len(names) == 1}
        if titles:
            incoming = [
                {**item, "name": titles.get(item.get("logicalItemId")) or
                 titles.get(item.get("legacyLogicalItemId")) or item.get("name")}
                for item in incoming
            ]
            normalized = {**normalized, "items": incoming}
    incoming_by_name = _aggregate_incoming_items_by_name(incoming)
    existing_by_name: dict[str, list[Item]] = {}
    existing_names_by_tracking: dict[str, set[str]] = {}
    shipments_by_id = {s.id: s for s in existing_shipments}
    for item in existing_items:
        name = (item.description or "").strip()
        existing_by_name.setdefault(name, []).append(item)
        for link in item.shipment_items:
            shipment = shipments_by_id.get(link.shipment_id)
            if shipment:
                for key in _shipment_db_keys(shipment):
                    existing_names_by_tracking.setdefault(key, set()).add(name)

    sources = {s.get("shipmentId"): s for s in normalized.get("shipments") or []}
    incoming_names_by_tracking: dict[str, set[str]] = {}
    for item in incoming:
        name = (item.get("name") or "").strip()
        for link in item.get("shipments") or []:
            tracking = (sources.get(link.get("shipmentId"), {}).get("trackingNumber") or "").strip()
            if tracking:
                incoming_names_by_tracking.setdefault(tracking, set()).add(name)

    pairs: set[tuple[str, str]] = set()
    if store == "Walmart":
        # Store deliveries can share order-number tracking, or have none yet.
        local_titles = _unique_titles_by_upc(
            ((row.description or "").strip(), row.upc) for row in existing_items
        )
        incoming_titles = _unique_titles_by_upc(
            ((row.get("name") or "").strip(), row.get("upc")) for row in incoming
        )
        for upc in local_titles.keys() & incoming_titles.keys():
            pairs.add((incoming_titles[upc], local_titles[upc]))

    for tracking, names in incoming_names_by_tracking.items():
        local_names = existing_names_by_tracking.get(tracking, set())
        if len(names) == len(local_names) == 1:
            pairs.add((next(iter(names)), next(iter(local_names))))

    candidates: dict[str, set[str]] = {}
    for name, local_name in pairs:
        if name in existing_by_name or local_name in incoming_by_name:
            continue
        rows = existing_by_name[local_name]
        summary = incoming_by_name[name]
        price = summary["unit_price"]
        if (
            price is not None
            and sum(row.quantity for row in rows) == summary["total_quantity"]
            and all(row.price_paid is not None and not _prices_differ_for_diff(
                _normalize_price_for_diff(row.price_paid), price
            ) for row in rows)
        ):
            candidates.setdefault(name, set()).add(local_name)

    aliases = {name: next(iter(names)) for name, names in candidates.items() if len(names) == 1}
    # Two incoming titles must never claim the same local product.
    aliases = {name: target for name, target in aliases.items()
               if list(aliases.values()).count(target) == 1}
    if not aliases:
        return normalized
    return {**normalized, "items": [
        {**item, "name": aliases.get((item.get("name") or "").strip(), item.get("name"))}
        for item in incoming
    ]}


def _sync_existing_item_quantities_and_prices(
    db: Session,
    normalized: dict[str, Any],
    existing_items: list[Item],
) -> None:
    """Reconcile aggregated line quantities/prices for an existing order.

    Shipment linking skips rows that already exist, so quantity and unit-price
    changes detected in the diff would otherwise never be persisted.
    """
    incoming_by_name = _aggregate_incoming_items_by_name(normalized.get("items") or [])
    if not incoming_by_name:
        return

    groups: dict[str, list[Item]] = {}
    for item in existing_items:
        desc = (item.description or "").strip()
        if desc:
            groups.setdefault(desc, []).append(item)

    shipment_ids = {
        si.shipment_id
        for item in existing_items
        for si in item.shipment_items
    }
    tracked_shipment_ids: set[int] = set()
    if shipment_ids:
        for s in db.query(Shipment).filter(Shipment.id.in_(shipment_ids)):
            if (s.tracking_number or "").strip():
                tracked_shipment_ids.add(s.id)

    def _item_has_tracking(item: Item) -> bool:
        return any(si.shipment_id in tracked_shipment_ids for si in item.shipment_items)

    for name, incoming in incoming_by_name.items():
        group = groups.get(name)
        if not group:
            continue

        inc_qty = incoming["total_quantity"]
        inc_price = incoming["unit_price"]

        unlocked = [i for i in group if not item_locked_for_store_reimport(i)]

        if inc_price is not None:
            for item in unlocked:
                item.price_paid = inc_price

        current_total = sum(i.quantity or 1 for i in group)
        if inc_qty == current_total:
            continue

        if inc_qty > current_total:
            if not unlocked:
                continue
            target = min(unlocked, key=lambda i: (bool(i.shipment_items), i.id))
            target.quantity = (target.quantity or 1) + (inc_qty - current_total)
            continue

        excess = current_total - inc_qty
        # Prefer trimming untracked / placeholder lines before anything that
        # already has a real tracking number (e.g. Amazon 3+3 later shipping
        # as one package must not delete the newly tracked row).
        # Never trim shipped/submitted/scanned/return-process lines.
        for item in sorted(
            unlocked,
            key=lambda i: (
                _item_has_tracking(i),
                bool(i.payment_line_items),
                not bool(i.shipment_items),
                i.id,
            ),
        ):
            if excess <= 0:
                break
            qty = item.quantity or 1
            if item.payment_line_items:
                reducible = max(0, qty - 1)
                take = min(excess, reducible)
                if take > 0:
                    item.quantity = qty - take
                    excess -= take
                continue
            if qty <= excess:
                excess -= qty
                db.delete(item)
                if item in existing_items:
                    existing_items.remove(item)
            else:
                item.quantity = qty - excess
                excess = 0


def _build_order_diff(
    db: Session,
    linked_order: Order | None,
    normalized: dict[str, Any],
    *,
    existing_items: list[Item] | None = None,
    existing_shipments: list[Shipment] | None = None,
) -> dict[str, Any]:
    """Build a structured diff between an existing order and the incoming import.

    For consumers that only care about a coarse view, the older 'changes' arrays are
    still present and contain field names.  For richer UIs, additional metadata is
    attached that includes before/after values for specific fields.
    """
    if not linked_order:
        return {"is_existing_order": False}
    normalized = _restore_best_buy_line_ids(normalized, linked_order)

    if existing_items is None:
        existing_items = (
            db.query(Item)
            .options(joinedload(Item.shipment_items))
            .filter(Item.order_id == linked_order.id)
            .all()
        )

    if existing_shipments is None:
        existing_shipment_ids: set[int] = set()
        for item in existing_items:
            for si in item.shipment_items:
                existing_shipment_ids.add(si.shipment_id)
        existing_shipments = (
            db.query(Shipment).filter(Shipment.id.in_(existing_shipment_ids)).all()
            if existing_shipment_ids
            else []
        )

    normalized = _match_retitled_items(normalized, existing_items, existing_shipments)

    # --- Item comparison (aggregate by description since items may be split per shipment) ---
    existing_by_desc: dict[str, dict[str, Any]] = {}
    for item in existing_items:
        desc = (item.description or "").strip()
        if desc not in existing_by_desc:
            existing_by_desc[desc] = {
                "total_quantity": 0,
                "price_paid": _normalize_price_for_diff(item.price_paid),
                "statuses": set(),
            }
        existing_by_desc[desc]["total_quantity"] += item.quantity
        if item.status:
            existing_by_desc[desc]["statuses"].add(
                item.status.value if hasattr(item.status, "value") else str(item.status)
            )

    incoming_by_name = _aggregate_incoming_items_by_name(normalized.get("items") or [])
    order_is_canceled = _normalized_order_is_canceled(normalized)
    best_buy_statuses = _best_buy_canceled_lines(normalized)
    incoming_identities: dict[str, list[dict[str, Any]]] = {}
    for index, raw in enumerate(normalized.get("items") or []):
        incoming_identities.setdefault((raw.get("name") or "").strip(), []).append(import_identity(raw, index))
    tracking_by_id = _items_have_tracking(db, existing_items)
    items_by_desc: dict[str, list[Item]] = {}
    for item in existing_items:
        desc = (item.description or "").strip()
        if desc:
            items_by_desc.setdefault(desc, []).append(item)
    matched_items: list[dict[str, Any]] = []
    added_items: list[dict[str, Any]] = []

    for name, incoming in incoming_by_name.items():
        inc_qty = incoming["total_quantity"]
        inc_price = incoming["unit_price"]
        inc_line_total = incoming["line_total"]

        if name in existing_by_desc:
            existing = existing_by_desc.pop(name)
            changes: list[str] = []
            detailed_changes: list[dict[str, Any]] = []

            upc_backfills = {
                matching_import_upc(item, incoming_identities.get(name, []))
                for item in items_by_desc.get(name, []) if not item.upc
            } - {None}
            if upc_backfills:
                changes.append("upc")
                detailed_changes.append({"field": "upc", "before": None,
                                         "after": ", ".join(sorted(upc_backfills))})

            if _prices_differ_for_diff(existing["price_paid"], inc_price):
                changes.append("price")
                detailed_changes.append(
                    {
                        "field": "price",
                        "before": existing["price_paid"],
                        "after": inc_price,
                    }
                )
            if existing["total_quantity"] != inc_qty:
                changes.append("quantity")
                detailed_changes.append(
                    {
                        "field": "quantity",
                        "before": existing["total_quantity"],
                        "after": inc_qty,
                    }
                )

            incoming_canceled = order_is_canceled or incoming.get("is_canceled", False)
            non_canceled_statuses = existing["statuses"] - {"canceled"}
            if best_buy_statuses is not None:
                status_changes = [
                    (item, best_buy_statuses[item.import_line_key])
                    for item in items_by_desc.get(name, [])
                    if item.import_line_key in best_buy_statuses
                    and (item.status == ItemStatus.CANCELED) != best_buy_statuses[item.import_line_key]
                ]
                if status_changes:
                    changes.append("status")
                    detailed_changes.append({
                        "field": "status",
                        "before": sorted({item.status.value for item, _ in status_changes}),
                        "after": sorted({
                            ItemStatus.CANCELED.value if canceled else
                            _status_after_uncancel(item, has_tracking=tracking_by_id.get(item.id, False)).value
                            for item, canceled in status_changes
                        }),
                    })
            elif incoming_canceled and non_canceled_statuses:
                changes.append("status")
                detailed_changes.append(
                    {
                        "field": "status",
                        "before": sorted(existing["statuses"]),
                        "after": ["canceled"],
                    }
                )
            elif not incoming_canceled and "canceled" in existing["statuses"]:
                after_statuses: set[str] = set()
                for item in items_by_desc.get(name, []):
                    if item.status == ItemStatus.CANCELED:
                        after_statuses.add(
                            _status_after_uncancel(
                                item,
                                has_tracking=tracking_by_id.get(item.id, False),
                            ).value
                        )
                    elif item.status:
                        after_statuses.add(
                            item.status.value
                            if hasattr(item.status, "value")
                            else str(item.status)
                        )
                changes.append("status")
                detailed_changes.append(
                    {
                        "field": "status",
                        "before": sorted(existing["statuses"]),
                        "after": sorted(after_statuses),
                    }
                )

            matched_items.append(
                {
                    "name": name,
                    "current": {
                        "quantity": existing["total_quantity"],
                        "price_paid": existing["price_paid"],
                        "statuses": sorted(existing["statuses"]),
                    },
                    "incoming": {
                        "quantity": inc_qty,
                        "unit_price": inc_price,
                        "line_total": inc_line_total,
                    },
                    "changes": changes,
                    "detailed_changes": detailed_changes,
                }
            )
        else:
            added_items.append(
                {
                    "name": name,
                    "quantity": inc_qty,
                    "unit_price": inc_price,
                    "line_total": inc_line_total,
                }
            )

    unmatched_existing = [
        {
            "description": desc,
            "quantity": data["total_quantity"],
            "price_paid": data["price_paid"],
            "statuses": sorted(data["statuses"]),
        }
        for desc, data in existing_by_desc.items()
    ]

    if order_is_canceled:
        for entry in unmatched_existing:
            if set(entry["statuses"]) - {"canceled"}:
                entry["changes"] = ["status"]
    else:
        for entry in unmatched_existing:
            if "canceled" in entry["statuses"]:
                entry["changes"] = ["status"]

    # --- Shipment comparison (match by Walmart original tracking or tracking number) ---
    existing_shipments_by_lookup_key = _shipments_by_lookup_key(existing_shipments)

    incoming_shipments = normalized.get("shipments") or []
    matched_shipments: list[dict[str, Any]] = []
    added_shipments: list[dict[str, Any]] = []
    used_existing_lookup_keys: set[str] = set()
    used_existing_shipment_ids: set[int] = set()

    store_name = (normalized.get("store") or "").strip()
    incoming_ext = normalized.get("externalOrder") or {}
    external_order_id = str(incoming_ext.get("id") or "").strip()
    is_walmart = store_name.lower() == "walmart"
    pending_shipments = {
        shipment.id: shipment for shipment in existing_shipments
        if is_walmart and not _shipment_db_keys(shipment)
    }
    pending_ids_by_payload_id: dict[str, set[int]] = {}
    for index, item_data in enumerate((normalized.get("items") or []) if pending_shipments else []):
        candidates = items_by_desc.get((item_data.get("name") or "").strip(), [])
        line_key = import_identity(item_data, index)["import_line_key"]
        matching = [item for item in candidates if item.import_line_key == line_key]
        pending_ids = {
            link.shipment_id for item in matching or candidates
            for link in item.shipment_items if link.shipment_id in pending_shipments
        }
        if pending_ids:
            for part in item_data.get("shipments") or []:
                shipment_id = part.get("shipmentId")
                if isinstance(shipment_id, str) and shipment_id:
                    pending_ids_by_payload_id.setdefault(shipment_id, set()).update(pending_ids)

    for inc_ship in incoming_shipments:
        if not isinstance(inc_ship, dict):
            continue
        tracking_raw = inc_ship.get("trackingNumber")
        fulfillment_type = _shipment_fulfillment_type(inc_ship)
        tracking_key, _, db_key = _db_shipment_lookup_key(
            store_name,
            external_order_id,
            tracking_raw,
            fulfillment_type=fulfillment_type,
            shipment_status=inc_ship.get("status"),
        )
        if best_buy_statuses is not None and not tracking_key:
            # Pending Best Buy groups are available for review but do not
            # represent a shipment that approval can save.
            continue

        tracking_display = (
            tracking_raw
            if tracking_key and isinstance(tracking_raw, str) and tracking_raw.strip()
            else tracking_key
        )
        delivery = inc_ship.get("deliveryDate")
        status_info = inc_ship.get("status") or {}
        incoming_status = _incoming_shipment_status(status_info, is_walmart=is_walmart)
        payload_id = inc_ship.get("shipmentId")
        existing_s = _find_existing_shipment(
            existing_shipments_by_lookup_key,
            db_key=db_key,
            tracking_key=tracking_key,
        )
        if existing_s is None and (not tracking_key or incoming_status == "Delayed") and isinstance(payload_id, str):
            pending_ids = pending_ids_by_payload_id.get(payload_id, set())
            if len(pending_ids) == 1:
                existing_s = pending_shipments[next(iter(pending_ids))]
        if is_walmart:
            incoming_status = _walmart_delay_status(
                incoming_status,
                existing_s.status if existing_s else None,
                tracking_key or (existing_s.tracking_number if existing_s else None),
            )
        fulfillment_status = (
            incoming_status if is_walmart and incoming_status in _WALMART_FULFILLMENT_STATUSES.values()
            else None
        )
        walmart_diff_fields = (
            {"shipment_id": payload_id, "fulfillment_status": fulfillment_status} if is_walmart else {}
        )

        if existing_s is not None:
            if existing_s.id in used_existing_shipment_ids:
                continue
            used_existing_shipment_ids.add(existing_s.id)
            for matched_key in _shipment_db_keys(existing_s):
                used_existing_lookup_keys.add(matched_key)
            ship_changes: list[str] = []
            detailed_ship_changes: list[dict[str, Any]] = []
            existing_delivered_raw = (
                existing_s.delivered_at.isoformat() if existing_s.delivered_at else None
            )
            existing_delivered_date = _shipment_delivery_calendar_key(existing_delivered_raw)
            incoming_delivered_date = _shipment_delivery_calendar_key(
                delivery if isinstance(delivery, str) else None
            )

            # Only flag delivery when the import supplies a parseable date that
            # differs from what we already have. Missing incoming dates should
            # not look like a change once delivered_at is already stored.
            delivery_changed = (
                incoming_delivered_date is not None
                and existing_delivered_date != incoming_delivered_date
            )
            if delivery_changed:
                ship_changes.append("delivery_date")
                detailed_ship_changes.append(
                    {
                        "field": "delivery_date",
                        "before": existing_delivered_raw,
                        "after": delivery,
                    }
                )

            delivery_dates_locked = (
                existing_delivered_date is not None
                and incoming_delivered_date is not None
                and existing_delivered_date == incoming_delivered_date
            )
            status_changed = (
                (not delivery_dates_locked or fulfillment_status is not None)
                and _shipment_statuses_differ_for_diff(
                    existing_s.status,
                    incoming_status,
                )
            )
            if status_changed:
                ship_changes.append("status")
                detailed_ship_changes.append(
                    {
                        "field": "status",
                        "before": existing_s.status,
                        "after": incoming_status,
                    }
                )

            matched_shipments.append(
                {
                    **walmart_diff_fields,
                    "tracking_number": tracking_display,
                    "current": {
                        "delivered_at": existing_delivered_raw,
                        "status": existing_s.status,
                    },
                    "incoming": {
                        "delivery_date": delivery,
                        "status_message": status_info.get("message"),
                        "status_code": status_info.get("rawStatusType")
                        or status_info.get("statusType"),
                    },
                    "changes": ship_changes,
                    "detailed_changes": detailed_ship_changes,
                }
            )
        else:
            added_shipments.append(
                {
                    **walmart_diff_fields,
                    "tracking_number": tracking_display,
                    "delivery_date": delivery,
                    "status_message": status_info.get("message"),
                    "status_code": status_info.get("rawStatusType")
                    or status_info.get("statusType"),
                }
            )

    unmatched_existing_shipments = []
    for s in existing_shipments:
        db_keys = _shipment_db_keys(s)
        if db_keys and not db_keys.intersection(used_existing_lookup_keys):
            unmatched_existing_shipments.append(
                {
                    "tracking_number": s.tracking_number,
                    "delivered_at": s.delivered_at.isoformat() if s.delivered_at else None,
                }
            )

    # --- Order-level comparison ---
    order_changes: dict[str, Any] = {}
    incoming_ext = normalized.get("externalOrder") or {}
    incoming_date_raw = incoming_ext.get("orderDate")
    existing_date_raw = (
        linked_order.purchase_date.isoformat() if linked_order.purchase_date else None
    )
    existing_date = _normalize_iso_datetime_str(existing_date_raw)
    incoming_date = _normalize_iso_datetime_str(incoming_date_raw)
    if existing_date != incoming_date:
        order_changes["purchase_date"] = {
            "current": existing_date_raw,
            "incoming": incoming_date_raw,
        }

    incoming_discount = normalized.get("orderDiscount")
    incoming_discount_num: float | None = None
    if isinstance(incoming_discount, (int, float)) and math.isfinite(incoming_discount):
        incoming_discount_num = float(incoming_discount)
    existing_discount_num = float(linked_order.order_discount) if linked_order.order_discount is not None else 0.0
    if incoming_discount_num is not None and abs(existing_discount_num - incoming_discount_num) >= 0.005:
        order_changes["order_discount"] = {
            "current": existing_discount_num,
            "incoming": incoming_discount_num,
        }

    invoice_to_save = bool(
        (normalized.get("invoicePdfBase64") or normalized.get("invoiceHtml"))
        and invoice_pdf_needs_replacement(linked_order.invoice_pdf_path)
    )
    has_changes = bool(
        invoice_to_save
        or order_changes
        or any(m["changes"] for m in matched_items)
        or added_items
        or unmatched_existing
        or any(m["changes"] for m in matched_shipments)
        or added_shipments
    )

    return {
        "is_existing_order": True,
        "has_changes": has_changes,
        "invoice_to_save": invoice_to_save,
        "current_order": {
            "buying_group_id": linked_order.buying_group_id,
            "store_account_id": linked_order.store_account_id,
        },
        "order": order_changes,
        "items": {
            "matched": matched_items,
            "added": added_items,
            "unmatched_existing": unmatched_existing,
        },
        "shipments": {
            "matched": matched_shipments,
            "added": added_shipments,
            "unmatched_existing": unmatched_existing_shipments,
        },
    }


def _create_or_find_order(
    db: Session,
    normalized: dict[str, Any],
    external_order_id: str,
    store_name: str,
    current_user: User,
    store_account_id: int | None = None,
    store_id: int | None = None,
) -> Order:
    """Return an existing order matched by store_order_number, or create a new one."""
    existing = _find_import_order(db, external_order_id, store_name)
    if existing:
        return existing

    external_order = normalized.get("externalOrder") or {}
    order_date_raw = external_order.get("orderDate")
    purchase_date = (
        _parse_order_date_str(order_date_raw)
        if isinstance(order_date_raw, str)
        else None
    )

    store = db.get(Store, store_id) if store_id is not None else _get_or_create_store(db, _resolve_store_name(store_name), current_user.id)

    incoming_discount = normalized.get("orderDiscount")
    order_discount: float = 0.0
    if isinstance(incoming_discount, (int, float)) and math.isfinite(incoming_discount):
        order_discount = float(incoming_discount)

    is_best_buy = _resolve_store_name(store_name) == best_buy_import.STORE_NAME
    totals = normalized.get("totals") or {}
    order = Order(
        user_id=current_user.id,
        store_id=store.id,
        store_account_id=store_account_id,
        buying_group_id=None,
        store_order_number=external_order_id,
        status="imported",
        purchase_date=purchase_date,
        shipping=totals.get("shipping") if is_best_buy else None,
        sales_tax=totals.get("tax") if is_best_buy else (
            costco_sales_tax(normalized) if store_name.strip().lower() == "costco" else None
        ),
        order_discount=order_discount,
        notes="Imported from external store payload.",
    )
    db.add(order)
    db.flush()
    return order


def _apply_items_and_shipments(
    db: Session,
    normalized: dict[str, Any],
    store_name: str,
    order: Order,
    item_payouts: list[float | None] | None = None,
    external_order_id: str | None = None,
    *,
    existing_order: bool = False,
) -> None:
    """Create items and shipments from a normalized payload, skipping duplicates.

    When *existing_order* is True, shipment tracking/status is updated and
    tracking is attached to existing line items — splitting lines when a
    shipment slice quantity is less than the matched item quantity.
    """
    items = normalized.get("items") or []
    payouts = item_payouts or []
    shipments = normalized.get("shipments") or []
    is_best_buy = _resolve_store_name(store_name) == best_buy_import.STORE_NAME
    is_walmart = store_name.strip().lower() == "walmart"

    existing_items = (
        db.query(Item)
        .options(joinedload(Item.shipment_items))
        .filter(Item.order_id == order.id)
        .all()
    )

    if existing_items:
        existing_order = True
        if is_best_buy:
            upgraded_keys = {
                row["legacyLogicalItemId"]: row["logicalItemId"] for row in items
                if row.get("legacyLogicalItemId") and row.get("logicalItemId")
            }
            for item in existing_items:
                if item.import_line_key in upgraded_keys:
                    item.import_line_key = upgraded_keys[item.import_line_key]

    if not existing_order and store_name.strip().lower() == "costco":
        defaults = default_costco_payouts(normalized)
        payouts = [payouts[i] if i < len(payouts) and payouts[i] is not None else default
                   for i, default in enumerate(defaults)]

    existing_shipment_ids: set[int] = set()
    for ei in existing_items:
        for si in ei.shipment_items:
            existing_shipment_ids.add(si.shipment_id)

    existing_shipments: list[Shipment] = []
    if existing_shipment_ids:
        existing_shipments = list(
            db.query(Shipment).filter(Shipment.id.in_(existing_shipment_ids))
        )

    existing_shipments_by_id: dict[int, Shipment] = {
        s.id: s for s in existing_shipments
    }

    normalized = _match_retitled_items(normalized, existing_items, existing_shipments)
    items = normalized.get("items") or []
    included_names = bundled_no_payment_names(store_name, items)
    included_workflow_statuses = {
        item.id: item.status for item in existing_items
        if (item.description or "").strip() in included_names
        and (item.status in RETURN_PROCESS_STATUSES or item.status == ItemStatus.CANCELED)
    }

    existing_item_tracking_keys: set[tuple[str, str]] = set()
    for ei in existing_items:
        desc = (ei.description or "").strip()
        if not ei.shipment_items:
            existing_item_tracking_keys.add((desc, ""))
            continue
        for si in ei.shipment_items:
            s = existing_shipments_by_id.get(si.shipment_id)
            if not s:
                existing_item_tracking_keys.add((desc, ""))
                continue
            walmart_original = _walmart_tracking_from_notes(s.notes)
            if walmart_original:
                existing_item_tracking_keys.add((desc, walmart_original))
            tracking = (s.tracking_number or "").strip() if s.tracking_number else ""
            if tracking:
                existing_item_tracking_keys.add((desc, tracking))

    existing_shipments_by_lookup_key = _shipments_by_lookup_key(existing_shipments)
    pre_existing_item_ids: set[int] = {ei.id for ei in existing_items}

    shipments_by_id: dict[str, dict[str, Any]] = {}
    for s in shipments:
        sid = s.get("shipmentId")
        if isinstance(sid, str) and sid:
            shipments_by_id[sid] = s

    shipments_created: dict[str, Shipment] = {}
    used_existing_item_ids: set[int] = set()
    linked_item_ids: set[int] = set()
    processed_slice_keys: set[tuple[int, int, str]] = set()

    def item_tracking_keys(item: Item) -> set[str]:
        if not item.shipment_items:
            return {""}
        keys: set[str] = set()
        for si in item.shipment_items:
            s = existing_shipments_by_id.get(si.shipment_id)
            if not s:
                keys.add("")
                continue
            keys.update(_shipment_db_keys(s) or {""})
        return keys

    # Reserve locked quantities against exact incoming tracking matches before
    # mutable rows are considered. This prevents processing order from letting
    # an already-represented shipment consume an unshipped row intended for a
    # later, genuinely new tracking number.
    locked_items_by_name: dict[str, list[Item]] = {}
    locked_remaining_by_item_id: dict[int, int] = {}
    for existing_item in existing_items:
        if (
            existing_item.id not in pre_existing_item_ids
            or not item_locked_for_store_reimport(existing_item)
        ):
            continue
        item_name = (existing_item.description or "").strip()
        locked_items_by_name.setdefault(item_name, []).append(existing_item)
        locked_remaining_by_item_id[existing_item.id] = existing_item.quantity or 1

    locked_coverage_by_slice: dict[tuple[int, int], int] = {}
    for incoming_item_index, incoming_item in enumerate(items):
        incoming_name = (incoming_item.get("name") or "").strip()
        locked_candidates = locked_items_by_name.get(incoming_name, [])
        if not locked_candidates:
            continue
        for incoming_slice_index, incoming_slice in enumerate(
            incoming_item.get("shipments") or []
        ):
            incoming_sid_raw = incoming_slice.get("shipmentId")
            incoming_sid = (
                incoming_sid_raw if isinstance(incoming_sid_raw, str) else None
            )
            incoming_src = shipments_by_id.get(incoming_sid) or {} if incoming_sid else {}
            incoming_tracking, incoming_original, _ = _item_slice_key(
                store_name,
                external_order_id,
                incoming_src.get("trackingNumber"),
                incoming_sid,
                fulfillment_type=_shipment_fulfillment_type(incoming_src),
                shipment_status=incoming_src.get("status"),
            )
            incoming_keys = {
                key for key in (incoming_original, incoming_tracking) if key
            }
            if not incoming_keys:
                continue
            try:
                requested = max(int(incoming_slice.get("quantity") or 1), 1)
            except (TypeError, ValueError):
                requested = 1
            covered = 0
            for locked_item in locked_candidates:
                available = locked_remaining_by_item_id.get(locked_item.id, 0)
                if available <= 0:
                    continue
                if incoming_keys.isdisjoint(item_tracking_keys(locked_item)):
                    continue
                take = min(requested - covered, available)
                covered += take
                locked_remaining_by_item_id[locked_item.id] = available - take
                if covered >= requested:
                    break
            if covered:
                locked_coverage_by_slice[
                    (incoming_item_index, incoming_slice_index)
                ] = covered

    unmatched_locked_qty_by_name: dict[str, int] = {}
    for item_name, locked_candidates in locked_items_by_name.items():
        unmatched_locked_qty_by_name[item_name] = sum(
            locked_remaining_by_item_id.get(item.id, 0)
            for item in locked_candidates
        )


    def find_existing_item_for_tracking(
        name: str,
        db_key: str | None,
        tracking_key: str | None,
        item_data: dict[str, Any],
        item_index: int,
    ) -> Item | None:
        # Shipped/submitted/scanned/return-process lines keep their qty and
        # shipments; store re-imports must not peel or re-attach tracking.
        candidates = [
            ei
            for ei in existing_items
            if (ei.description or "").strip() == name
            and ei.id not in used_existing_item_ids
            and ei.id in pre_existing_item_ids
            and not item_locked_for_store_reimport(ei)
        ]
        if not candidates:
            return None
        if is_best_buy:
            sku = item_data.get("externalSku")
            line_key = item_data.get("logicalItemId")
            candidates = [item for item in candidates if not item.external_sku or item.external_sku == sku]
            candidates.sort(key=lambda item: item.import_line_key != line_key)

        match_keys = {k for k in (db_key, tracking_key) if k}
        if is_walmart:
            line_key = import_identity(item_data, item_index)["import_line_key"]
            for item in candidates:
                if item.import_line_key != line_key:
                    continue
                keys = item_tracking_keys(item)
                if keys == {""} or match_keys.intersection(keys):
                    used_existing_item_ids.add(item.id)
                    return item

        if match_keys:
            for ei in candidates:
                if match_keys.intersection(item_tracking_keys(ei)):
                    used_existing_item_ids.add(ei.id)
                    return ei

        for ei in candidates:
            if not ei.shipment_items and ei.id not in linked_item_ids:
                used_existing_item_ids.add(ei.id)
                return ei

        for ei in candidates:
            for si in ei.shipment_items:
                s = existing_shipments_by_id.get(si.shipment_id)
                if s and not (s.tracking_number or "").strip():
                    used_existing_item_ids.add(ei.id)
                    return ei

        if match_keys:
            for ei in candidates:
                if not match_keys.intersection(item_tracking_keys(ei)):
                    used_existing_item_ids.add(ei.id)
                    return ei

        return None

    def allocate_item_for_slice(item: Item, slice_qty: int, item_name: str) -> Item:
        """Keep *slice_qty* units on *item*; peel the rest into a new unlinked line."""
        if item_locked_for_store_reimport(item):
            return item
        qty = item.quantity or 1
        keep = min(max(slice_qty, 1), qty)
        if qty <= keep:
            return item
        item.quantity = keep
        remainder = Item(
            order_id=item.order_id,
            import_line_key=item.import_line_key,
            external_sku=item.external_sku,
            product_url=item.product_url,
            upc=item.upc,
            price_paid=item.price_paid,
            price_sold=item.price_sold,
            status=item.status,
            quantity=qty - keep,
            description=item.description,
            shipping=item.shipping,
            sales_tax=item.sales_tax,
        )
        db.add(remainder)
        db.flush()
        existing_items.append(remainder)
        # Later shipment slices must be able to attach to this peel (same
        # payout/pricing as the original). Without this, find_existing_item
        # skips the remainder and creates a new line with price_sold=0.
        pre_existing_item_ids.add(remainder.id)
        existing_item_tracking_keys.add((item_name, ""))
        return item

    def _inherited_payout_for_name(item_name: str):
        """Reuse price_sold from an existing same-description line when payouts weren't sent."""
        for ei in existing_items:
            if (ei.description or "").strip() != item_name:
                continue
            return ei.price_sold
        return 0

    def _shipment_item_for_item(item: Item) -> ShipmentItem | None:
        """Return the shipment_items row for this item (unique), including pending ORM state.

        Must check the collection / session.new before querying the DB: a prior
        link in this same apply may have appended a pending ShipmentItem that a
        SELECT would miss when autoflush has not run (double-relink → UniqueViolation).
        """
        for si in list(item.shipment_items or []):
            return si
        if item.id is not None:
            for obj in db.new:
                if isinstance(obj, ShipmentItem) and obj.item_id == item.id:
                    item.shipment_items.append(obj)
                    return obj
            si = (
                db.query(ShipmentItem)
                .filter(ShipmentItem.item_id == item.id)
                .first()
            )
            if si is not None:
                if si not in item.shipment_items:
                    item.shipment_items.append(si)
                return si
        return None

    def link_item_to_shipment(item: Item, shipment: Shipment, *, shipped: bool) -> None:
        # item_id is unique on shipment_items — never insert a second row.
        existing_si = _shipment_item_for_item(item)
        if existing_si is not None:
            if existing_si.shipment_id == shipment.id:
                linked_item_ids.add(item.id)
                if shipped:
                    advance_item_to_shipped(item)
            # Already linked (same or other shipment); never insert a second row.
            return
        # Pending duplicate guard (same item_id already staged this flush).
        for obj in db.new:
            if isinstance(obj, ShipmentItem) and obj.item_id == item.id:
                linked_item_ids.add(item.id)
                if shipped:
                    advance_item_to_shipped(item)
                return
        si = ShipmentItem(shipment_id=shipment.id, item_id=item.id)
        db.add(si)
        # Keep ORM collections in sync within this import transaction.
        item.shipment_items.append(si)
        existing_shipments_by_id[shipment.id] = shipment
        linked_item_ids.add(item.id)
        if shipped:
            advance_item_to_shipped(item)

    def relink_item_to_shipment(item: Item, shipment: Shipment, *, shipped: bool) -> None:
        """Move *item* onto *shipment*, dropping empty placeholder shipment links."""
        existing_si = _shipment_item_for_item(item)
        if existing_si is not None:
            if existing_si.shipment_id == shipment.id:
                linked_item_ids.add(item.id)
                if shipped:
                    advance_item_to_shipped(item)
                return
            old = existing_shipments_by_id.get(existing_si.shipment_id)
            if old is None:
                old = db.query(Shipment).filter(Shipment.id == existing_si.shipment_id).first()
                if old is not None:
                    existing_shipments_by_id[old.id] = old
            if old is not None and (old.tracking_number or "").strip():
                # Linked to a different real tracking — leave it; do not insert another row.
                linked_item_ids.add(item.id)
                return
            # Drop placeholder / unknown link before inserting the new one.
            if existing_si in item.shipment_items:
                item.shipment_items.remove(existing_si)
            db.delete(existing_si)
            db.flush()
        link_item_to_shipment(item, shipment, shipped=shipped)

    def _apply_shipment_fields(
        shipment: Shipment,
        *,
        tracking_key: str | None,
        delivery_raw: str | None,
        delivered_at: datetime | None,
        normalized_status: str | None,
        walmart_original: str | None,
    ) -> None:
        if tracking_key and not (shipment.tracking_number or "").strip():
            shipment.tracking_number = tracking_key
        if delivered_at is not None:
            old_key = _shipment_delivery_calendar_key(
                shipment.delivered_at.isoformat() if shipment.delivered_at else None
            )
            new_key = _shipment_delivery_calendar_key(delivery_raw)
            if new_key and old_key != new_key:
                shipment.delivered_at = delivered_at
        if is_walmart:
            normalized_status = _walmart_delay_status(normalized_status, shipment.status, shipment.tracking_number)
        if normalized_status is not None and normalized_status != (shipment.status or "").strip():
            shipment.status = normalized_status
        if walmart_original:
            base_notes = (shipment.notes or "").rstrip()
            note_line = f"Walmart tracking: {walmart_original}"
            if note_line not in base_notes.splitlines():
                shipment.notes = (
                    f"{base_notes}\n{note_line}" if base_notes else note_line
                )
        for reg_key in _shipment_db_keys(shipment):
            existing_shipments_by_lookup_key[reg_key] = shipment

    def get_or_create_shipment_for_slice(
        shipment_id: str | None,
        item_to_link: Item | None = None,
        *,
        allow_create: bool = True,
    ) -> Shipment | None:
        if not shipment_id:
            return None
        if shipment_id in shipments_created:
            shipment = shipments_created[shipment_id]
            if item_to_link is not None:
                relink_item_to_shipment(
                    item_to_link,
                    shipment,
                    shipped=bool((shipment.tracking_number or "").strip()),
                )
            return shipment
        src = shipments_by_id.get(shipment_id) or {}
        tracking_raw = src.get("trackingNumber")
        tracking_key, walmart_original = _normalize_tracking_for_store(
            store_name,
            external_order_id,
            tracking_raw,
            fulfillment_type=_shipment_fulfillment_type(src),
            shipment_status=src.get("status"),
        )

        # Parse delivery date (if any) and shipment-level status from the
        # normalized shipment slice.
        delivery_raw = src.get("deliveryDate")
        delivered_at = (
            _delivery_string_to_utc_datetime(delivery_raw)
            if isinstance(delivery_raw, str)
            else None
        )

        status_info = src.get("status") or {}
        normalized_status = _incoming_shipment_status(status_info, is_walmart=is_walmart)
        delivery_str = delivery_raw if isinstance(delivery_raw, str) else None

        # Prefer an existing shipment that already has this tracking so split
        # Amazon quantities that later share one package do not create duplicates.
        lookup_reg = walmart_original or tracking_key
        existing_shipment = _find_existing_shipment(
            existing_shipments_by_lookup_key,
            db_key=lookup_reg,
            tracking_key=tracking_key,
        )
        if existing_shipment is not None:
            _apply_shipment_fields(
                existing_shipment,
                tracking_key=tracking_key,
                delivery_raw=delivery_str,
                delivered_at=delivered_at,
                normalized_status=normalized_status,
                walmart_original=walmart_original,
            )
            shipments_created[shipment_id] = existing_shipment
            if item_to_link is not None:
                relink_item_to_shipment(
                    item_to_link,
                    existing_shipment,
                    shipped=bool(tracking_key),
                )
            return existing_shipment

        if item_to_link:
            # Newly imported tracked lines already have SHIPPED status, but
            # still need their initial shipment. Only existing lines are locked.
            if item_to_link.id in pre_existing_item_ids and item_locked_for_store_reimport(item_to_link):
                return None
            for si in item_to_link.shipment_items:
                s = existing_shipments_by_id.get(si.shipment_id)
                if s is not None and not (s.tracking_number or "").strip():
                    _apply_shipment_fields(
                        s,
                        tracking_key=tracking_key,
                        delivery_raw=delivery_str,
                        delivered_at=delivered_at,
                        normalized_status=normalized_status,
                        walmart_original=walmart_original,
                    )
                    shipments_created[shipment_id] = s
                    return s

        if not allow_create:
            return None

        shipment = Shipment(
            user_id=order.user_id,
            tracking_number=tracking_key,
            status=_walmart_delay_status(normalized_status, None, tracking_key) if is_walmart else normalized_status,
            shipped_at=None,
            delivered_at=delivered_at,
            notes=f"Imported from store '{store_name}'.",
        )
        if walmart_original:
            base_notes = (shipment.notes or "").rstrip()
            note_line = f"Walmart tracking: {walmart_original}"
            shipment.notes = f"{base_notes}\n{note_line}" if base_notes else note_line
        db.add(shipment)
        db.flush()
        shipments_created[shipment_id] = shipment
        existing_shipments_by_id[shipment.id] = shipment
        for reg_key in _shipment_db_keys(shipment):
            existing_shipments_by_lookup_key[reg_key] = shipment
        return shipment

    item_taxes = (default_costco_item_taxes(normalized)
                  if not existing_order and store_name.strip().lower() == "costco"
                  else [None] * len(items))
    for item_index, item_data in enumerate(items):
        name = (item_data.get("name") or "").strip()

        raw_payout = payouts[item_index] if item_index < len(payouts) else None
        payout = 0 if raw_payout is None else raw_payout

        pricing = item_data.get("pricing") or {}
        unit_price = pricing.get("unitPrice")
        quantity = item_data.get("quantities", {}).get("ordered") or 1
        unit_shipping = None
        item_tax = item_taxes[item_index]
        shipments_slices = item_data.get("shipments") or []
        if is_best_buy:
            # Keep pending groups in review. A later check can split them into
            # several real packages, so only persist shipments with tracking.
            shipments_slices = [
                part for part in shipments_slices
                if (shipments_by_id.get(part.get("shipmentId")) or {}).get("trackingNumber")
            ]
            if pricing.get("shipping") is not None:
                unit_shipping = pricing["shipping"] / quantity
            if pricing.get("tax") is not None:
                item_tax = pricing["tax"] / quantity

        has_tracking = False
        for slice_data in shipments_slices:
            sid = slice_data.get("shipmentId")
            if isinstance(sid, str) and sid:
                src = shipments_by_id.get(sid) or {}
                tracking_key, _, _ = _db_shipment_lookup_key(
                    store_name,
                    external_order_id,
                    src.get("trackingNumber"),
                    fulfillment_type=_shipment_fulfillment_type(src),
                    shipment_status=src.get("status"),
                )
                if tracking_key:
                    has_tracking = True
                    break

        status = ItemStatus.SHIPPED if has_tracking else ItemStatus.PURCHASED

        if not shipments_slices:
            if existing_order or (not is_best_buy and (name, "") in existing_item_tracking_keys):
                continue
            item = Item(
                order_id=order.id,
                **import_identity(item_data, item_index),
                price_paid=unit_price,
                price_sold=payout,
                status=status,
                quantity=quantity,
                description=name,
                shipping=unit_shipping,
                sales_tax=item_tax,
            )
            db.add(item)
            existing_items.append(item)
            existing_item_tracking_keys.add((name, ""))
            continue

        for slice_index, slice_data in enumerate(shipments_slices):
            shipment_id = slice_data.get("shipmentId")
            sid = shipment_id if isinstance(shipment_id, str) else None
            src = shipments_by_id.get(sid) or {} if sid else {}
            tracking_for_slice = src.get("trackingNumber")
            tracking_key, walmart_original, slice_key = _item_slice_key(
                store_name,
                external_order_id,
                tracking_for_slice,
                sid,
                fulfillment_type=_shipment_fulfillment_type(src),
                shipment_status=src.get("status"),
            )
            db_key = walmart_original or tracking_key

            try:
                slice_qty = max(int(slice_data.get("quantity") or 1), 1)
            except (TypeError, ValueError):
                slice_qty = 1
            processed_key = (item_index, slice_index, slice_key)
            if processed_key in processed_slice_keys:
                continue
            processed_slice_keys.add(processed_key)

            incoming_keys = {k for k in (db_key, tracking_key) if k}
            exact_locked_coverage = locked_coverage_by_slice.get(
                (item_index, slice_index), 0
            )
            remaining = max(slice_qty - exact_locked_coverage, 0)
            linked_any = False

            if exact_locked_coverage:
                # The corresponding locked row already owns this shipment.
                # Refresh shipment metadata without relinking the item.
                get_or_create_shipment_for_slice(sid, allow_create=False)

            # Any locked quantity not reserved to an exact tracking match can
            # represent a retailer tracking replacement. Consume it once, prior
            # to mutable rows, so a replacement does not duplicate the item.
            unmatched_locked = unmatched_locked_qty_by_name.get(name, 0)
            if remaining > 0 and unmatched_locked > 0:
                covered = min(remaining, unmatched_locked)
                remaining -= covered
                unmatched_locked_qty_by_name[name] = unmatched_locked - covered

            while remaining > 0:
                existing_item = find_existing_item_for_tracking(
                    name, db_key, tracking_key, item_data, item_index
                )
                if not existing_item:
                    break

                item_keys = item_tracking_keys(existing_item)
                if (db_key and db_key in item_keys) or (
                    tracking_key and tracking_key in item_keys
                ):
                    take = min(remaining, existing_item.quantity or 1)
                    allocated_item = allocate_item_for_slice(
                        existing_item, take, name
                    )
                    get_or_create_shipment_for_slice(
                        sid,
                        item_to_link=allocated_item,
                    )
                    remaining -= take
                    linked_any = True
                    continue

                # Only treat non-empty tracking keys as a real conflict.
                # Empty placeholder shipments (common on first Amazon import
                # before tracking exists) should be updated / relinked.
                # Also skip when the item already has real tracking but this
                # slice has none yet — otherwise relink would try to attach a
                # second shipment_items row and hit uq_shipment_items_item_id.
                real_item_keys = {k for k in item_keys if k}
                already_linked_elsewhere = bool(real_item_keys) and (
                    not incoming_keys or incoming_keys.isdisjoint(real_item_keys)
                )
                if not already_linked_elsewhere and existing_item.id in linked_item_ids:
                    already_linked_elsewhere = bool(incoming_keys) and incoming_keys.isdisjoint(
                        real_item_keys
                    )
                if already_linked_elsewhere:
                    # Same product on separate shipment slices (e.g. two Amazon
                    # line items with different tracking). Keep this row marked
                    # used and try another candidate; creating a new line for
                    # remaining units happens after the loop if needed.
                    continue

                if item_locked_for_store_reimport(existing_item):
                    continue
                take = min(remaining, existing_item.quantity or 1)
                allocated_item = allocate_item_for_slice(
                    existing_item, take, name
                )
                shipment = get_or_create_shipment_for_slice(
                    sid,
                    item_to_link=allocated_item,
                )
                # get_or_create links when it reuses an existing/placeholder
                # shipment; for a newly created shipment it only returns the
                # row — relink attaches the item in that case (no-op if already linked).
                if shipment:
                    relink_item_to_shipment(
                        allocated_item, shipment, shipped=has_tracking
                    )
                remaining -= take
                linked_any = True
                existing_item_tracking_keys.discard((name, ""))

            if remaining > 0:
                # No (more) existing lines to attach — create the leftover
                # quantity on this shipment (new import or partial match).
                # Existing-order applies omit item_payouts; inherit payout from
                # a same-description line so split-off tracking rows stay filled.
                # raw_payout is None when the client didn't send a payout for this index.
                effective_payout = (
                    payout
                    if raw_payout is not None
                    else _inherited_payout_for_name(name)
                )
                item = Item(
                    order_id=order.id,
                    **import_identity(item_data, item_index),
                    price_paid=unit_price,
                    price_sold=effective_payout,
                    status=status,
                    quantity=remaining,
                    description=name,
                    shipping=unit_shipping,
                    sales_tax=item_tax,
                )
                db.add(item)
                db.flush()
                existing_items.append(item)
                shipment = get_or_create_shipment_for_slice(
                    sid,
                    item_to_link=item,
                )
                if shipment:
                    # New shipments are returned unlinked; relink is a no-op
                    # when get_or_create already attached the item.
                    relink_item_to_shipment(item, shipment, shipped=has_tracking)

            if linked_any or remaining > 0:
                existing_item_tracking_keys.discard((name, ""))
            if slice_key:
                existing_item_tracking_keys.add((name, slice_key))

    # Second pass: update existing shipments' delivered_at / notes even when
    # there are no new items for a given tracking number. This ensures that
    # delivery date changes coming from the store payload are actually
    # persisted, so subsequent diff runs stop flagging the same change.
    # allow_create=False so return-label trackings skipped above do not become
    # orphan shipment rows.
    for src in shipments:
        if not isinstance(src, dict):
            continue
        shipment_id = src.get("shipmentId")
        sid = shipment_id if isinstance(shipment_id, str) else None
        if existing_order:
            get_or_create_shipment_for_slice(sid, allow_create=False)

        tracking_raw = src.get("trackingNumber")
        tracking_key, walmart_original, db_key = _db_shipment_lookup_key(
            store_name,
            external_order_id,
            tracking_raw,
            fulfillment_type=_shipment_fulfillment_type(src),
            shipment_status=src.get("status"),
        )
        existing_shipment = _find_existing_shipment(
            existing_shipments_by_lookup_key,
            db_key=db_key,
            tracking_key=tracking_key,
        )
        if existing_shipment is None:
            # Do not create new shipments here; creation still happens via
            # get_or_create_shipment_for_slice when new items are imported.
            continue

        delivery_raw = src.get("deliveryDate")
        delivered_at = (
            _delivery_string_to_utc_datetime(delivery_raw)
            if isinstance(delivery_raw, str)
            else None
        )

        status_info = src.get("status") or {}
        normalized_status = _incoming_shipment_status(status_info, is_walmart=is_walmart)

        _apply_shipment_fields(
            existing_shipment,
            tracking_key=tracking_key,
            delivery_raw=delivery_raw if isinstance(delivery_raw, str) else None,
            delivered_at=delivered_at,
            normalized_status=normalized_status,
            walmart_original=walmart_original,
        )

    if existing_order and not is_best_buy:
        _sync_existing_item_quantities_and_prices(db, normalized, existing_items)
    _apply_canceled_statuses(existing_items, normalized, db=db)

    # Settle new included items after cancellation and shipment processing. Reimports
    # preserve the payouts already saved on existing lines.
    for item in existing_items:
        if item.id in included_workflow_statuses:
            item.status = included_workflow_statuses[item.id]
        if item.id in pre_existing_item_ids:
            continue
        if (item.description or "").strip() not in included_names:
            continue
        if item.payment_line_items:
            continue
        item.price_sold = 0
        if item.status not in RETURN_PROCESS_STATUSES and item.status != ItemStatus.CANCELED:
            item.status = ItemStatus.NO_PAYMENT_NECESSARY


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------

@router.post("/orders/diff", response_model=StoreOrderDiffResponse)
def compute_order_diff(
    data: StoreOrderImportPayload,
    db: Session = Depends(get_db),
    _: User = Depends(get_current_user),
):
    """Read-only diff: compare an incoming payload against an existing order."""
    external_order_id, _ = _parse_external_order_fields(data)
    normalized: dict[str, Any] = _sanitize_store_import_payload_dict(data)


    linked_order = _find_import_order(db, external_order_id, data.store)

    diff = _build_order_diff(db, linked_order, normalized)
    return StoreOrderDiffResponse(diff=diff)


@router.post("/orders/diff-bulk", response_model=BulkStoreOrderDiffResponse)
def compute_order_diff_bulk(
    body: BulkStoreOrderDiffRequest,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Read-only bulk diff: compute diffs for many payloads in one request."""
    orders = body.orders or []
    source = None
    if body.session_token:
        staged_orders, source = _get_bulk_session(body.session_token, user)
        if source:
            orders = staged_orders
    if not orders:
        raise HTTPException(status_code=400, detail="At least one order payload is required.")

    normalized_payloads: list[dict[str, Any]] = []
    external_ids: list[str] = []
    for p in orders:
        external_order_id, _ = _parse_external_order_fields(p)
        external_ids.append(external_order_id)
        normalized_payloads.append(_sanitize_store_import_payload_dict(p))

    linked_orders: list[Order] = (
        db.query(Order).filter(Order.store_order_number.in_(external_ids)).all()
        if external_ids
        else []
    )
    linked_by_external: dict[str, Order] = {
        (o.store_order_number or ""): o for o in linked_orders if o.store_order_number
    }

    linked_order_ids = [o.id for o in linked_orders]
    items_by_order_id: dict[int, list[Item]] = {}
    shipments_by_order_id: dict[int, list[Shipment]] = {}

    if linked_order_ids:
        all_items: list[Item] = (
            db.query(Item)
            .options(joinedload(Item.shipment_items))
            .filter(Item.order_id.in_(linked_order_ids))
            .all()
        )
        for it in all_items:
            items_by_order_id.setdefault(it.order_id, []).append(it)

        shipment_ids: set[int] = set()
        for it in all_items:
            for si in it.shipment_items:
                shipment_ids.add(si.shipment_id)

        shipments_by_id: dict[int, Shipment] = {}
        if shipment_ids:
            all_shipments: list[Shipment] = (
                db.query(Shipment).filter(Shipment.id.in_(shipment_ids)).all()
            )
            shipments_by_id = {s.id: s for s in all_shipments}

        # Map shipments back to orders using the item's shipment_items.
        for order_id, its in items_by_order_id.items():
            seen: set[int] = set()
            out: list[Shipment] = []
            for it in its:
                for si in it.shipment_items:
                    sid = si.shipment_id
                    if sid in seen:
                        continue
                    seen.add(sid)
                    s = shipments_by_id.get(sid)
                    if s:
                        out.append(s)
            shipments_by_order_id[order_id] = out

    diffs: list[dict[str, Any]] = []
    for external_id, normalized in zip(external_ids, normalized_payloads):
        is_best_buy = _resolve_store_name(normalized["store"]) == best_buy_import.STORE_NAME
        linked = _find_import_order(db, external_id, normalized["store"]) if is_best_buy else linked_by_external.get(external_id)
        pre_items = items_by_order_id.get(linked.id, []) if linked else None
        pre_shipments = shipments_by_order_id.get(linked.id, []) if linked else None
        diff = _build_order_diff(
            db,
            linked,
            normalized,
            existing_items=pre_items,
            existing_shipments=pre_shipments,
        )
        if source and source.order_id is None and linked and linked.best_buy_order_url != source.url:
            diff["source_url_to_save"] = True
            diff["has_changes"] = True
        if source and linked and normalized.get("bestBuyDetails"):
            details = _restore_best_buy_line_ids(normalized, linked)["bestBuyDetails"]
            if linked.best_buy_details != details:
                diff["source_details_to_save"] = True
                diff["has_changes"] = True
        diffs.append(diff)

    return BulkStoreOrderDiffResponse(diffs=diffs)


def _mark_personal_if_ignored_zip(db: Session, order: Order, payload: object) -> bool:
    """If shipping zip is ignored, set order status to personal. Returns True when personal."""
    ignored_zips = [row.zip_code for row in db.query(IgnoredZipCode).all()]
    postal = shipping_postal_code_from_payload(payload)
    if is_ignored_postal_code(postal, ignored_zips):
        order.status = "personal"
        return True
    return order.status == "personal"


def apply_store_order_payload(
    db: Session,
    payload: StoreOrderImportPayload,
    current_user: User,
    *,
    store_account_id: int | None = None,
    store_id: int | None = None,
    buying_group_id: int | None = None,
    item_payouts: list[float | None] | None = None,
    payment_methods: list | None = None,
    best_buy_order_url: str | None = None,
    commit: bool = True,
) -> int:
    """Create or update an order from a normalized payload. Returns order id.

    Callable from HTTP handlers and browser-automation jobs (no FastAPI Depends).
    Orders shipping to an ignored zip code are moved to status ``personal``.
    """
    external_order_id, _ = _parse_external_order_fields(payload)
    normalized: dict[str, Any] = _sanitize_store_import_payload_dict(payload)

    if (
        payload.store.strip().lower() == "costco"
        and item_payouts is not None
        and len(normalized.get("items") or []) != len(payload.items or [])
    ):
        # Pending review pages may still send the repeated status rows. Keep
        # payouts aligned with the retained rows rather than shifting later ones.
        source_payouts = item_payouts
        item_payouts = []
        for item in normalized.get("items") or []:
            index = next(i for i, raw in enumerate(payload.items or []) if raw == item)
            item_payouts.append(source_payouts[index] if index < len(source_payouts) else None)

    if store_account_id is not None:
        account = db.query(StoreAccount).filter(StoreAccount.id == store_account_id).first()
        if not account:
            raise HTTPException(status_code=400, detail="Store account not found")
        if store_id is not None and store_id != account.store_id:
            raise HTTPException(status_code=400, detail="Account does not belong to this store")
        store_id = account.store_id
    if store_id is not None:
        selected_store = db.get(Store, store_id)
        if selected_store is None:
            raise HTTPException(status_code=400, detail="Store not found")
        if (
            _resolve_store_name(payload.store) == best_buy_import.STORE_NAME
            and _resolve_store_name(selected_store.name) != best_buy_import.STORE_NAME
        ):
            raise HTTPException(status_code=400, detail="Select a Best Buy store account.")

    if buying_group_id is not None:
        group = db.query(BuyingGroup).filter(BuyingGroup.id == buying_group_id).first()
        if not group:
            raise HTTPException(status_code=400, detail="Buying group not found")

    is_existing_order = _find_import_order(db, external_order_id, payload.store) is not None

    order = _create_or_find_order(
        db, normalized, external_order_id, payload.store, current_user, store_account_id, store_id
    )
    if best_buy_order_url:
        order.best_buy_order_url = best_buy_order_url
    normalized = _restore_best_buy_line_ids(normalized, order)

    if not is_existing_order:
        if buying_group_id is not None:
            order.buying_group_id = buying_group_id

        incoming_discount = normalized.get("orderDiscount")
        if isinstance(incoming_discount, (int, float)) and math.isfinite(incoming_discount):
            order.order_discount = float(incoming_discount)

    _mark_personal_if_ignored_zip(db, order, payload)

    fulfillment_complete = _store_fulfillment_complete(normalized)
    if fulfillment_complete is not None:
        order.store_fulfillment_complete = fulfillment_complete

    _apply_items_and_shipments(
        db,
        normalized,
        payload.store,
        order,
        None if is_existing_order else item_payouts,
        external_order_id,
        existing_order=is_existing_order,
    )

    payment_methods_payload = payment_methods
    if payment_methods_payload is not None and not is_existing_order:
        seen_ids: set[int] = set()
        for pm in payment_methods_payload:
            if pm.payment_method_id in seen_ids:
                raise HTTPException(
                    status_code=400,
                    detail="Each payment method can only be used once per order.",
                )
            seen_ids.add(pm.payment_method_id)

        if seen_ids:
            existing_ids = {
                row.id
                for row in db.query(PaymentMethod.id).filter(
                    PaymentMethod.id.in_(seen_ids)
                )
            }
            missing = seen_ids - existing_ids
            if missing:
                raise HTTPException(
                    status_code=400,
                    detail="One or more payment methods not found.",
                )

        for opm in list(order.order_payments):
            db.delete(opm)
        for pm in payment_methods_payload:
            db.add(
                OrderPaymentMethod(
                    order_id=order.id,
                    payment_method_id=pm.payment_method_id,
                    amount=pm.amount,
                )
            )

    filename = save_invoice_pdf(payload.invoicePdfBase64, order.id) if payload.invoicePdfBase64 else None
    if not filename and payload.invoiceHtml:
        filename = render_invoice_pdf(
            payload.invoiceHtml, order.id, screen_layout=payload.store.strip().lower() == "costco"
        )
    if filename:
        order.invoice_pdf_path = filename

    capture_import_metadata(db, order, normalized, payload.store)
    if _resolve_store_name(payload.store) == best_buy_import.STORE_NAME and normalized.get("bestBuyDetails"):
        order.best_buy_details = normalized["bestBuyDetails"]
    from app.utils.order_screenshots import attach_screenshot
    attach_screenshot(db, order, payload)
    enqueue_order(db, order)
    if commit:
        db.commit()
    else:
        db.flush()
    return order.id


@router.post("/orders/apply", response_model=DirectApplyResponse)
def apply_store_order_direct(
    body: DirectApplyBody,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Create or update an order directly from a normalized payload (no staging row)."""
    def apply(payload: StoreOrderImportPayload, source_url: str | None = None):
        return DirectApplyResponse(order_id=apply_store_order_payload(
            db,
            payload,
            current_user,
            store_account_id=body.store_account_id,
            store_id=body.store_id,
            buying_group_id=body.buying_group_id,
            item_payouts=body.item_payouts,
            payment_methods=body.payment_methods,
            best_buy_order_url=source_url,
        ))

    source = None
    if body.session_token:
        staged_orders, source = _get_bulk_session(body.session_token, current_user)
    is_best_buy = _resolve_store_name(body.payload.store) == best_buy_import.STORE_NAME
    if source is None:
        if is_best_buy:
            raise HTTPException(status_code=400, detail="Open a Best Buy link for import review first.")
        return apply(body.payload)

    order_number, _ = _parse_external_order_fields(body.payload)
    if not is_best_buy or order_number != staged_orders[0].externalOrder["id"]:
        raise HTTPException(status_code=409, detail="The order does not match the import session.")

    with _best_buy_apply_lock:
        # The order and URL are committed together. Serialize approvals across
        # workers as well so simultaneous reviews cannot create two orders.
        if db.get_bind().dialect.name == "postgresql":
            db.execute(select(func.pg_advisory_xact_lock(func.hashtext("best-buy-order-import"), 0)))
        if source.order_id is not None:
            order = _find_import_order(db, order_number, body.payload.store)
            if order is None or order.id != source.order_id:
                raise HTTPException(status_code=409, detail="The saved order changed. Reopen it before checking tracking.")
        reviewed = body.payload.model_copy(update={"bestBuyDetails": staged_orders[0].bestBuyDetails})
        return apply(reviewed, source.url if source.order_id is None else None)


def _remove_bulk_session(token: str) -> None:
    _bulk_sessions.pop(token, None)
    _bulk_session_owners.pop(token, None)
    _bulk_session_sources.pop(token, None)


def _get_bulk_session(
    token: str, user: User | None
) -> tuple[list[StoreOrderImportPayload], _BulkImportSource | None]:
    with _bulk_sessions_lock:
        source = _bulk_session_sources.get(token)
        if source and source.expires_at <= monotonic():
            _remove_bulk_session(token)
        if source and (user is None or user.id != source.user_id):
            raise HTTPException(status_code=404, detail="Bulk import session not found or expired.")
        orders = _bulk_sessions.get(token)
    if not orders:
        raise HTTPException(status_code=404, detail="Bulk import session not found or expired.")
    return orders, source


async def _stage_best_buy_preview(
    url: str,
    user_id: int,
    *,
    order_id: int | None = None,
    expected_order_number: str | None = None,
) -> BulkImportSessionResponse:
    try:
        payload = await best_buy_import.fetch_order(url)
    except best_buy_import.BestBuyImportError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from None
    if order_id is not None and payload.externalOrder["id"] != expected_order_number:
        raise HTTPException(status_code=409, detail="The saved Best Buy link opened a different order.")

    return _create_bulk_import_session(
        BulkImportSessionCreate(orders=[payload]),
        source=_BulkImportSource(user_id, url, monotonic() + 1800, order_id),
    )


@router.post("/orders/best-buy-preview", response_model=BulkImportSessionResponse)
async def create_best_buy_preview(
    body: BestBuyOrderPreviewRequest,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    try:
        url = best_buy_import.validate_order_url(body.url)
    except best_buy_import.BestBuyImportError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    user_id = user.id
    db.rollback()
    return await _stage_best_buy_preview(url, user_id)


@router.post("/orders/{order_id}/best-buy-tracking-preview", response_model=BulkImportSessionResponse)
async def refresh_best_buy_preview(
    order_id: int,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    order = db.get(Order, order_id)
    if order is None or not order.best_buy_order_url or _resolve_store_name(order.store.name) != best_buy_import.STORE_NAME:
        raise HTTPException(status_code=404, detail="This order does not have a saved Best Buy link.")
    url, order_number, user_id = order.best_buy_order_url, order.store_order_number, user.id
    db.rollback()
    return await _stage_best_buy_preview(
        url, user_id, order_id=order_id, expected_order_number=order_number,
    )


@router.post("/orders/bulk-session", response_model=BulkImportSessionResponse)
def create_bulk_import_session(
    body: BulkImportSessionCreate,
):
    """Create an in-memory bulk import session for multiple normalized payloads.

    The browser extension POSTs the normalized orders here and receives a short token
    that the frontend can use to fetch the payloads without putting them in the URL.
    """
    return _create_bulk_import_session(body)


def _create_bulk_import_session(
    body: BulkImportSessionCreate, *, source: _BulkImportSource | None = None,
) -> BulkImportSessionResponse:
    if not body.orders:
        raise HTTPException(status_code=400, detail="At least one order payload is required.")

    token = secrets.token_urlsafe(16)
    sanitized: list[StoreOrderImportPayload] = []
    for order in body.orders:
        cleaned = _sanitize_store_import_payload(order)
        # Drop Walmart orders that only contained ignored email-delivery slices.
        store = (cleaned.store or "").strip().lower()
        if store == "walmart":
            items = cleaned.items or []
            shipments = cleaned.shipments or []
            original = order.model_dump(mode="json")
            original_items = original.get("items") or []
            original_shipments = original.get("shipments") or []
            stripped_something = len(items) < len(original_items) or len(shipments) < len(
                original_shipments
            )
            if stripped_something and not items and not shipments:
                continue
        sanitized.append(cleaned)

    if not sanitized:
        raise HTTPException(
            status_code=400,
            detail="No importable orders after filtering ignored Walmart email deliveries.",
        )

    with _bulk_sessions_lock:
        now = monotonic()
        for key, existing_source in list(_bulk_session_sources.items()):
            if existing_source.expires_at <= now:
                _remove_bulk_session(key)
        if source:
            if len(_bulk_session_sources) >= 64:
                _remove_bulk_session(next(iter(_bulk_session_sources)))
            _bulk_session_sources[token] = source
        _bulk_sessions[token] = sanitized
        _bulk_session_owners[token] = (body.store_id, body.store_account_id)
    return BulkImportSessionResponse(token=token)


@router.get("/orders/bulk-session/{token}", response_model=BulkImportSessionPayloads)
def get_bulk_import_session(
    token: str,
    response: Response = None,
    user: User | None = Depends(get_current_user_optional),
):
    """Resolve a bulk import session token into the original payloads.

    Also kicks off background PDF rendering for any captured invoices, so the
    files are (usually) ready by the time the user applies each order.
    """
    payloads, source = _get_bulk_session(token, user)
    if source and response is not None:
        response.headers["Cache-Control"] = "no-store"

    for payload in payloads:
        if payload.invoiceHtml:
            prewarm_invoice_pdf(payload.invoiceHtml, screen_layout=payload.store.strip().lower() == "costco")

    store_id, account_id = _bulk_session_owners.get(token, (None, None))
    return BulkImportSessionPayloads(orders=payloads, store_id=store_id, store_account_id=account_id)
