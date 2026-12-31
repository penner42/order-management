"""GoBuyMe warehouse fixtures and isolated receiving review tests."""
from dataclasses import replace
from decimal import Decimal
import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.database import Base
from app.models import BuyingGroup, Item, Order, ReceivingReceiptCache, Shipment, ShipmentItem, Store
from app.models.item import ItemStatus
from app.routers import buying_groups
from app.schemas.buying_group import ReceivingReceiptLinkRequest, ReceivingReviewSession
from app.utils.buying_group_apis import check_receiving as receiving, gobuyme, gobuyme_receiving as gb
from app.utils.receiving_links import link_receipt

COUNTED = "2026-12-01T09:15:00Z"
CREDITED = "2026-12-02T12:00:00Z"
UPC = "012345678905"
OTHER = "012345678912"
RECEIPT = gb.GoBuyMeReceipt("box", ["TRACK", "ALIAS"], "po", "PO-1", CREDITED, CREDITED,
                             COUNTED, "Headphones", UPC, 1, Decimal("20.00"))


class GoBuyMeProviderTests(unittest.TestCase):
    def setUp(self):
        self.client = SimpleNamespace(user_id="buyer", headers={})
        self.tables = {
            "shipments": [dict(id="box", tracking_number="track", status="unpacked", counted_at=COUNTED,
                               shipment_tracking_aliases=[dict(tracking_number="alias")],
                               received_packages=[dict(id="package")])],
            "purchase_orders": [dict(id="po", po_number="PO-1", tracking_number="ALIAS", status="active",
                                     received_package_id="package", adjusts_po_id=None, cached_net_value="20.00",
                                     item_count=1, created_at=CREDITED)],
            "buyer_ledger": [dict(id="credit", purchase_order_id="po", entry_type="item_received",
                                  amount="20", is_reversed=False, reversal_of_id=None)],
            "v_shipment_received_value": [dict(shipment_id="box", credited_value="20", credited_at=CREDITED,
                                               in_review_unit_count=0, moved_away_unit_count=0)],
            "buyer_shipment_units": [dict(unit_id="unit", display_status="credited", product_name="Headphones",
                                          upc=UPC, unit_value=20)],
            "buyer_po_units": [dict(unit_id="unit", credited=True, product_name="Headphones", quantity=1,
                                    unit_value="20.00")],
            "buyer_po_unit_upcs": [dict(unit_id="unit", upc=UPC)],
        }

    def fetch(self):
        def request(url, *, headers, body, with_range):
            parts = urlsplit(url)
            name = parts.path.split("/")[-1]
            params = parse_qs(parts.query)
            self.assertTrue(with_range)
            self.assertEqual(headers["Prefer"], "count=exact")
            if name == "shipments":
                self.assertEqual(params["user_id"], ["eq.buyer"])
            elif name in {"purchase_orders", "buyer_ledger"}:
                self.assertEqual(params["buyer_id"], ["eq.buyer"])
            elif name == "v_shipment_received_value":
                self.assertEqual(params["shipment_id"], ["eq.box"])
            elif name == "buyer_shipment_units":
                self.assertEqual(body, {"p_shipment_id": "box"})
            else:
                self.assertEqual(body, {"p_purchase_order_id": "po"})
            rows = self.tables[name]
            return json.dumps(rows), f"0-{len(rows)-1}/{len(rows)}" if rows else "*/0"

        with patch.object(gobuyme, "_request", side_effect=request):
            return gb._fetch(self.client)

    def test_credited_unit_uses_warehouse_count_and_normalized_aliases(self):
        self.assertEqual(self.fetch(), [RECEIPT])

    def test_delivery_without_count_or_package_is_not_a_receipt(self):
        self.tables["shipments"][0].update(counted_at=None, received_packages=[], status="delivered")
        self.tables["purchase_orders"] = []
        self.tables["buyer_ledger"] = []
        self.assertEqual(self.fetch(), [])

    def test_unconfirmed_or_adjusted_evidence_is_review_only(self):
        for table, field, value in [
            ("buyer_ledger", "is_reversed", True),
            ("buyer_ledger", "amount", "19"),
            ("buyer_po_units", "credited", False),
            ("buyer_po_unit_upcs", "upc", OTHER),
            ("v_shipment_received_value", "moved_away_unit_count", 1),
            ("buyer_shipment_units", "display_status", "in_review"),
        ]:
            with self.subTest(field=field), patch.dict(self.tables[table][0], {field: value}):
                rows = self.fetch()
                self.assertTrue(rows)
                self.assertTrue(all(r.issue for r in rows))

    def test_exact_pagination_rejects_gaps_duplicates_and_changing_counts(self):
        first = ('[{"id":"a"}]', "0-0/2")
        for last in [('[]', '*/2'), ('[{"id":"a"}]', '1-1/2'), ('[{"id":"b"}]', '1-1/3')]:
            with self.subTest(last=last), patch.object(gobuyme, "_request", side_effect=[first, last]):
                with self.assertRaises(ValueError):
                    gb._pages(self.client, "shipments", "id")
        with patch.object(gobuyme, "_request", side_effect=[first, ('[{"id":"b"}]', '1-1/2')]) as mock:
            self.assertEqual(len(gb._pages(self.client, "shipments", "id")), 2)
            self.assertIn("offset=1", mock.call_args.args[0])


class GoBuyMeReviewTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite:///:memory:")
        Base.metadata.create_all(self.engine)
        self.sessions = sessionmaker(bind=self.engine, autoflush=False)
        self.db = self.sessions()
        self.group = BuyingGroup(name="Test", api_framework="gobuyme", api_username="buyer@example.com",
                                 api_password="test-password", received_check_enabled=True, payment_sync_enabled=False)
        self.store = Store(name="Store")
        self.db.add_all([self.group, self.store])
        self.db.commit()
        self.gid = self.group.id

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def item(self, tn="al ias", **changes):
        order = Order(store_id=self.store.id, buying_group_id=self.gid)
        defaults = dict(description="Headphones", price_sold=20, quantity=1, status=ItemStatus.SUBMITTED, upc=UPC)
        item = Item(order=order, **{**defaults, **changes})
        self.db.add(item)
        if tn:
            self.db.add(ShipmentItem(item=item, shipment=Shipment(tracking_number=tn)))
        self.db.commit()
        return item

    def check(self, *rows):
        with patch.object(gb, "list_receipts", return_value=list(rows)) as fetch:
            result = receiving.check_receiving_for_group(self.db, buying_group_id=self.gid)
            self.assertIsNone(result.error)
            fetch.assert_called_once_with(email=self.group.api_username, password=self.group.api_password)
        receiving.save_receiving_review_pending(self.db, result.session_payload, review_inputs=result.review_inputs)
        return result

    def reviews(self):
        with patch.object(gb, "list_receipts", side_effect=AssertionError("unexpected network call")):
            payloads = receiving.list_receiving_review_pending_payloads(self.db)
        for payload in payloads:
            ReceivingReviewSession.model_validate(payload)
        return payloads

    def test_unknown_rematches_alias_after_import_and_reserves_applied_units(self):
        self.check(RECEIPT)
        self.assertEqual(self.reviews()[0]["unknown_receipts"][0]["tracking_numbers"], ["TRACK", "ALIAS"])
        item = self.item(quantity=2, upc="00" + UPC, price_sold=19)
        session, = self.reviews()
        self.assertEqual(session["unknown_receipts"], [])
        received, remainder = session["matches"]
        self.assertEqual(received["receipt_id"], "PO-1")
        self.assertEqual(received["split_keep_quantity"], 1)
        self.assertEqual(received["scanned_at"][:10], "2026-12-01")
        self.assertTrue(received["amount_discrepancy"])
        self.assertEqual(remainder["match_kind"], "not_received")
        item.quantity, item.receipt_id, item.status = 1, "PO-1", ItemStatus.SCANNED
        item.receipt_tracking_number = "TRACK"
        item.receipt_upc = UPC
        self.db.commit()
        self.item()
        self.assertEqual(self.reviews(), [])

    def test_upc_backfill_keeps_existing_scan_price_and_tracking(self):
        self.item(status=ItemStatus.SCANNED, receipt_id="PO-1", receipt_tracking_number="ALIAS", price_sold=17)
        self.check(RECEIPT)
        match, = self.reviews()[0]["matches"]
        self.assertTrue(match["update_receipt_only"])
        self.assertEqual(match["receipt_upc"], UPC)
        self.assertEqual(match["tracking_number"], "ALIAS")
        self.assertIsNone(match["scanned_at"])
        self.assertIsNone(match["received_ext_total"])

    def test_box_id_takes_precedence_and_invalidates_cached_suggestions(self):
        item = self.item(tn=None, submission_api_id="other")
        self.check(RECEIPT)
        self.assertFalse(self.reviews()[0]["matches"])
        item.submission_api_id = "box"
        self.db.commit()
        self.assertEqual(self.reviews()[0]["matches"][0]["item_id"], item.id)
        item.upc = OTHER
        self.db.commit()
        self.assertFalse(self.reviews()[0]["matches"])

    def test_multiple_products_and_ambiguous_demand(self):
        one = self.item()
        two = self.item(upc=OTHER)
        other = replace(RECEIPT, upc=OTHER, description="Earbuds")
        self.check(RECEIPT, other)
        matches = self.reviews()[0]["matches"]
        self.assertEqual({m["item_id"]: m["receipt_upc"] for m in matches}, {one.id: UPC, two.id: OTHER})
        self.item()
        session, = self.reviews()
        self.assertEqual([m["item_id"] for m in session["matches"]], [two.id])
        self.assertEqual(session["unknown_receipts"][0]["receipt_upc"], UPC)

    def test_distinct_prices_without_barcodes_stay_separately_linkable(self):
        self.check(replace(RECEIPT, upc=None), replace(RECEIPT, upc=None, unit_price=Decimal("19.00")))
        rows = self.reviews()[0]["unknown_receipts"]
        self.assertEqual({row["received_price"] for row in rows}, {"19.00", "20.00"})
        self.assertEqual(len({row["receipt_key"] for row in rows}), 2)

    def test_staged_link_survives_rematch_but_not_reversed_credit(self):
        item = self.item(tn="elsewhere")
        self.check(RECEIPT)
        receipt = self.reviews()[0]["unknown_receipts"][0]
        link_receipt(self.db, ReceivingReceiptLinkRequest(buying_group_id=self.gid, item_id=item.id,
                     receipt_key=receipt["receipt_key"], receipt_tracking_number="TRACK"))
        self.check(RECEIPT)
        self.assertTrue(self.reviews()[0]["matches"][0]["manual_receipt"])
        self.check(replace(RECEIPT, issue="Reversed"))
        session, = self.reviews()
        self.assertFalse(session["matches"])
        self.assertFalse(session["unknown_receipts"][0]["linkable"])

    def test_scheduled_read_without_key_preserves_cache_on_failure(self):
        self.assertTrue(receiving.receiving_check_group_ready(self.group)[0])
        with patch.object(buying_groups.settings, "scheduled_jobs_enabled", True), \
             patch.object(buying_groups, "SessionLocal", self.sessions), \
             patch.object(buying_groups, "write_group_tracking_log"), \
             patch.object(gb, "list_receipts", return_value=[RECEIPT]):
            self.assertTrue(buying_groups.run_scheduled_received_check(self.gid))
        saved = self.db.get(ReceivingReceiptCache, self.gid).payload
        self.assertNotIn("test-password", json.dumps(saved))
        with patch.object(gb, "list_receipts", side_effect=RuntimeError("offline")):
            self.assertEqual(receiving.check_receiving_for_group(self.db, buying_group_id=self.gid).error, "offline")
        self.assertEqual(self.reviews()[0]["unknown_receipts"][0]["receipt_id"], "PO-1")
        self.assertEqual(self.db.get(ReceivingReceiptCache, self.gid).payload, saved)
