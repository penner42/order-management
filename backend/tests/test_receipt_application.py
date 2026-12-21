"""Bulk receipt writes should scale by batch and preserve allocation order."""
from datetime import datetime, timezone
import unittest

from fastapi import HTTPException
from sqlalchemy import create_engine, event
from sqlalchemy.orm import Session

from app.database import Base
from app.models import (
    BfmrOrderTask, BuyingGroup, Item, MonarchConfirmation, MonarchDeposit,
    MonarchPaymentReceipt, Order, Payment, PaymentCoverage, PaymentLineItem,
    ReceivingReviewPending, Shipment, ShipmentItem, Store,
)
from app.models.item import ItemStatus
from app.payment_evidence import PaymentEvidence, PaymentFetch, ReceiptEvidence
from app.payment_review import refresh
from app.routers.items import bulk_update_items
from app.schemas.item import ItemBulkUpdateRequest


class ReceiptApplicationTests(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite:///:memory:")
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        self.db = Session(engine, autoflush=False)
        self.addCleanup(self.db.close)
        self.db.add_all([Store(id=1, name="Store"), BuyingGroup(id=1, name="Group"),
                         BuyingGroup(id=2, name="BFMR", api_framework="bfmr", order_number_submit_enabled=True)])
        self.db.commit()
        self.reads = []

        @event.listens_for(engine, "before_cursor_execute")
        def count_reads(conn, cursor, statement, *args):
            if statement.startswith("SELECT"):
                self.reads.append(statement.splitlines()[0][:60])

    def lines(self, count, quantity=1, group=1):
        for i in range(1, count + 1):
            self.db.add(Order(id=i, store_id=1, buying_group_id=group, imported_from_store="amazon",
                              store_order_number=f"order-{i}"))
            self.db.add(Item(id=i, order_id=i, quantity=quantity, status=ItemStatus.SUBMITTED,
                             external_sku="SKU", price_sold=10))
            self.db.add(Shipment(id=i, tracking_number=f"original-{i}"))
            self.db.add(ShipmentItem(item_id=i, shipment_id=i))
        self.db.commit()

    def apply(self, updates):
        self.reads.clear()
        return bulk_update_items(ItemBulkUpdateRequest(updates=updates), db=self.db)

    @staticmethod
    def scan(i, quantity=1, expected=1):
        return dict(item_id=i, status="scanned", receipt_id=f"receipt-{i}",
                    receiving_allocation=dict(quantity=quantity, expected_quantity=expected))

    def test_batch_reads_and_response_order(self):
        self.lines(21)
        self.apply([self.scan(1)])
        baseline = len(self.reads)
        ids = list(range(21, 1, -1))
        result = self.apply([self.scan(i) for i in ids])
        self.assertLessEqual(len(self.reads), baseline, self.reads)
        self.assertEqual([item.id for item in result.items], ids)
        self.assertTrue(all(item.status == ItemStatus.SCANNED for item in result.items))
        self.assertFalse(result.receiving_remainder_ids)

    def import_payments(self, payments, receipts):
        self.db.get(BuyingGroup, 1).api_framework = "parsefile"
        self.db.flush()
        now = datetime(2026, 2, 1, tzinfo=timezone.utc)
        evidence = [PaymentEvidence(external_id=f"P{i}", status="PAID", created_at=now,
                                    sequence=i, amount=amount, receipt_ids=ids)
                    for i, (amount, ids) in enumerate(payments)]
        refresh(self.db, 1, PaymentFetch(evidence, receipts), "parsefile", automate=True)

    def test_rematch_batches_history_and_links_newly_scanned_items(self):
        self.lines(37)
        self.apply([self.scan(i) for i in range(1, 37)])
        ids = [f"receipt-{i}" for i in range(1, 38)]
        payments = [(60, ids[i:i+6]) for i in range(0, 36, 6)] + [(10, ids[-1:])]
        self.import_payments(payments, [ReceiptEvidence(external_id=rid, amount=10, quantity=1) for rid in ids])

        result = self.apply([self.scan(37)])
        self.assertLessEqual(len(self.reads), 22, self.reads)
        self.assertEqual(result.items[0].payment_id, self.db.query(Payment).filter_by(payment_id="P6").one().id)
        self.assertEqual(self.db.query(PaymentCoverage).count(), 37)
        self.assertTrue(all(not p.sync_issues for p in self.db.query(Payment)))

    def test_reassignment_releases_capacity_once_in_payment_order(self):
        self.lines(1)
        self.apply([self.scan(1)])
        self.import_payments([(10, ["receipt-1"]), (10, ["new"]), (10, ["new"])], [
            ReceiptEvidence(external_id=rid, amount=10, quantity=1) for rid in ("receipt-1", "new")
        ])
        self.apply([{"item_id": 1, "receipt_id": " NEW ; new "}])
        payment = self.db.query(Payment).filter_by(payment_id="P1").one()
        self.assertEqual(self.db.query(PaymentCoverage).one().payment_id, payment.id)
        self.assertEqual(self.db.query(PaymentLineItem).one().payment_id, payment.id)

    def test_overlapping_receipts_require_tracking_and_cannot_double_allocate(self):
        self.lines(4)
        receipts = [ReceiptEvidence(external_id="same", identity_key=key, tracking_numbers=["TRACK"],
                                    quantity=1, amount=10) for key in ("first", "second")]
        receipts.append(ReceiptEvidence(external_id="other", quantity=1, amount=10))
        self.import_payments([(20, ["first", "second", "other"])], receipts)
        self.apply([
            {**self.scan(1), "receipt_id": "Same", "receipt_tracking_number": "track"},
            {**self.scan(2), "receipt_id": "same"},
            {**self.scan(3), "receipt_id": "same, other", "receipt_tracking_number": "TRACK"},
            {**self.scan(4), "receipt_id": "other"},
        ])
        self.assertEqual(sorted(c.item_id for c in self.db.query(PaymentCoverage)), [1, 4])
        self.assertEqual(self.db.query(Payment).one().sync_issues, [])

    def test_batched_splits_keep_tracking_and_bfmr_totals(self):
        self.lines(20, quantity=5, group=2)
        updates = [self.scan(i, 2, 5) for i in range(1, 21)]
        updates.append({**self.scan(1, 1, 3), "receipt_id": "other", "delivered_at": "2026-12-10T09:00:00Z"})
        result = self.apply(updates)
        self.assertLessEqual(len(self.reads), 11, self.reads)
        self.assertEqual(len(result.receiving_remainder_ids), 20)
        self.assertEqual(result.items[-1].receipt_id, "other")
        self.assertEqual(result.items[-1].quantity, 1)
        self.assertEqual(self.db.get(Shipment, 1).delivered_at.day, 10)
        self.assertEqual(self.db.query(ShipmentItem).filter_by(shipment_id=1).count(), 3)
        remainder = self.db.get(Item, result.receiving_remainder_ids[1])
        self.assertEqual((remainder.status, remainder.quantity, remainder.receipt_id),
                         (ItemStatus.NEEDS_REVIEW, 2, None))
        self.assertEqual(remainder.shipment_items[0].shipment_id, 1)
        tasks = self.db.query(BfmrOrderTask).all()
        self.assertEqual(len(tasks), 20)
        self.assertTrue(all(t.snapshot["quantity"] == 5 and t.status == "pending" for t in tasks))

    def test_orders_moved_out_of_bfmr_still_reconcile_existing_tasks(self):
        self.lines(2, group=2)
        self.apply([self.scan(1), self.scan(2)])
        self.db.query(BfmrOrderTask).filter_by(order_id=1).one().allocations = [{"quantity": 1}]
        self.db.get(Order, 1).buying_group_id = 1
        self.db.get(Order, 2).buying_group_id = None
        self.db.commit()
        self.apply([{"item_id": i, "receipt_id": "updated"} for i in (1, 2)])
        self.assertEqual({t.order_id: t.status for t in self.db.query(BfmrOrderTask)}, {1: "review", 2: "skipped"})

    def test_invalid_later_split_rolls_back_unflushed_remainders(self):
        self.lines(2, quantity=3)
        self.db.add(Payment(id=1, buying_group_id=1, payment_requested_at=datetime.now(timezone.utc)))
        self.db.add(PaymentLineItem(payment_id=1, item_id=2, amount=30))
        self.db.commit()
        for later in ([self.scan(1, 1, 3)], [self.scan(2, 1, 3)], [self.scan(1, 2, 2), self.scan(1)]):
            with self.subTest(later=later), self.assertRaises(HTTPException) as error:
                self.apply([self.scan(1, 1, 3), *later])
            self.assertEqual(error.exception.status_code, 409)
            self.db.rollback()
            self.assertEqual(self.db.query(Item).count(), 2)
            self.assertEqual(self.db.get(Item, 1).quantity, 3)
            self.assertIsNone(self.db.get(Item, 1).receipt_id)

    def test_manual_links_leave_unselected_rows_and_return_payment_details(self):
        self.lines(21)
        matches = []
        updates = []
        for i in range(1, 22):
            matches.append(dict(item_id=i, quantity=1, row_id=f"row-{i}", manual_receipt_key=f"key-{i}",
                                manual_receipt={"quantity": 1}, receipt_id=f"R{i}", receipt_tracking_number=f"T{i}"))
            updates.append(dict(item_id=i, receiving_group_id=1, receiving_row_id=f"row-{i}", receipt_id=f"R{i}"))
            self.db.add(Payment(id=i, buying_group_id=1, payment_requested_at=datetime.now(timezone.utc)))
            self.db.add(PaymentLineItem(payment_id=i, item_id=i, amount=10))
        self.db.add(ReceivingReviewPending(buying_group_id=1, matched_count=21, payload={
            "matches": matches, "unmatched": [{"item_id": 3}, {"item_id": 21}],
        }))
        self.db.commit()
        result = self.apply(updates[:-1])
        self.assertLessEqual(len(self.reads), 10, self.reads)
        self.assertEqual([item.payment_id for item in result.items], list(range(1, 21)))
        self.assertTrue(all(item.status == ItemStatus.SUBMITTED for item in result.items))
        row = self.db.get(ReceivingReviewPending, 1)
        self.assertEqual(row.matched_count, 1)
        self.assertEqual(row.payload, {"matches": matches[-1:], "unmatched": [{"item_id": 21}]})

    def test_confirmed_payment_dates_check_current_evidence_in_batches(self):
        self.lines(15)
        now = datetime.now(timezone.utc)
        for i in range(1, 16):
            self.db.add(Payment(id=i, buying_group_id=1, payment_requested_at=now, payment_received_at=now))
            self.db.add(PaymentLineItem(payment_id=i, item_id=i, amount=10))
            self.db.add(MonarchDeposit(id=i, transaction_id=str(i), account_id="a", account_name="account",
                                       posted_date=now.date(), amount=10, merchant="m", description="d",
                                       pending=False, revision=2 if i == 1 else 1))
            self.db.add(MonarchConfirmation(id=i, deposit_id=i, evidence={
                "deposit": {"revision": 1}, "payments": [{"id": i, "amount": "10.00"}],
            }))
            self.db.add(MonarchPaymentReceipt(payment_id=i, confirmation_id=i))
        self.db.commit()
        result = self.apply([{"item_id": i, "receipt_id": f"R{i}"} for i in range(1, 16)])
        self.assertLessEqual(len(self.reads), 11, self.reads)
        self.assertIsNone(result.items[0].payment_received_at)
        self.assertTrue(all(item.payment_received_at for item in result.items[1:]))
