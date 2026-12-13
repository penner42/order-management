# Match renamed Walmart items on refresh

- Use an unambiguous matching UPC in the store importer's title matching logic even when multiple products share tracking.
- Preserve the original item and payout through shipment updates. Leave existing duplicate orders alone.
- Reproduce the shared Walmart shipment in a regression test and verify the fix in Docker.
