# Optimize Receiving

1. Eliminate redundant queries. Avoid repeat database lookups for items without tracking and repeated scans of shipment history during a review.
2. Only recalculate changed buying groups. Reuse saved matches until relevant orders, items, shipments, or warehouse receipts change. Preserve automatic rematching after local edits and invalidate cached results when needed to prevent stale matches.
3. Load diagnostic data on demand. Keep raw API responses and unmatched item details out of the initial page load.
4. Reduce unnecessary React rendering when editing individual receiving rows.

Preserve unsaved receiving edits during refreshes. Verify matching, edits, and performance with isolated Docker test data.
