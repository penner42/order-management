"""Manual receipt assignments in the existing persisted receiving-review queue."""
from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation

from fastapi import HTTPException
from sqlalchemy import case, or_, func
from sqlalchemy.orm import Session, joinedload, selectinload

from app.models import BuyingGroup, Item, Order, ReceivingReviewPending, Shipment, ShipmentItem
from app.models.item import ItemStatus
from app.schemas.item import ItemBulkUpdateEntry, ItemSplitRequest
from app.schemas.buying_group import ReceivingDamageMatchRequest, ReceivingReceiptLinkRequest
from app.bg_reward_math import reward_share
from app.utils.dates import to_date_only
from app.utils.item_split import split_item_record


OPEN_STATUSES = {ItemStatus.PURCHASED, ItemStatus.SHIPPED, ItemStatus.SUBMITTED, ItemStatus.NEEDS_REVIEW}
DAMAGE_MATCH_STATUSES = OPEN_STATUSES | {ItemStatus.SCANNED}


def receipt_key(receipt: dict) -> str:
    identity = [(receipt.get("receipt_id") or "").strip().casefold(),
                (receipt.get("tracking_number") or "").strip().casefold(), receipt.get("description")]
    if receipt.get("receipt_upc"):
        identity.append(receipt["receipt_upc"])
        identity.append(receipt.get("received_price"))
    if "gobuyme_line" in receipt:
        # Prices can distinguish separate lines even when neither has a UPC.
        identity.append(receipt["gobuyme_line"])
    return hashlib.sha256(json.dumps(identity, ensure_ascii=True).encode()).hexdigest()


def applied_receipt_pairs(db: Session, group_id: int) -> set[tuple[str, ...]]:
    rows = db.query(Item.receipt_id, Item.receipt_tracking_number, Item.receipt_upc).join(Order).filter(
        Order.buying_group_id == group_id, Item.receipt_tracking_number.isnot(None),
    ).all()
    pairs = set()
    for ids, tracking, upc in rows:
        for rid in (ids or "").replace(";", ",").split(","):
            pair = (rid.strip().casefold(), tracking.strip().casefold())
            pairs.add(pair)
            if upc:
                pairs.add((*pair, upc))
    return pairs


def receipt_is_applied(receipt: dict, pairs: set[tuple[str, ...]]) -> bool:
    if receipt.get("linkable") is False:
        return False
    rid = (receipt.get("receipt_id") or "").strip().casefold()
    trackings = [receipt.get("tracking_number") or "", *(receipt.get("tracking_numbers") or [])]
    upc = receipt.get("receipt_upc")
    return any(((rid, tn.strip().casefold(), upc) if upc else (rid, tn.strip().casefold())) in pairs for tn in trackings)


def match_includes_receipt(match: dict, receipt: dict) -> bool:
    """Keep regenerated automatic suggestions from claiming a staged receipt."""
    if match.get("receipt_upc") and receipt.get("receipt_upc") and match["receipt_upc"] != receipt["receipt_upc"]:
        return False
    ids = {(value or "").strip().casefold()
           for value in (match.get("receipt_id") or "").replace(";", ",").split(",")}
    if (receipt.get("receipt_id") or "").strip().casefold() not in ids:
        return False
    tracking = (match.get("tracking_number") or "").strip().casefold()
    source_trackings = [receipt.get("tracking_number") or "", *(receipt.get("tracking_numbers") or [])]
    if tracking not in {tn.strip().casefold() for tn in source_trackings}:
        return False
    # A warehouse receipt can contain distinct product lines with the same ID/TN.
    source_item = (receipt.get("description") or "").strip().casefold()
    matched_item = (match.get("received_item") or "").strip().casefold()
    return not source_item or not matched_item or source_item == matched_item


def _lock_pending_rows(db: Session, group_ids: set[int]) -> list[ReceivingReviewPending]:
    groups = (db.query(BuyingGroup.id).filter(BuyingGroup.id.in_(group_ids))
              .order_by(BuyingGroup.id).with_for_update().all())
    if len(groups) != len(group_ids):
        raise HTTPException(404, "Buying group not found.")
    rows = (db.query(ReceivingReviewPending)
            .filter(ReceivingReviewPending.buying_group_id.in_(group_ids))
            .order_by(ReceivingReviewPending.buying_group_id).populate_existing().with_for_update().all())
    if len(rows) != len(group_ids):
        raise HTTPException(409, "Receiving review changed. Refresh and select the receipt again.")
    return rows


