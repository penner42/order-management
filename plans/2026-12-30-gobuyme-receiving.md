# Implement GoBuyMe receiving

Approved scope — implement receiving, including manual checks, cached review and optional scheduled checks. Keep payment sync disabled and preserve tracking behavior and existing opt-outs.

## Receiving

Use the email/password session already established by `BuyerTracker`. Scope shipment and payout queries by `user_id`, and PO and ledger queries by `buyer_id` using the authenticated **user UUID** in each case. The profile's buyer code serves a different purpose in tracking submission. Limit child reads to IDs from the buyer's own results. The read calls worked without sending the tracking submission key.

| Evidence | Recommended use |
| --- | --- |
| `shipments`, tracking aliases and `received_packages` | Join the stored box ID to packages and POs. Match normalized tracking or an alias when the box ID is unavailable. Check product and quantity before suggesting a match. |
| `buyer_shipment_units` and `v_shipment_received_value` | Distinguish credited units from received, in-review or missing units. Keep moved units and exceptions visible for review. |
| `purchase_orders`, `buyer_po_units`, `buyer_po_unit_upcs` | Join by package and unit ID. Use credited quantity, unit value, product name and UPC. Use the PO number for the local receipt ID and the PO UUID for stable payment identity. |
| `buyer_ledger` | Reconcile the PO net amount to its credits and adjustments. Keep reversals, adjustment POs and non-item credits separate from physical quantities. |

Use `counted_at` for the warehouse scan when available. Retain `created_at` on the PO and `credited_at` separately. Suggest applying only credited units with consistent evidence. Surface unmatched POs, partial quantities, conflicts and missing evidence through Receiving. A delivery event alone cannot establish received quantity or value.

Integrate with the fetch and replay paths in `backend/app/utils/receiving_cache.py` and both matcher registries in `backend/app/utils/buying_group_apis/check_receiving.py`. If matching by stored submission ID, include it in `review_signatures` so editing that ID invalidates saved suggestions. Cache only the fields used for review. Test alias changes, mixed products, manual links and rematching after an order is imported.

## Rollout and validation

Start with manual **Check receiving** and cached review. Verify the unmatched case and a subsequent local match. Add the receiving schedule once these agree. Verify stable pagination and preserve previous evidence on failed or partial reads.

Update the forced-off settings in `backend/app/routers/buying_groups.py`, the controls in `frontend/src/pages/BuyingGroups.tsx` and the tracking-only schedule regression test. Reuse the existing submit and receive sequence. Preserve existing opt-outs.

Use isolated fixtures in Docker and verify the read-only provider against the configured account without saving development data. Run backend tests, frontend build and relevant browser tests. No remote submissions, acknowledgements, payout requests, or changes to existing payment functionality.
