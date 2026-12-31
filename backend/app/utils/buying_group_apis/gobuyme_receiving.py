"""Read the signed-in buyer's warehouse evidence without changing Tracker."""
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal, InvalidOperation
import json
import re
from urllib.parse import urlencode

from app.utils.buying_group_apis import gobuyme
from app.utils.product_upc import product_upc


@dataclass(frozen=True)
class GoBuyMeReceipt:
    box_id: str
    tracking_numbers: list[str]
    po_id: str | None
    receipt_id: str | None
    created_at: str | None
    credited_at: str | None
    scanned_at: str | None
    description: str
    upc: str | None = None
    quantity: int | None = None
    unit_price: Decimal | None = None
    issue: str | None = None


def _pages(client, resource, columns, *, key="id", body=None, **filters):
    """Verify range, identity and count on every page, including unit RPCs."""
    rows, seen = [], set()
    total = None
    while True:
        params = dict(filters, select=columns, order=key, limit=200, offset=len(rows))
        data, span = gobuyme._request(
            f"{gobuyme.ORIGIN}/rest/v1/{resource}?{urlencode(params)}",
            headers={**client.headers, "Prefer": "count=exact"}, body=body, with_range=True,
        )
        page = json.loads(data, parse_float=Decimal)
        if not isinstance(page, list):
            raise ValueError("Unexpected GoBuyMe receiving response")
        match = re.fullmatch(r"(?:\d+-\d+|\*)/(\d+)", span)
        if not match or (total is not None and total != int(match[1])):
            raise ValueError("GoBuyMe receiving count unavailable or changed. Check again.")
        total = int(match[1])
        end = len(rows) + len(page)
        expected = f"{len(rows)}-{end-1}/{total}" if page else "*/0"
        if span != expected or end > total:
            raise ValueError("Incomplete GoBuyMe receiving page. Check again.")
        for row in page:
            if not isinstance(row, dict) or not row.get(key) or row[key] in seen:
                raise ValueError("Missing or duplicate GoBuyMe receiving identity. Check again.")
            seen.add(row[key])
        rows.extend(page)
        if len(rows) == total:
            return rows


def _money(value):
    amount = Decimal(str(value))
    if not amount.is_finite() or amount != amount.quantize(Decimal("0.01")):
        raise ValueError("Invalid GoBuyMe receiving amount")
    return amount


def _trackings(*numbers):
    return list(dict.fromkeys(gobuyme.normalize_tracking(n) for n in numbers if n and n.strip()))


def _po_lines(client, po, shipment_units, seen_units):
    args = {"p_purchase_order_id": po["id"]}
    units = _pages(client, "rpc/buyer_po_units", "unit_id,quantity,credited,unit_value,product_name",
                   key="unit_id", body=args)
    codes = _pages(client, "rpc/buyer_po_unit_upcs", "unit_id,upc", key="unit_id", body=args)
    upcs = {row["unit_id"]: row["upc"] for row in codes}
    products = defaultdict(int)
    for unit in units:
        if unit["credited"] is not True:
            continue
        uid = unit["unit_id"]
        if uid in seen_units:
            raise ValueError("GoBuyMe credited a unit more than once. Check again.")
        seen_units.add(uid)
        box_unit = shipment_units.get(uid)
        if not box_unit or box_unit["display_status"] != "credited":
            return [], "Shipment and PO credits disagree"
        qty = unit["quantity"]
        if type(qty) is not int or qty <= 0:
            raise ValueError("Invalid GoBuyMe received quantity")
        price = _money(unit["unit_value"])
        if price <= 0 or price != _money(box_unit["unit_value"]):
            return [], "Unit price needs review"
        barcodes = {gobuyme._barcode(code) for code in (upcs.get(uid), box_unit["upc"]) if code}
        if len(barcodes) > 1 or None in barcodes:
            return [], "Warehouse barcodes disagree or are invalid"
        upc = product_upc(upcs.get(uid)) or product_upc(box_unit["upc"])
        name = (unit["product_name"] or box_unit["product_name"] or "").strip()
        products[name, upc, price] += qty
    lines = [dict(description=name, upc=upc, unit_price=price, quantity=qty)
             for (name, upc, price), qty in products.items()]
    if not lines or sum(products.values()) != po["item_count"]:
        return [], "Incomplete credited quantity"
    if sum(line["quantity"] * line["unit_price"] for line in lines) != _money(po["cached_net_value"]):
        return [], "Credited units and PO net value disagree"
    return lines, None