def pending_row(db: Session, group_id: int) -> ReceivingReviewPending:
    return _lock_pending_rows(db, {group_id})[0]


def with_receipt_keys(payload: dict) -> dict:
    return {**payload, "unknown_receipts": [{**r, "receipt_key": receipt_key(r)}
            for r in payload.get("unknown_receipts", [])]}


def store_payload(db: Session, row: ReceivingReviewPending, payload: dict) -> None:
    count = sum(m.get("match_kind") != "not_received" for m in payload.get("matches", [])) + len(payload.get("damaged_items") or [])
    row.payload = payload
    if not (count or payload.get("unknown_receipts") or payload.get("damaged_items_error")):
        db.delete(row)
    else:
        row.matched_count = count
        row.updated_at = datetime.now(timezone.utc)


def candidate_lines(db: Session, group_id: int, search: str, page: int, include_received: bool = False,
                    include_all_groups: bool = False, receipt_key_value: str | None = None,
                    damaged_warehouse_id: str | None = None) -> dict:
    query = db.query(Item).join(Order)
    damage = None
    if damaged_warehouse_id is not None:
        row = db.get(ReceivingReviewPending, group_id)
        damage = _pending_damage(row, damaged_warehouse_id)
        include_all_groups = False
        include_received = True
        query = query.filter(
            Item.status.in_(DAMAGE_MATCH_STATUSES),
            Item.receiving_return_id.is_(None),
            ~Item.payment_line_items.any(),
            Order.status != "personal",
            or_(Item.quantity == 1,
                (func.trim(func.coalesce(Item.receipt_id, "")) == "")
                & (func.trim(func.coalesce(Item.receipt_tracking_number, "")) == "")
                & (func.coalesce(Item.reward, 0) == 0)),
        )
    if not include_all_groups:
        query = query.filter(Order.buying_group_id == group_id)
    if not include_received:
        query = query.filter(
            func.trim(func.coalesce(Item.receipt_id, "")) == "",
            func.trim(func.coalesce(Item.receipt_tracking_number, "")) == "",
        )
    if search.strip():
        escaped = search.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        term = f"%{escaped}%"
        filters = [Order.store_order_number.ilike(term, escape="\\"),
                   Item.description.ilike(term, escape="\\"),
                   Item.receipt_id.ilike(term, escape="\\")]
        if damage:
            filters.append(Item.id.in_(db.query(ShipmentItem.item_id).join(Shipment).filter(
                Shipment.tracking_number.ilike(term, escape="\\"))))
        query = query.filter(or_(*filters))
    total = query.count()
    suggestions = []
    if damage:
        trackings = {tn.strip().casefold() for tn in damage["tracking_numbers"]}
        receipt_id = damage.get("source_reference")
        priorities = []
        if receipt_id:
            priorities.append((func.lower(func.trim(Item.receipt_id)) == receipt_id.casefold(), 0))
        if trackings:
            tracking_items = db.query(ShipmentItem.item_id).join(Shipment).filter(
                func.lower(func.trim(Shipment.tracking_number)).in_(trackings))
            tracking_match = or_(Item.id.in_(tracking_items),
                                 func.lower(func.trim(Item.receipt_tracking_number)).in_(trackings))
            priorities.append((tracking_match, 1))
        if priorities:
            query = query.order_by(case(*priorities, else_=2))
    elif receipt_key_value:
        row = db.get(ReceivingReviewPending, group_id)
        receipt = next((r for r in (row.payload.get("unknown_receipts", []) if row else [])
                        if receipt_key(r) == receipt_key_value), None)
        trackings = {(tn or "").strip().casefold() for tn in
                     ([receipt.get("tracking_number"), *(receipt.get("tracking_numbers") or [])] if receipt else [])}
        trackings.discard("")
        if trackings:
            tracking_items = db.query(ShipmentItem.item_id).join(Shipment).filter(
                func.lower(func.trim(Shipment.tracking_number)).in_(trackings))
            tracking_match = or_(Item.id.in_(tracking_items),
                                 func.lower(func.trim(Item.receipt_tracking_number)).in_(trackings))
            query = query.order_by(case((tracking_match, 0), else_=1))
            other_lines = db.query(Item).join(Order).filter(
                or_(Order.buying_group_id != group_id, Order.buying_group_id.is_(None)),
                tracking_match)
            suggestions = [_candidate_data(i) for i in _candidate_items(other_lines).all()]
    items = _candidate_items(query).offset((page - 1) * 25).limit(25).all()
    return {"total": total, "page": page, "items": [_candidate_data(i) for i in items],
            "suggestions": suggestions}


