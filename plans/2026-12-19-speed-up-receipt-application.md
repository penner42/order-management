# Speed up applying receipts

1. Batch item retrieval. Load selected items together.
2. Batch BFMR checks. Avoid individual registration checks for every order.
3. Batch post-save refreshes. Eliminate redundant item and payment queries.
4. Optimize manual links and partial receipts. Batch validation and shipment lookups while preserving quantity and payment protections.

Verify that saved items and receipt allocations remain equivalent and benchmark ordinary, manually linked, and split receipts with isolated Docker data.