def _fetch(client):
    user = f"eq.{client.user_id}"
    boxes = _pages(client, "shipments",
                   "id,tracking_number,status,counted_at,shipment_tracking_aliases(tracking_number),"
                   "received_packages!received_packages_shipment_id_fkey(id)", user_id=user)
    orders = _pages(client, "purchase_orders",
                    "id,po_number,tracking_number,received_package_id,adjusts_po_id,cached_net_value,"
                    "item_count,created_at,status", buyer_id=user)
    ledger = _pages(client, "buyer_ledger",
                    "id,purchase_order_id,amount,is_reversed,reversal_of_id,entry_type",
                    buyer_id=user, purchase_order_id="not.is.null", entry_type="neq.payout")
    credits = defaultdict(Decimal)
    adjusted = {p["adjusts_po_id"] for p in orders if p["adjusts_po_id"] and p["status"] == "active"}
    for entry in ledger:
        pid = entry["purchase_order_id"]
        if entry["is_reversed"] is not False or entry["reversal_of_id"] or entry["entry_type"] != "item_received":
            adjusted.add(pid)
        else:
            credits[pid] += _money(entry["amount"])

    packages = {}
    for box in boxes:
        for package in box["received_packages"]:
            if not package["id"] or package["id"] in packages:
                raise ValueError("Ambiguous GoBuyMe package identity")
            packages[package["id"]] = box["id"]
    by_box = defaultdict(list)
    receipts = []
    numbers = set()
    for po in orders:
        if po["status"] != "active" or po["adjusts_po_id"]:
            continue
        number = (po["po_number"] or "").strip()
        if not number or number.casefold() in numbers or re.search("[,;]", number):
            raise ValueError("Missing or ambiguous GoBuyMe PO number")
        numbers.add(number.casefold())
        po["po_number"] = number
        bid = packages.get(po["received_package_id"])
        if not bid:
            receipts.append(GoBuyMeReceipt("", _trackings(po["tracking_number"]), po["id"], number,
                                            po["created_at"], None, None, "Unmatched PO",
                                            issue="No shipment for the received package"))
        else:
            by_box[bid].append(po)

    seen_units = set()
    for box in boxes:
        bid = box["id"]
        if bid not in by_box and not box["received_packages"] and not box["counted_at"]:
            continue
        trackings = _trackings(box["tracking_number"], *(a["tracking_number"] for a in box["shipment_tracking_aliases"]))
        summaries = _pages(client, "v_shipment_received_value",
                           "shipment_id,credited_value,credited_at,in_review_unit_count,moved_away_unit_count",
                           key="shipment_id", shipment_id=f"eq.{bid}")
        summary = summaries[0] if summaries else {}
        units = _pages(client, "rpc/buyer_shipment_units", "unit_id,display_status,upc,unit_value,product_name",
                       key="unit_id", body={"p_shipment_id": bid})
        indexed = {u["unit_id"]: u for u in units}
        common = dict(box_id=bid, tracking_numbers=trackings, credited_at=summary.get("credited_at"),
                      scanned_at=box["counted_at"])
        issue = None
        if not trackings or box["status"] in {"exception", "lost", "returned"}:
            issue = "Check shipment status and tracking"
        elif summary.get("moved_away_unit_count"):
            issue = "Units moved to another account"
        elif not by_box[bid]:
            issue = "Warehouse check-in without a credited PO"
        elif (summary.get("credited_value") is None or
              _money(summary["credited_value"]) != sum(_money(p["cached_net_value"]) for p in by_box[bid])):
            issue = "Shipment credit and PO totals disagree"
        if not by_box[bid] or summary.get("in_review_unit_count") or any(u["display_status"] != "credited" for u in units):
            receipts.append(GoBuyMeReceipt(**common, po_id=None, receipt_id=None, created_at=None,
                                            description="Warehouse check-in", issue=issue or "Units awaiting credit or review"))
        for po in by_box[bid]:
            pid = po["id"]
            fields = dict(common, po_id=pid, receipt_id=po["po_number"], created_at=po["created_at"])
            problem = issue
            if pid in adjusted or credits[pid] != _money(po["cached_net_value"]):
                problem = "Adjusted PO or ledger credit mismatch"
            if po["tracking_number"] and gobuyme.normalize_tracking(po["tracking_number"]) not in trackings:
                problem = "PO and shipment tracking disagree"
            if not problem:
                lines, problem = _po_lines(client, po, indexed, seen_units)
            if problem:
                receipts.append(GoBuyMeReceipt(**fields, description="PO requires review", issue=problem))
            else:
                receipts.extend(GoBuyMeReceipt(**fields, **line) for line in lines)
    for row in receipts:
        for stamp in (row.created_at, row.credited_at, row.scanned_at):
            if stamp:
                datetime.fromisoformat(stamp)
        if not row.issue and not (row.scanned_at or row.credited_at or row.created_at):
            raise ValueError("Missing GoBuyMe receiving date")
    return receipts


def list_receipts(*, email, password):
    try:
        client = gobuyme.BuyerTracker(email=email, password=password, api_key="")
        return _fetch(client)
    except (KeyError, AttributeError, TypeError, InvalidOperation, json.JSONDecodeError):
        raise ValueError("GoBuyMe returned incomplete receiving data. Check again.") from None