def _candidate_items(query):
    return query.options(joinedload(Item.order).joinedload(Order.store),
                          joinedload(Item.order).joinedload(Order.buying_group),
                          selectinload(Item.payment_line_items),
                          selectinload(Item.shipment_items).joinedload(ShipmentItem.shipment)).order_by(
                              Order.purchase_date.desc(), Item.id.desc())


def _candidate_data(i: Item) -> dict:
    return {
        "item_id": i.id, "order_id": i.order_id, "store_order_number": i.order.store_order_number,
        "buying_group_id": i.order.buying_group_id,
        "buying_group_name": i.order.buying_group.name if i.order.buying_group else None,
        "store": i.order.store.name if i.order.store else None,
        "description": i.description, "quantity": i.quantity, "status": i.status.value,
        "purchase_date": i.purchased_at or i.order.purchase_date,
        "submitted_at": i.submitted_at, "scanned_at": i.scanned_at,
        "price_sold": str(i.price_sold or 0),
        "expected_amount": str(Decimal(i.price_sold or 0) * i.quantity),
        "receipt_id": i.receipt_id, "receipt_tracking_number": i.receipt_tracking_number,
        "payment_linked": bool(i.payment_line_items),
        "tracking_numbers": [si.shipment.tracking_number for si in i.shipment_items if si.shipment],
    }


def _pending_damage(row: ReceivingReviewPending | None, warehouse_id: str) -> dict:
    for damage in (row.payload.get("damaged_items") or []) if row else []:
        if damage["warehouse_id"] == warehouse_id:
            return damage
    raise HTTPException(409, "The warehouse returns changed. Refresh Receiving and select the item again.")


def apply_damage_match(db: Session, row: ReceivingReviewPending, body: ReceivingDamageMatchRequest) -> None:
    _pending_damage(row, body.warehouse_id)
    if db.query(Item.id).filter_by(receiving_return_id=body.warehouse_id).first():
        raise HTTPException(409, "This warehouse unit already has a return match.")
    item = (db.query(Item).join(Order).filter(
        Item.id == body.item_id, Order.buying_group_id == body.buying_group_id,
        Order.status != "personal",
    ).with_for_update(of=Item).first())
    if item is None:
        raise HTTPException(404, "Order line not found in this buying group.")
    if (item.quantity != body.expected_quantity or item.receiving_return_id
            or item.status not in DAMAGE_MATCH_STATUSES or item.payment_line_items):
        raise HTTPException(409, "The order line changed or is ineligible for a return match. Refresh Receiving.")
    if any(m.get("item_id") == item.id and m.get("manual_receipt")
           for m in row.payload.get("matches", [])):
        raise HTTPException(409, "Apply or unlink the pending manual receipt before matching this return.")
    if item.quantity > 1:
        if (item.receipt_id or "").strip() or (item.receipt_tracking_number or "").strip() or item.reward:
            raise HTTPException(409, "Resolve the receipt or reward on Orders before splitting this line.")
        item = split_item_record(db, item, ItemSplitRequest(
            keep_quantity=item.quantity - 1, copy_tracking=True, split_off_status=ItemStatus.NEEDS_RETURN,
        ))
    item.status = ItemStatus.NEEDS_RETURN
    item.needs_return_at = to_date_only(datetime.now(timezone.utc))
    item.receiving_return_id = body.warehouse_id


def _check_receipt(item: Item, rid: str | None) -> None:
    if (item.receipt_id or "").strip() and (item.receipt_id or "").strip() != (rid or "").strip():
        raise HTTPException(409, "This line already has a different receipt. Split it or correct its receipt on Orders.")


