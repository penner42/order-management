"""Receiving should follow provider pagination even when pages are capped."""
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from app.utils.buying_group_apis import bfmr, dealandrunner, usabg


class ReceivingPaginationTests(unittest.TestCase):
    def test_usabg_advances_by_returned_purchase_orders_and_reuses_details(self):
        def page(number):
            return 200, {"totals": {"items": 2}, "data": [
                {"po_number": number, "receiving_status": "received"},
            ]}, ""

        with (
            patch.object(usabg, "_ensure_token", return_value="session"),
            patch.object(usabg, "_authorized_get_json", side_effect=[page("A"), page("B")]) as read,
            patch.object(usabg, "get_purchase_order", return_value={"boxes": []}) as detail,
        ):
            result = usabg.list_received_po_rows(
                base_url=None, username="user", password="test", cached_details={"A": {"boxes": []}})

        queries = [parse_qs(urlsplit(call.kwargs["url"]).query) for call in read.call_args_list]
        self.assertEqual(queries, [{"start": ["0"], "limit": ["200"]}, {"start": ["1"], "limit": ["200"]}])
        self.assertEqual((result.po_count, result.detail_cache_hits, result.detail_cache_misses), (2, 1, 1))
        detail.assert_called_once()
        self.assertEqual(detail.call_args.kwargs["po_number"], "B")

    def test_dealandrunner_reads_past_a_page_of_non_receiving_transactions(self):
        def page(number):
            return 200, {"result": {
                "items": [{"entryTypeId": 2 if number == 1 else 1, "trackingNumber": "TRACK"}],
                "hasNextPage": number == 1, "pageCount": 2, "totalRecords": 2,
            }}

        with (
            patch.object(dealandrunner, "_ensure_token", return_value="session"),
            patch.object(dealandrunner, "_get_json", side_effect=[page(1), page(2)]) as read,
        ):
            result = dealandrunner.list_runner_transactions(
                base_url=None, email="user@example.test", password="test", owner_id="runner")

        queries = [parse_qs(urlsplit(call.kwargs["url"]).query) for call in read.call_args_list]
        self.assertEqual([(q["pageNumber"][0], q["pageSize"][0]) for q in queries],
                         [("1", "1000"), ("2", "1000")])
        self.assertEqual([row.entry_type_id for row in result.rows], [1])

    def test_bfmr_uses_larger_pages_only_for_receiving(self):
        with patch.object(bfmr, "_fetch_tracker_page", return_value=([], 1, 1, {})) as fetch:
            auth = dict(base_url=None, api_key="user", api_secret="test")
            bfmr.list_received_tracker_rows(**auth)
            bfmr.list_my_tracker(**auth)
        self.assertEqual([call.kwargs["page_size"] for call in fetch.call_args_list], [1000, 500])
