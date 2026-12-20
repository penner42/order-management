"""Shipment retrieval for filtered order pages and full shipment responses."""
from datetime import datetime, timezone
import unittest

from fastapi import HTTPException
from sqlalchemy import create_engine, event
from sqlalchemy.orm import Session

from app.database import Base
from app.models import BuyingGroup, Item, Order, Payment, PaymentLineItem, Shipment, ShipmentItem, Store
from app.routers.orders import list_orders_paged
from app.routers.shipments import list_shipments, remove_shipment_item
from app.schemas.shipment import ShipmentRead


class OrderShipmentTests(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite:///:memory:")
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        self.db = Session(engine)
        self.addCleanup(self.db.close)
        self.store = Store(name="Test store")
        self.db.add(self.store)
        self.queries = []
        event.listen(engine, "before_cursor_execute",
                     lambda conn, cursor, sql, *args: self.queries.append(sql))

    def page(self, **changes):
        return list_orders_paged(**{
            "db": self.db, "order_status": None, "status": [], "buying_group_id": [],
            "store_id": [], "store_account_id": [], "search": None, "page": 1,
            "per_page": 25, **changes,
        })

    def test_page_includes_only_visible_items_and_preserves_status_without_tracking(self):
        for day in range(1, 27):
            order = Order(store=self.store, purchase_date=datetime(2026, 1, day))
            item = Item(order=order, description="Widget")
            self.db.add(ShipmentItem(item=item, shipment=Shipment(status="Preparing")))
        self.db.commit()
        self.queries.clear()
        first = self.page()
        self.assertEqual(len(first.shipments_by_item), 25)
        self.assertEqual(sum("FROM shipment_items" in sql for sql in self.queries), 1)
        second = self.page(page=2)
        self.assertTrue(first.shipments_by_item.keys().isdisjoint(second.shipments_by_item))
        item_id = second.items[0].items[0].id
        self.assertEqual(list(second.shipments_by_item), [item_id])
        summary = second.shipments_by_item[item_id]
        self.assertEqual(summary.status, "Preparing")
        self.assertIsNone(summary.tracking_number)
        self.assertEqual(len(self.page(per_page=0).shipments_by_item), 26)
        self.assertEqual(self.page(order_id=-1).shipments_by_item, {})

    def test_filtered_shipment_can_be_cleared_one_item_at_a_time(self):
        order = Order(store=self.store)
        shipment = Shipment(tracking_number="ABC")
        for name in ("Visible", "Hidden"):
            self.db.add(ShipmentItem(item=Item(order=order, description=name), shipment=shipment))
        self.db.commit()
        shipment_id = shipment.id
        page = self.page(search="Visible")
        visible = page.items[0].items[0].id
        self.assertEqual(list(page.shipments_by_item), [visible])
        self.assertEqual(page.shipments_by_item[visible].tracking_number, "ABC")
        remove_shipment_item(shipment_id, visible, db=self.db)
        remaining = self.page().shipments_by_item
        self.assertNotIn(visible, remaining)
        hidden, = remaining
        self.assertEqual(remaining[hidden].id, shipment_id)
        with self.assertRaises(HTTPException) as caught:
            remove_shipment_item(shipment_id, visible, db=self.db)
        self.assertEqual(caught.exception.status_code, 404)
        self.db.rollback()
        remove_shipment_item(shipment_id, hidden, db=self.db)
        self.assertIsNone(self.db.get(Shipment, shipment_id))

    def test_full_shipments_batch_payment_lookups_and_exclude_personal_orders(self):
        group = BuyingGroup(name="Test group")
        order = Order(store=self.store, buying_group=group)
        for i in range(10):
            item = Item(order=order)
            self.db.add(ShipmentItem(item=item, shipment=Shipment(tracking_number=str(i))))
            payment = Payment(buying_group=group, payment_requested_at=datetime.now(timezone.utc))
            self.db.add(PaymentLineItem(item=item, payment=payment, amount=1))
        personal = Order(store=self.store, status="personal")
        self.db.add(ShipmentItem(item=Item(order=personal), shipment=Shipment(tracking_number="private")))
        self.db.commit()
        self.db.expunge_all()
        self.queries.clear()
        shipments = [ShipmentRead.model_validate(s) for s in list_shipments(db=self.db)]
        self.assertEqual(len(self.queries), 2)
        self.assertEqual(len(shipments), 10)
        for shipment in shipments:
            self.assertIsNotNone(shipment.shipment_items[0].item.payment_requested_at)
        self.assertEqual(self.page(order_status="personal").shipments_by_item, {})

    def test_all_payment_states_skip_global_receipt_checks_but_keep_effective_status(self):
        group = BuyingGroup(name="Group")
        now = datetime.now(timezone.utc)
        item = Item(order=Order(store=self.store, buying_group=group))
        # A timestamp without a confirmed receipt must not count as received.
        payment = Payment(buying_group=group, payment_requested_at=now,
                          payment_sent_at=now, payment_received_at=now)
        self.db.add(PaymentLineItem(item=item, payment=payment, amount=1))
        self.db.commit()
        self.db.expunge_all()
        self.queries.clear()
        page = self.page(status=["payment_requested", "payment_sent", "payment_received"])
        self.assertEqual(page.total, 1)
        line, = page.items[0].items
        self.assertIsNotNone(line.payment_sent_at)
        self.assertIsNone(line.payment_received_at)
        self.assertFalse(any("FROM payments " in sql or "FROM monarch_payment_receipts" in sql
                             for sql in self.queries))
        self.assertEqual(self.page(status=["payment_received"]).total, 0)

    def test_search_matches_once_and_group_options_ignore_only_group_filter(self):
        a, b, c = [BuyingGroup(name=name) for name in ("A", "B", "C")]
        for group in (a, b, c):
            order = Order(store=self.store, buying_group=group,
                          store_order_number="needle" if group is b else None)
            self.db.add_all([Item(order=order, description="needle" if group is a else "other"),
                             Item(order=order, description="extra")])
        self.db.commit()
        a_id, b_id = a.id, b.id
        self.queries.clear()
        result = self.page(search="needle", buying_group_id=[a_id])
        self.assertCountEqual(result.available_buying_group_ids, [a_id, b_id])
        self.assertEqual(result.total, 1)
        self.assertEqual([i.description for i in result.items[0].items], ["needle"])
        self.assertEqual(sum("LIKE" in sql for sql in self.queries), 2)
        self.assertEqual(len(self.page(search="needle", buying_group_id=[b_id]).items[0].items), 2)