def manual_source_receipts(match: dict) -> list[dict]:
    receipt = match["manual_receipt"]
    return receipt.get("source_receipts") or [receipt]


def _combine_receipts(receipts: list[dict]) -> dict:
    quantities = [r.get("quantity") for r in receipts]
    if any(qty is None or qty <= 0 for qty in quantities):
        raise HTTPException(400, "Each selected receipt must have a known quantity.")
    quantity = sum(quantities)
    ids = {(r.get("receipt_id") or "").strip() for r in receipts} - {""}
    descriptions = list(dict.fromkeys(r["description"] for r in receipts if r.get("description")))
    upcs = {r["receipt_upc"] for r in receipts if r.get("receipt_upc")}
    if len(upcs) > 1:
        raise HTTPException(400, "Receipts with different product UPCs cannot share one order line.")
    dates = [r["scanned_at"] for r in receipts if r.get("scanned_at")]
    amounts = [r.get("received_ext_total") for r in receipts]
    try:
        total = sum(Decimal(str(amount)) for amount in amounts) if all(amount is not None for amount in amounts) else None
        rewards = [Decimal(str(r["reward"])) for r in receipts if r.get("reward") is not None]
        if (total is not None and not total.is_finite()) or any(not value.is_finite() for value in rewards):
            raise InvalidOperation
    except InvalidOperation:
        raise HTTPException(409, "One of these receipts has an invalid payout or reward.")
    return {
        "source_receipts": receipts,
        "receipt_id": ", ".join(sorted(ids)) or None,
        "description": ", ".join(descriptions) or None,
        "receipt_upc": upcs.pop() if len(upcs) == 1 else None,
        "quantity": quantity,
        "received_ext_total": str(total) if total is not None else None,
        "received_price": str((total / quantity).quantize(Decimal("0.01"))) if total is not None else None,
        "scanned_at": max(dates, default=None),
        "reward": str(sum(rewards)) if rewards else None,
    }


def manual_allocations(items, receipt, tracking, key):
    qty = sum(item.quantity for item in items)
    for item in items:
        _check_receipt(item, receipt.get("receipt_id"))
    try:
        total = Decimal(str(receipt.get("received_ext_total")))
        if not total.is_finite():
            total = None
    except (InvalidOperation, TypeError):
        total = None
    allocations = []
    allocated = Decimal(0)
    reward = Decimal(receipt["reward"]) if receipt.get("reward") is not None else None
    reward_quantity = 0
    for index, item in enumerate(items):
        expected = Decimal(item.price_sold or 0) * item.quantity
        amount = None if total is None else (
            total - allocated if index == len(items) - 1
            else (total * item.quantity / qty).quantize(Decimal("0.01")))
        if amount is not None:
            allocated += amount
        line_reward = None if reward is None else reward_share(reward, reward_quantity, item.quantity, qty)
        reward_quantity += item.quantity
        allocations.append({
            "item_id": item.id, "order_id": item.order_id,
            "store_order_number": item.order.store_order_number, "description": item.description,
            "quantity": item.quantity, "tracking_number": tracking, "receipt_tracking_number": tracking,
            "price_sold": str(item.price_sold or 0), "expected_amount": str(expected),
            "receipt_id": receipt.get("receipt_id"), "scanned_at": receipt.get("scanned_at"),
            "receipt_upc": item.receipt_upc or receipt.get("receipt_upc"),
            "received_item": receipt.get("description"), "received_qty": item.quantity,
            "received_price": receipt.get("received_price"), "received_ext_total": str(amount) if amount is not None else None,
            "received_status": receipt.get("received_status"),
            "reward": str(line_reward) if line_reward is not None else None,
            "amount_discrepancy": amount is not None and (
                abs(amount - expected) > Decimal("0.01") or bool(receipt.get("source_receipts") and amount < expected)
            ),
            "selected": True, "row_id": f"manual:{key}:{item.id}", "manual_receipt_key": key,
            "manual_receipt": receipt, "match_kind": "received",
            "update_receipt_only": bool(item.payment_line_items) or item.status not in OPEN_STATUSES,
        })
    return allocations


