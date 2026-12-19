# Optimize shipment retrieval

- Fetch only the shipment fields needed by the Orders page for the current page of results.
- Preserve tracking display and edits, including shipments shared with items outside the current page.
- Batch related database lookups to avoid an extra query for each shipment item.
- Verify behavior and performance in Docker with isolated test data.
