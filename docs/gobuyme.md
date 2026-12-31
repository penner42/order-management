# GoBuyMe integration findings

Investigated December 30, 2026. The application supports tracking submission and receiving checks. Payment sync remains disabled.

## Checking receipts

In **Settings → Buying Groups**, save your GoBuyMe email and password, then choose **Check receiving**. Only tracking submission needs an API key. To run checks at the group's interval, enable **Auto-check receiving**. Scheduled jobs must also be enabled for the environment.

In **Receiving**, review the proposed scan date, quantity, UPC and payout before applying. A short delivery on a single matched line leaves the missing quantity for review. Use **Link to order item** for a confirmed receipt with no clear match. A warehouse check-in without credit, moved units or inconsistent credit evidence stays visible with linking disabled. Check again after GoBuyMe resolves the issue.

Opening Receiving reuses the last successful check and matches it against current orders. A failed fetch preserves that snapshot. A successful check replaces the warehouse history and drops staged manual links whose source credit changed or disappeared.

## What the buyer account showed

Read-only checks found one unpacked shipment, one completed package, one active purchase order (PO), one credited unit and one matching ledger credit. The shipment and PO agreed on tracking, unit ID, UPC and value. No payout had been requested. No local order or shipment matched the retailer order number, tracking or box ID in the development database.

The warehouse counted the box on a different UTC date from PO creation. The credit and PO dates agreed. The shipment's reservation link had a null unit count even though the warehouse reported one credited unit. These observations matter for both scan dates and short shipments.

The [buyer API documentation](https://gobuyme.com/app/profile?step=api-keys) lists tracking submission and deal retrieval. The reads below use the signed-in [Tracker](https://gobuyme.com/app/tracker) and [Payments](https://gobuyme.com/app/payments) interfaces. These portal interfaces can change independently of the documented API.

## Receiving

Use the email/password session already established by `BuyerTracker`. Scope shipment and payout queries by `user_id`, and PO and ledger queries by `buyer_id` using the authenticated **user UUID** in each case. The profile's buyer code serves a different purpose in tracking submission. Limit child reads to IDs from the buyer's own results. The read calls worked without sending the tracking submission key.

| Evidence | Recommended use |
| --- | --- |
| `shipments`, tracking aliases and `received_packages` | Join the stored box ID to packages and POs. Match normalized tracking or an alias when the box ID is unavailable. Check product and quantity before suggesting a match. |
| `buyer_shipment_units` and `v_shipment_received_value` | Distinguish credited units from received, in-review or missing units. Keep moved units and exceptions visible for review. |
| `purchase_orders`, `buyer_po_units`, `buyer_po_unit_upcs` | Join by package and unit ID. Use credited quantity, unit value, product name and UPC. Use the PO number for the local receipt ID and the PO UUID for stable payment identity. |
| `buyer_ledger` | Reconcile the PO net amount to its credits and adjustments. Keep reversals, adjustment POs and non-item credits separate from physical quantities. |

Use `counted_at` for the warehouse scan when available. Retain `created_at` on the PO and `credited_at` separately. Suggest applying only credited units with consistent evidence. Surface unmatched POs, partial quantities, conflicts and missing evidence through Receiving. A delivery event alone cannot establish received quantity or value.

The read-only adapter in `backend/app/utils/buying_group_apis/gobuyme_receiving.py` checks pagination counts and caches normalized product lines. The matcher in `check_receiving.py` uses the stored submission ID first and falls back to tracking and aliases when the ID is absent. A matching UPC or product title is required. Ambiguous lines stay available for manual linking.

## Payments

The account returned empty results for payout requests and both allocation tables. The following mapping comes from the portal's payment history and still needs comparison with a real payout.

- Use `payout_requests.id` for payment identity, `amount` for the source total and `created_at` for the request date. The portal labels `completed_at` as sent. Keep `cleared_on` as source context. The app uses a matched Monarch deposit to establish bank receipt.
- Use `payout_request_purchase_orders` for explicit PO shares. The portal gives `buyer_payout_lines` priority over stored `allocated_amount` for the same payout and PO. Check revised and split payouts against the displayed breakdown.
- Reconcile `payout_request_ledger_entries` separately for non-PO credits or deductions. Flag unexplained differences. Avoid inferring receipt membership from dates or forcing adjustments into product values. Test cancelled, rejected, returned, zero-value and unknown statuses before enabling automatic imports.
- Populate `ReceiptEvidence.external_id` with the local PO number and `identity_key` with the PO UUID. Key both `PaymentEvidence.receipt_ids` and `receipt_amounts` by that UUID. Use an explicit empty list when no PO is linked to avoid the ledger's date-window fallback.

An isolated in-memory experiment used a simulated provider with two payments sharing one PO. Both payments initially remained unallocated. Adding the scanned item matched both shares. Refreshing again preserved the totals without duplicates. Only the completed payment acquired a sent date and neither acquired a bank receipt date.

Validate a real request, its PO breakdown and its transition to sent before enabling payment sync.

## Other capabilities

GoBuyMe already accepts an optional retailer order number with tracking. The buyer API documentation reviewed here showed no standalone pre-shipment registration like BFMR's. No separate tracking reward was verified. Returns, disputes, SafeShip credits and moved units need representative examples before automatic handling. No payout requests, receipt acknowledgements or other portal changes are needed for these imports.