def refresh_manual_assignments(db: Session, group_id: int, previous: dict) -> tuple[list, list]:
    """Rebuild staged allocations from current orders, or release the entire receipt."""
    groups = {}
    for match in previous.get("matches", []):
        if match.get("manual_receipt"):
            groups.setdefault(match["manual_receipt_key"], []).append(match)
    if not groups:
        return [], []
    item_ids = {m["item_id"] for matches in groups.values() for m in matches}
    current = {i.id: i for i in db.query(Item).filter(Item.id.in_(item_ids)).options(
        joinedload(Item.order), selectinload(Item.payment_line_items))}
    valid, released = [], []
    for key, matches in groups.items():
        receipt = matches[0]["manual_receipt"]
        ids = {m["item_id"] for m in matches}
        items = [current[i] for i in sorted(ids) if i in current]
        qty = receipt.get("quantity") or sum(m["quantity"] for m in matches)
        try:
            if len(items) != len(ids) or any(i.order.buying_group_id != group_id for i in items):
                raise HTTPException(409)
            if sum(i.quantity for i in items) != qty:
                raise HTTPException(409)
            valid.extend(manual_allocations(items, receipt, matches[0]["tracking_number"], key))
        except HTTPException:
            released.extend({**source, "manual_link_invalid": True} for source in manual_source_receipts(matches[0]))
    return valid, released


def link_receipt(db: Session, body: ReceivingReceiptLinkRequest) -> dict:
    row = pending_row(db, body.buying_group_id)
    payload = dict(row.payload)
    receipts = list(payload.get("unknown_receipts") or [])
    keys = body.receipt_keys or ([body.receipt_key] if body.receipt_key else [])
    if not keys or len(set(keys)) != len(keys) or (body.receipt_keys and body.receipt_key):
        raise HTTPException(400, "Select each receipt once.")
    receipts_by_key = {receipt_key(r): r for r in receipts}
    if any(key not in receipts_by_key for key in keys):
        raise HTTPException(409, "Receipt is no longer unknown. Refresh receiving review.")
    sources = [receipts_by_key[key] for key in sorted(keys)]
    if any(receipt.get("linkable") is False for receipt in sources):
        raise HTTPException(409, "Receipt product is not confirmed or its details are unavailable.")
    ids = body.item_ids or ([body.item_id] if body.item_id is not None else [])
    if not ids or len(set(ids)) != len(ids) or (body.item_ids and body.item_id is not None):
        raise HTTPException(400, "Select each order line once.")
    if len(sources) > 1 and len(ids) != 1:
        raise HTTPException(400, "Select one order line for the combined receipts.")
    if body.split_quantity is not None:
        raise HTTPException(400, "Split order lines manually on Orders before linking a receipt.")
    items = db.query(Item).filter(Item.id.in_(ids)).order_by(Item.id).with_for_update(of=Item).all()
    if len(items) != len(ids) or any(i.order.buying_group_id != body.buying_group_id for i in items):
        raise HTTPException(404, "Order line not found in this buying group.")
    matches = list(payload.get("matches") or [])
    if any(m.get("item_id") in ids and m.get("manual_receipt") for m in matches):
        raise HTTPException(409, "This line already has a pending manual receipt. Apply or unlink it first.")
    tracking = body.receipt_tracking_number.strip()
    for source in sources:
        allowed = [source.get("tracking_number") or "", *(source.get("tracking_numbers") or [])]
        if not tracking or tracking.casefold() not in {tn.strip().casefold() for tn in allowed}:
            raise HTTPException(400, "Choose a tracking number shared by each selected receipt.")
    receipt = _combine_receipts(sources) if len(sources) > 1 else sources[0]
    key = hashlib.sha256(json.dumps(sorted(keys)).encode()).hexdigest() if len(sources) > 1 else keys[0]
    selected_qty = sum(i.quantity for i in items)
    qty = receipt.get("quantity")
    if qty is None or qty <= 0:
        if not body.confirm_full_quantity:
            raise HTTPException(400, "Confirm that this receipt covers all selected lines.")
        qty = selected_qty
    if selected_qty != qty:
        raise HTTPException(409, "Selected quantities must equal the receipt quantity. Split larger lines manually on Orders first.")
    allocations = manual_allocations(items, receipt, tracking, key)
    payload["matches"] = [
        m for m in matches if m.get("item_id") not in ids
        and (len(sources) == 1 or not any(match_includes_receipt(m, source) for source in sources))
    ] + allocations
    payload["unknown_receipts"] = [r for r in receipts if receipt_key(r) not in keys]
    store_payload(db, row, payload)
    db.commit()
    return with_receipt_keys(payload)


