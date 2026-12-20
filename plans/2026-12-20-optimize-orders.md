# Optimize the Orders page

Implement all six improvements for initial loading, search, pagination and editing while preserving the page layout and functionality.

1. Eliminate redundant payment checks. Skip the full received-payment validation during order selection when all payment statuses are included. Preserve effective payment statuses on individual items and validation for narrower filters, including Monarch confirmation, deposit and correction checks.
2. Optimize tracking reward calculations. Retrieve only fields needed for matching, group rewards by tracking number and order, and preserve reward associations and counts across orders and pages.
3. Render only the active screen layout. Dynamically switch between mobile and desktop item layouts instead of mounting both and hiding one with CSS.
4. Prevent unnecessary rerenders. Extract each order into a memoized component, keep temporary edits local to the order, calculate store and account dropdown options once, and cache shipment grouping and order totals. Preserve typing, selection and price editing behavior.
5. Reduce unnecessary API requests and database work.
   - Replace per-store account requests with a batched request.
   - Cache resolved tracking links and debounce tracking edits.
   - Reuse search queries for buying-group availability and pagination.
   - Prefetch the next page while viewing the current one.
6. Virtualize large order lists, especially 100 and All. Render only orders in or near the viewport while preserving unsaved edits and scrolling behavior.

Measure the first five changes before adding virtualization, then verify correctness and performance in Docker. Compare against the development baseline of 232 SQL queries and 179 ms median backend time for the default 50 orders, and 17,491 DOM elements, 2,097 inputs and 232 ms median render time for a browser fixture with 50 orders and 133 items. Keep shared development data intact.