def unlink_receipt(db: Session, group_id: int, key: str) -> dict:
    row = pending_row(db, group_id)
    payload = dict(row.payload)
    matches = list(payload.get("matches") or [])
    match = next((m for m in matches if m.get("manual_receipt_key") == key), None)
    if match is None:
        raise HTTPException(409, "Manual link no longer exists. Refresh receiving review.")
    receipts = {receipt_key(r): r for r in payload.get("unknown_receipts") or []}
    receipts.update((receipt_key(source), source) for source in manual_source_receipts(match))
    payload["unknown_receipts"] = list(receipts.values())
    payload["matches"] = [m for m in matches if m.get("manual_receipt_key") != key]
    store_payload(db, row, payload)
    db.commit()
    return with_receipt_keys(payload)


def stage_manual_links(db: Session, entries: list[ItemBulkUpdateEntry]) -> dict[tuple[int, str, int], dict]:
    """Lock each review once. Queue removals commit together with the item edits."""
    by_group: dict[int, set[tuple[str, int]]] = {}
    for entry in entries:
        if entry.receiving_group_id is None and not entry.receiving_row_id:
            continue
        if entry.receiving_group_id is None or not entry.receiving_row_id:
            raise HTTPException(400, "Both receiving group and row are required.")
        submitted = by_group.setdefault(entry.receiving_group_id, set())
        pair = (entry.receiving_row_id, entry.item_id)
        if pair in submitted:
            raise HTTPException(400, "Select each receipt allocation once.")
        submitted.add(pair)
    if not by_group:
        return {}

    selected = {}
    for row in _lock_pending_rows(db, set(by_group)):
        group_id = row.buying_group_id
        submitted = by_group[group_id]
        payload = dict(row.payload)
        matches = payload.get("matches", [])
        manual = {(m["row_id"], m["item_id"]): m for m in matches if m.get("manual_receipt")}
        if not submitted.issubset(manual):
            raise HTTPException(409, "Manual receipt assignment changed. Refresh receiving review.")
        keys = {manual[pair]["manual_receipt_key"] for pair in submitted}
        if any(m["manual_receipt_key"] in keys and pair not in submitted for pair, m in manual.items()):
            raise HTTPException(409, "Apply all linked items for this receipt together.")
        for row_id, item_id in submitted:
            selected[group_id, row_id, item_id] = manual[row_id, item_id]
        item_ids = {item_id for _, item_id in submitted}
        payload["matches"] = [m for m in matches if not m.get("manual_receipt") or m["manual_receipt_key"] not in keys]
        payload["unmatched"] = [m for m in payload.get("unmatched", []) if m.get("item_id") not in item_ids]
        store_payload(db, row, payload)
    return selected


def apply_manual_link(item: Item, entry: ItemBulkUpdateEntry, changes: dict, match: dict) -> dict:
    if set(changes) - {"receipt_id", "receipt_tracking_number", "receipt_upc", "status", "scanned_at", "price_sold", "reward"}:
        raise HTTPException(400, "Apply receipt details separately from other line edits.")
    if match["item_id"] != item.id or item.order.buying_group_id != entry.receiving_group_id:
        raise HTTPException(409, "Manual receipt assignment changed. Refresh receiving review.")
    if item.quantity != match["quantity"]:
        raise HTTPException(409, "Line quantity changed. Unlink and select the line again.")
    _check_receipt(item, match.get("receipt_id"))
    if (changes.get("receipt_id") or "").strip() != (match.get("receipt_id") or "").strip():
        raise HTTPException(400, "Unlink to change the receipt assigned to this line.")
    changes["receipt_tracking_number"] = match["receipt_tracking_number"]
    if match.get("receipt_upc"):
        changes["receipt_upc"] = item.receipt_upc or match["receipt_upc"]
    if match.get("reward") is not None:
        changes["reward"] = Decimal(match["reward"])
    if item.payment_line_items or item.status not in OPEN_STATUSES:
        changes.pop("status", None)
    else:
        changes["status"] = ItemStatus.SCANNED
    return changes
