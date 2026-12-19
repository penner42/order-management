# WARNING
## This whole thing is AI slop. Do not make it accessible from the internet. Do not trust any of the security features. Only run it on your local LAN and if possible, restrict access to it even there.

# Order Management System

A full-stack order management system for reselling: track orders (with store and optional store account), items (purchase/sell price, buying group, status workflow), multiple payment methods per order, payments with line items, shipments (items from one or more orders can ship together), and rewards. Supports importing orders from store order pages via a browser extension.

## Stack
- **Backend:** Python, FastAPI, SQLAlchemy, PostgreSQL, Alembic migrations, JWT auth
- **Package tracking service:** FastAPI (UPS tracking; proxied by the frontend)
- **Frontend:** React 18, TypeScript, Vite, Tailwind CSS
- **Database:** PostgreSQL (multi-user ready; `user_id` on orders, stores, etc.)

## Windows installer

For a Windows 11 x64 installation with Docker setup, tray controls, updates, and
browser extension reminders, see [the Windows guide](windows/README.md).
Build the installer with `sh windows/build.sh` in Docker, or download the artifact
from the [latest GitHub Release](https://github.com/penner42/order-management/releases/latest)
without signing in. Successful **Windows installer** workflow builds on `master`
publish the installer automatically.

## Mac installer

For Apple Silicon Macs with macOS 15 or later, see [the Mac guide](macos/README.md).
The installer provides Docker Desktop setup, menu bar controls, release-based updates,
and database recovery. The orders application stays entirely in Docker.
Successful **Mac installer** workflow builds on `master` publish Mac releases
without changing the Windows latest release. Native Apple tools are used only for
launcher compilation, tests, signing, and installer packaging.

## Development (Docker only)

The current Compose stack is the development environment. The host only needs
Docker Engine and Docker Compose; Node, Python, browsers, and dependencies run in
containers. Production is deployed separately.

On a fresh checkout, copy `.env.sample` to `.env` and set the admin credentials.
Existing checkouts can keep their `.env` and data volumes.

The Cloudflare tunnel is defined in `docker-compose.prod.yml`. Set
`CF_TUNNEL_REPLICAS=0` in `.env` to disable its container, or
`CF_TUNNEL_REPLICAS=1` to enable it (requires `CF_TOKEN`). Apply the setting with
`docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d` on the
deployment that uses the production override. Setting it to `0` also removes an
existing tunnel container when that command runs. If the variable is absent,
the production override defaults to one tunnel container.

```bash
docker compose up -d --build --wait
```

- **App:** http://localhost:5173
- **Backend API docs:** http://localhost:8000/docs (bound to host loopback)
- **Package tracking docs:** http://localhost:8080/docs
- **PostgreSQL:** localhost:5432 (`postgres` / `postgres`, database `order_management`)

The backend applies migrations and ensures the admin user from `.env` at startup.
Sign in with those credentials. The admin can create regular users for the order
management screens.

Frontend, backend, and tracking source directories are mounted into their
containers. Vite updates the browser when frontend code changes; Uvicorn reloads
when Python code changes. Compose Watch is no longer required. Migrations added
while the backend is running can be applied with
`docker compose exec backend alembic upgrade head`.

Frontend dependencies live in a Docker volume, separate from host `node_modules`.
`npm ci` runs on frontend startup. After changing its lockfile, restart the frontend:
`docker compose restart frontend`. After changing Python requirements or Dockerfiles,
run `docker compose up -d --build --wait` again.

### Tests and build checks

Run the real browser tests entirely in Docker:

```bash
docker compose --profile test run --build --rm frontend-tests
```

This builds a Playwright runner with matching browser and npm package versions,
waits for healthy app services, and accesses the app at `http://frontend:5173` on
the Compose network. Inside a runner, `localhost` refers to that runner itself.
The runner uses a separate dependency volume and leaves the development server's
dependencies alone. See the [Playwright Docker documentation](https://playwright.dev/docs/docker)
for the browser image requirements.

The suite covers authentication and session expiry, stores/accounts and rewards
(create, rename, reload, cancel/confirm deletion), parent/child payment methods and
per-store earnings, order item edits and totals, Walmart import review/application,
and payment allocation totals including bonuses. Utility regressions cover decimal
inputs and Walmart email-delivery filtering. Imports and payment workflows use
local fixtures and the real API/PostgreSQL; they do not contact retailers or UPS.
Only the session-expiry test intercepts an API response to return a deliberate 401.

Tests read admin credentials from `.env` and create temporary regular users and
uniquely named records. A shared ID registry deletes test-created payments, items,
orders, shipments, accounts, payment methods, stores, rewards, and buying groups in
dependency order, verifies their deletion, then removes the temporary user. Tests
scope actions to their own records because some API lists contain shared data.
The suite never resets or globally seeds the database. A forcibly terminated runner
may leave `e2e-` records behind; cleanup failures fail the test rather than being
silently ignored.

Reports are saved in `frontend/playwright-report/`; failure screenshots and traces
are in `frontend/test-results/`. The runner defaults to UID/GID 1000 so reports
remain editable on the host. On Linux with a different user ID, set
`LOCAL_UID=$(id -u) LOCAL_GID=$(id -g)` before the Compose command.
To view the report from a container:

```bash
docker compose --profile test run --rm --no-deps -p 127.0.0.1:9323:9323 frontend-tests npx playwright show-report --host 0.0.0.0 --port 9323
```

Open http://localhost:9323. For interactive browser test debugging:

```bash
docker compose --profile test run --rm -p 127.0.0.1:9323:9323 frontend-tests npm run test:e2e:ui
```

Other development commands:

```bash
# TypeScript check and frontend bundle
docker compose exec frontend npm run build

# Strict TypeScript check for Playwright fixtures and tests
docker compose exec frontend npm run test:typecheck

# Backend unit tests (Python's built-in unittest runner)
docker compose exec backend python -m unittest discover -s tests -v

# Shells and logs
docker compose exec frontend sh
docker compose exec backend bash
docker compose logs -f backend frontend package-tracking

# Stop the environment, preserving database, invoices, and browser profiles
docker compose down
```

Use `docker compose down` without `-v` to preserve data. Source changes are visible
immediately through bind mounts; changes to container configuration require
`docker compose up -d --wait`.

The backend also writes a rotating JSON application log to
`/data/logs/application.log` inside its container. The `application_logs` Docker
volume preserves it across container recreation. It records committed events from
the Log screen (including database event IDs, category, job/profile, order,
tracking numbers, schedule, and message), plus application INFO/WARNING/ERROR
messages and available exception tracebacks. BuyingGroup API failures include the
HTTP status and response body (limited to 16 KiB, with credential fields redacted;
authentication response bodies are omitted). Batch submission failures include the
group and tracking numbers. Logs use UTC timestamps. Existing database events are
not backfilled, and old API responses cannot be recovered.

After deploying this change, recreate the backend to attach the new log volume:

```bash
# Development; use your normal production Compose override when deploying there.
docker compose up -d --no-deps --wait backend

# Follow the file, including across rotation.
docker compose exec backend tail -F /data/logs/application.log

# Copy the current file to the host.
docker compose cp backend:/data/logs/application.log ./application.log
```

The defaults retain the current 10 MiB file and five rotated backups
(`application.log.1` through `.5`). To change retention, pass
`APPLICATION_LOG_MAX_BYTES` and `APPLICATION_LOG_BACKUPS` in the backend service's
environment; `APPLICATION_LOG_FILE` selects the file path. Use a persistent mount
if changing the path. These files contain order and tracking information.
The Log screen continues to use the database; no migration is required.

### Receiving matches

Manual and scheduled **Check receiving** runs save complete receipt data for all
supported buying groups. When you open Receiving or return to its browser tab,
the app checks which groups need to match receipts again. It reuses saved
suggestions for unchanged groups, including groups with no pending matches.
New warehouse receipts still require a receipt check.

Unsaved receiving edits and open receipt-link dialogs pause tab-return refreshes.
**Reload current matches** discards unsaved receiving edits and refreshes the
suggestions. Applying matches does not remove the saved receipt data.

Expand a group’s diagnostic controls to load unmatched items or the raw API
response. **All receipt details** loads the provider fields for an unresolved
receipt. These controls read the saved check without contacting the warehouse.

Migration `096` records which inputs produced a group’s suggestions. Existing
receipt caches are matched once on first use. Reviews created before migration
`080` remain available until the next successful receipt check.

### Receiving audit

Open **Receiving → Receiving audit** and choose **Run report** to compare existing
local received lines with current BuyingGroup.com receipt history. You can check
one group or all BuyingGroup.com groups. The report is read-only: it does not
apply receiving suggestions, modify orders, or update the receiving review queue.

The report shows receipts whose linked local quantities exceed BG's received
quantity, with line IDs, order links, tracking, scanned dates, rewards, payment
links, and BG receipt evidence. Scanned lines and receipt-linked return/lost lines
count as received. Submitted, shipped, and other unreceived lines with old receipt
details are shown separately and contribute zero received units. Missing receipt IDs/history,
unknown BG quantities, and multi-receipt allocations are shown as **Cannot verify**;
a failed history fetch marks the report incomplete. Quantities for items linked to
multiple receipts are ranges, not allocations, and must not be summed across
receipts. Shared receipt IDs alone are not errors. BG receipt totals do not verify
which physical unit arrived or product allocations within multi-product receipts.
The report does not automatically correct historical scanned statuses.

The frontend proxies `/api` to `backend:8000` (including WebSockets) and `/tracking`
to `package-tracking:8080`. UPS status lookups require `UPS_CLIENT` / `UPS_SECRET`;
tracking link generation works without them.

## Data model (multi-user ready)

- **Users** – Admin and app users; auth via JWT. `user_id` is set on orders, stores, buying groups, payment methods, etc.
- **Stores & store accounts** – Orders belong to a store and optionally a store account (e.g. per Amazon account).
- **Orders** – Notes, purchase date, store order number (e.g. from retailer), **status**: `active` (default) or `imported` (excluded from main list). Multiple **items** and multiple **payment methods** (with optional amount per method).
- **Items** – Purchase/sell price, **buying group**, **status**: `purchased` → `shipped` → `submitted` → `scanned`; plus `canceled`, `needs_return`, `return_started`, `return_sent`, `return_received`, `return_refunded`. Optional `submission_id`, `receipt_id`, `receipt_tracking_number`, and status timestamps. Payment state (`payment_requested` → `payment_sent` → `payment_received`) is on **Payments** via `payment_requested_at`, `payment_sent_at`, `payment_received_at`.
- **Payment methods** – Type: `credit_card`, `paypal` (optional PayPal card reference), or `other`; label (e.g. "Visa ****1234").
- **Payments** – Track payments with **line items** linking to items (e.g. mark items as payment requested / received).
- **Rewards** – User-defined rewards (e.g. store reward programs).
- **Shipments** – Optional tracking and shipped date; **shipment_items** link items to shipments so multiple orders can share one shipment.

## API

All API routes are under `/api`. Auth: send `Authorization: Bearer <token>` (from `POST /api/auth/login`).

- **Auth:** `POST /api/auth/login`, `GET /api/auth/me`
- **Users:** `GET /api/users/me`, `GET /api/users/me/orders`, `PATCH /api/users/me/password`
- **Admin:** `GET/POST/PATCH/DELETE /api/admin/users`, `POST /api/admin/reset-database`, `GET /api/admin/backup`
- **Orders:** `GET/POST /api/orders`, `GET/PATCH/DELETE /api/orders/{id}` (list supports `order_status=imported`, `status`, `buying_group_id`, `date_from`, `date_to`)
- **Items:** `GET/POST /api/items`, `GET/PATCH/DELETE /api/items/{id}`, `POST /api/items/bulk-update`, `POST /api/items/bulk-delete`, `POST /api/items/{id}/split` (optional `?order_id=`)
- **Buying groups:** `GET/POST /api/buying-groups`, `GET/PATCH/DELETE /api/buying-groups/{id}`
- **Rewards:** `GET/POST /api/rewards`, `GET/PATCH/DELETE /api/rewards/{id}`
- **Payment methods:** `GET/POST /api/payment-methods`, `GET/PATCH/DELETE /api/payment-methods/{id}`, `GET /api/payment-methods/{id}/store-earnings`
- **Payments:** `GET /api/payments`, `GET /api/payments/{id}`, `PATCH /api/payments/{id}/allocations`, `POST /api/payments/{id}/allocations/reset`
- **Stores:** `GET/POST /api/stores`, `GET/PATCH/DELETE /api/stores/{id}`, `GET/POST /api/stores/{id}/accounts`, `GET/PATCH/DELETE /api/stores/{id}/accounts/{account_id}`
- **Store accounts:** `GET /api/store-accounts`
- **Browser profiles:** `GET/POST /api/browser-profiles`, `DELETE /api/browser-profiles/{id}`, `POST .../login/start|done|cancel`, `POST .../import`, `GET /api/browser-profiles/jobs/{job_id}`, WebSocket `.../live?token=`
- **Shipments:** `GET/POST /api/shipments`, `GET/PATCH/DELETE /api/shipments/{id}`

OpenAPI docs: http://localhost:8000/docs (available on host loopback in the development stack)

## Browser extension

The **browser-extension** folder contains a Chrome/Firefox extension that can read order numbers from store order pages (e.g. Walmart). Use it to paste order numbers into the app for import/preview. See `browser-extension/README.md` for installation and usage.

Signed packages are committed in `browser-extension/release/`. Development builds and signs them; production only serves the committed packages and does not require extension signing credentials. After rebuilding in development, commit the updated release directory with the source changes before deployment.

## Buying group payment imports

Open **Payments**, select a buying group, and choose **Sync now**. Payments are
created and updated automatically from Parsefile, BuyingGroup.com, USABG, and
Deal & Runner. BFMR payment history remains unsupported. Sync only reads remote
history; it never requests a payout. Group settings enable payment sync by
default for configured providers, using the existing per-group interval and
`SCHEDULED_JOBS_ENABLED` control (disabled in Docker development).

The active ledger includes payments requested or sent on/after January 1, 2026.
The group's full amount is authoritative independently of local item coverage.
Older purchases do not require historical orders: use an explained historical
allocation when appropriate. Unmatched money remains unresolved until evidence
or a manual adjustment explains it; it never becomes an automatic bonus.
**Needs attention** collects source and allocation issues. **Legacy reconciliation**
retains unmatched manual records separately and excludes them from imported totals.
Unique source references and equal totals automatically adopt existing payments.

Clear receipt/item matches apply automatically, including partial installments,
and are reconsidered when purchases or receiving change. **Adjust allocations**
allows versioned, explained changes to included items, allocated amounts, historical
portions, and signed adjustments. Manual edits survive sync; changed source or
receipt evidence flags conflicts. **Reset to automatic matching** resumes matching.
Source totals, identity, dates, and status cannot be edited, and manual payment
creation/deletion is disabled through both the UI and API.

Parsefile discovers annual archive sites through the authenticated portal menu.
It reads archived activity, payments, and receiving tables with separate portal
sessions; current API tokens are not assumed valid on archives. Annual source
identities distinguish reused IDs and remain stable when records move into an
archive. Unavailable archives preserve prior evidence and report incomplete history.

Parsefile PAID means **Sent**. Bank receipt requires a Monarch deposit link;
standalone received dates are not accepted. Unique exact matches under the
configured sender/date rules link automatically only when no competing deposit
or payment combination exists. Ambiguous deposits require manual linking in
**Monarch review**. Source or deposit changes retain the audit link but flag a
receipt conflict and suppress received status until the link is reconciled.
Original receipt coverage is retained when values change; signed corrections
carry to later payments or remain queued. Corrections affect item accounting
without adding money twice to the group's authoritative payment total.

BuyingGroup.com combines payment history with Activity, receiving receipts, and
tracking rewards. Receipts belong to the payment whose creation window contains
their receipt creation date: after the previous non-void payment's creation time
and through the current payment's creation time, inclusive. Verification,
processing, and sent dates do not move receipts between payments. The first
request includes available earlier receipts; missing or identical request dates
require review. Exact local receipt matches can link while a referral or other
payment-total difference remains flagged. Receipts are never selected by trying
to find a combination of amounts matching the request.
Cash tracking rewards count once, including alternate tracking aliases; points
are separate from cash. Received local item rewards should be prepared through
Receiving before payment confirmation. Referral adjustments require explanation.
Existing imports receive the new window selection on the next BG payment sync;
manual allocation choices remain preserved.

USABG supplies explicit PO payment shares and may pay one PO in installments.
Approved requests are sent only when an issued check provides a date. D&R imports
only completed batches with completed individual payments and pairs payout debits
with receiving credits by warehouse-item ID. Its requested date uses the scheduled
date; sent uses the latest matched debit posting. Late and multi-batch payouts are
supported. Ambiguous batches retain review warnings and no inferred sent date.

Installments reuse the same physical receipt/item quantities, counted once, while
allocating only each payment's monetary share. Review shows allocated and remaining
receipt balances. Unpaid principal is not a correction; source revisions are
compared with the first confirmed receipt baseline. Migration `078` adds installment
coverage without changing existing payments; downgrade refuses to discard it.

Payment sync/evidence endpoints are `/api/payment-review/capabilities`,
`GET /api/payment-review/groups/{id}`, and `POST /api/payment-review/groups/{id}/refresh`.
The old draft save/confirm endpoints return 410. Allocation edits use
`PATCH /api/payments/{id}/allocations`; reset uses
`POST /api/payments/{id}/allocations/reset`. Both require `version` from the
payment's `allocation_version`; edits include `allocations`, `historical_amount`,
`adjustment_amount`, and an explanation in `note`. Receipt/item allocations include
`receipt_source_id`, `item_id`, `quantity`, and decimal `amount`.
Payment responses expose `source_amount`, `ledger_state`, `allocation_breakdown`,
`allocation_manual`, `allocation_version`, `sync_issues`, `source_details`, and
`receipt_conflict`. Monarch and ledger summaries use the authoritative source total.
Migration `082` preserves existing payment/coverage/correction/deposit history and
adopts confirmed imports with their allocations retained. Downgrade refuses to
discard this history.

To add an API or website provider, implement `PaymentProvider` in
`backend/app/payment_providers.py`, register it in `PROVIDERS` using the group's
framework key, and provide readiness checks plus a read-only `fetch(group)`.
Return normalized `PaymentEvidence`, `ReceiptEvidence`, and `PaymentFetch` (defined
in `backend/app/payment_evidence.py` and re-exported by the registry) rather
than remote wire fields. Supply stable identities, timezone-aware dates, source
statuses, and explicit receipt links when available. Set `complete=False` for a
partial fetch and `history_complete=False` for truncated history; incomplete
fetches never replace evidence. Keep pagination, sessions, credential handling,
and sanitized evidence inside the adapter. New framework keys also need adding
to the buying-group schema and framework selector. Shared matching, corrections,
review APIs, and UI require no provider-specific changes. The provider and ledger tests cover explicit receipt links and automatic synchronization.

## Monarch payment receipts

Open **Settings → Monarch**, choose **Set up Monarch**, and log in using the
interactive browser. Use **Home** to open Monarch and complete login/MFA, then
**Done**. Credentials are entered directly into Monarch; the existing browser
profile volume retains the session.

Use **Check now** once to discover accounts. Select receiving accounts, add sender
keywords for each buying group (one phrase per line), and save. The collapsible
account list includes only cash and investment accounts, classified by Monarch.
Further checks
read deposits from those accounts for the last 90 days. Both dates can be supplied
for a manual backfill. Optional daily checks run at **8:00 a.m.
America/Los_Angeles**, including daylight saving changes; they start disabled and
pause when login is required or a check fails. Check now retries after an error.

Open **Payments → Monarch review** to choose an exact-total suggestion or select
whole payments manually. Suggestions use sender keywords and dates from the sent
date (request date when unsent) through 30 days later, including bonuses. Combined
suggestions stay within one buying group; manual selections may cross groups.
Searches are bounded and disclose when manual matching is needed. Amounts use
exact cents; this version assumes USD, like the rest of Order Manager.

Payments already marked received remain available when they have no Monarch link.
Confirmation sets all selected payments' received dates to the Monarch deposit's
posted date, replacing any previously saved dates. Undo restores each payment's
original received date (or clears it if it was previously unset). Confirmation retains a receipt
snapshot and reviewer. Pending transactions cannot confirm receipt. A deposit and
payment can each be used once. Undo from the **Confirmed** review view before
editing amounts, line items, received dates, or deleting a confirmed payment.
Undo retains the audit record and makes the payments available for review again.
Dismissed deposits can be restored from **All deposits**.

Monarch is read only: the integration never edits its transactions or moves money.
Bank synchronization delays still apply. Changes to imported evidence are shown
on confirmed receipts and require review; they do not silently rewrite receipts.
Split deposits are currently unsupported and cause a visible check error.

The browser adapter captures the web app's transaction responses and navigates its
pagination. This is an undocumented interface: missing fields, incomplete pages,
and provider errors fail the check without importing partial data. The adapter's
contract is covered by synthetic fixtures; validate it with a live authenticated
check before relying on it with your account. Session tokens and raw provider
payloads are not written to application logs.

Authenticated endpoints are under `/api/integrations/monarch`: connection settings
(`GET/PATCH`), `/connect` (`POST`), `/checks` (`POST`, optional `start_date` and
`end_date`), `/jobs/{id}` and `/review` (`GET`), `/deposits/{id}/confirm` (`POST`),
`/deposits/{id}` (`PATCH` dismissal), and `/confirmations/{id}/undo` (`POST`).
Login and live view reuse `/api/browser-profiles/{id}`. Apply migration `074` in
each environment before running this version; existing profiles and volumes are
preserved.

## Browser automation (Walmart / Amazon)

The main navigation contains **Orders**, **Receiving**, **Payments**, **Log**, and **Settings**.

In **Receiving**, use **Link to order item** on an unknown receipt to search lines
in its buying group. If quantities differ, **Split and add to review** explicitly
splits a larger line; payment-linked lines cannot be split. Review the scan date
and optional payout correction, then apply. **Unlink** returns a staged receipt to
unknown receipts; an explicitly completed split remains. Existing receipt IDs
must be corrected on Orders or assigned to separate lines before another receipt
can be linked. Receipt tracking is saved on the individual line, independently of
the original shipment tracking, and both receipt fields can be edited on Orders.

Configuration lives in Settings: account/password and CSV export, buying groups,
stores/accounts, ignored zip codes, payment methods, rewards, portals, and browser extension setup.
Settings has a sidebar on desktop and a section picker on phones. Old configuration URLs redirect to their new Settings locations.

The app can run **Camoufox (anti-detect Firefox) on the API host** with one persistent browser profile directly on each store and one per subaccount. Open **Settings → Stores** and choose **Manage** on a store:

1. Use the store-level browser profile area, or add a subaccount and use its profile area (for Amazon, name subaccounts with the login email for import matching).
2. Add a browser profile in that area and choose **Walmart**, **Amazon**, or **Costco**.
3. Click **Log in** and complete sign-in (including MFA) in the embedded live view, then **Done**.
4. Click **Import now** and choose **Save for review** to capture orders for **Import Review**, or **Skip review** to import directly using the same behavior as automated imports.
5. Configure full and delivery check schedules in the same profile area. Store profiles check orders without a subaccount; subaccount profiles check only their own orders. **Log** stays in the main navigation.

Each profile can be moved to a store or account that has no profile, preserving its
ID, cookies, and schedules. Deleting a profile or its owner stops active browser
work and removes its cookies after the database deletion succeeds. Stores with
linked orders cannot be deleted until those orders are moved or deleted.

Notes:

- Cookies live under `BROWSER_PROFILES_DIR` (default `data/browser_profiles`). Treat that directory as secret; it is gitignored.
- Concurrent browsers are capped by `BROWSER_MAX_CONCURRENT` (default 2).
- Set `APP_PUBLIC_BASE_URL` to the frontend origin used in review links (default `http://localhost:5173`).
- Store sites may challenge datacenter IPs; this works best when the backend runs on a trusted/home network.
- Automation browsers default to **headed Camoufox** (`BROWSER_HEADLESS=false`) under Xvfb in Docker. Login does **not** auto-navigate to the retailer — open the store from the live-view address bar. Invoice PDF rendering still uses headless Chromium separately.
- Profile data lives under `camoufox-profile-<id>/`. If a profile is stuck on a block page, **Delete** it and create a new one.
- Supported retailers: **Walmart**, **Amazon**, and **Costco**. Walmart uses Camoufox (Firefox); Amazon and Costco use Chromium (Costco’s Azure B2C login fails on Firefox via `SelfAsserted` XHR interrupt). The browser extension remains available for ad-hoc capture.
- Embedded Chromium login supports passwords and verification codes. Device passkeys are unavailable inside Docker; native passkey dialogs are suppressed because the live view only streams webpage content.
- Live view uses a WebSocket at `/api/browser-profiles/{id}/live` (same host/port as the site — no extra port). Behind a reverse proxy you must forward WebSocket upgrades for `/api`. If the upgrade is missing, backend logs show a plain `GET .../live` with **404/426** instead of a WebSocket accept.

Nginx example (TLS terminator → Vite/frontend on 5173, or directly to backend on 8000 for `/api`):

```nginx
location /api/ {
  proxy_pass http://127.0.0.1:5173;  # or :8000 if API is exposed directly
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_read_timeout 3600s;
  proxy_send_timeout 3600s;
}
```

### Order screenshot history

Amazon, Walmart, and Costco browser automation captures the first available order
screenshot and saves another only when the imported order information changes.
Layout changes, image changes, URLs, and barcode enrichment do not create versions.
On Orders, choose the camera button (**Screenshot history**) to browse dated
versions, see which information changed, or download a PNG.

Captures use the retailer's actual order details, with navigation, recommendations,
footers, and floating widgets excluded. The order number, purchase lines, and any
known shipping address/payment digits must be visible in the selected region.
If the page cannot be verified (including Costco API-only fallbacks), the capture
is skipped and logged without failing the import; the next check tries again.
Existing orders get their initial capture when automation next visits them.

Images live under `INVOICE_DIR/screenshots/` on the existing invoice volume;
include that volume when backing up or moving the application. Images attach to
orders when imports are applied. Abandoned staging files and orphan images older
than 24 hours are collected during subsequent captures. Saved versions are retained
until the order is deleted. The database migration adds `order_screenshots` and
must be applied in each deployment before using this feature.

## Project layout

```
order-management/
├── backend/
│   ├── app/
│   │   ├── main.py
│   │   ├── config.py
│   │   ├── database.py
│   │   ├── auth.py
│   │   ├── admin_bootstrap.py
│   │   ├── models/
│   │   ├── schemas/
│   │   ├── routers/
│   │   │   ├── auth.py
│   │   │   ├── admin.py
│   │   │   ├── users.py
│   │   │   ├── orders.py
│   │   │   ├── items.py
│   │   │   ├── buying_groups.py
│   │   │   ├── rewards.py
│   │   │   ├── payment_methods.py
│   │   │   ├── payments.py
│   │   │   ├── stores.py
│   │   │   ├── store_accounts.py
│   │   │   └── shipments.py
│   │   └── utils/
│   ├── alembic/
│   │   └── versions/
│   ├── requirements.txt
│   └── Dockerfile
├── frontend/
│   ├── src/
│   │   ├── api/
│   │   ├── components/
│   │   │   └── BrowserProfileControls.tsx
│   │   ├── contexts/
│   │   ├── pages/
│   │   │   ├── Orders.tsx
│   │   │   ├── OrderDetail.tsx
│   │   │   ├── ImportPreview.tsx
│   │   │   ├── ImportedOrders.tsx
│   │   │   ├── BuyingGroups.tsx
│   │   │   ├── Rewards.tsx
│   │   │   ├── PaymentMethods.tsx
│   │   │   ├── Payments.tsx
│   │   │   ├── Shipments.tsx
│   │   │   ├── Stores.tsx
│   │   │   ├── Login.tsx
│   │   │   ├── Profile.tsx
│   │   │   └── Admin.tsx
│   │   └── App.tsx
│   ├── package.json
│   ├── vite.config.ts
│   └── Dockerfile
├── package-tracking/
│   ├── app/main.py
│   ├── requirements.txt
│   └── Dockerfile
├── browser-extension/
│   ├── manifest.json
│   ├── popup/
│   └── stores/
├── docker-compose.yml
└── README.md
```

### BFMR order-number registration

BFMR groups have a separate **Auto-submit order numbers after import** setting,
off by default. When enabled in an environment that permits group submissions,
saved imports assigned to that BFMR group queue purchase registration immediately
after commit, independently of the tracking interval. Assigning an imported order
to BFMR later also queues it. Personal orders and canceled/returning units are excluded.

Amazon ASINs, Walmart product IDs, and Costco item numbers are retained from imports
and matched against the retailer identifiers in BFMR's My Tracker. Only a unique
active commitment with enough quantity is selected automatically. Shipment slices
are aggregated by product, and a commitment can be fulfilled across several orders.
Order numbers register purchases; this does not mark items as tracking-submitted.

On the **Orders** page, click **BFMR order number** beside a line item’s
tracking controls to preview live commitments and register selected products without
tracking numbers. Choose the products explicitly and allocate their remaining
quantities across commitments, then click **Submit order number**. This manual
flow works independently of automatic submission settings and scheduled jobs.
Opening or refreshing this dialog automatically links existing BFMR purchases when
the saved order number, product, and total quantity match. A single-product order
can also match by order number when product identifiers are missing and BFMR has
only one unambiguous product. If no match is found, select the product and its
existing BFMR purchase, then click **Link selected commitment**. This explicitly
confirms the purchase even if BFMR has a different order number. Linking records
confirmed registration locally without changing BFMR or marking tracking submitted,
and works with environment submissions disabled. Purchases already linked to
another product or order cannot be reused.
Development allows preview and local linking; remote writes require environment group
submissions to be enabled. Bundled software marked **No payment necessary**,
canceled, returning, and lost items are excluded. Uncertain submissions can be
reconciled in the same dialog without blindly sending another purchase.

Open **Order number review** on the BFMR buying-group card to inspect status,
refresh commitments, allocate quantities manually across commitments, or retry
reconciliation. Orders also link to this queue beside their buying-group selector.
Enabling the setting does not scan historical orders: use **Scan existing BFMR
orders** explicitly. Older imports without retained product IDs require manual
allocation unless re-imported with product identifiers.

Submission intents and resulting purchase IDs persist across restarts. Retries
reconcile My Tracker before another write; uncertain outcomes stay in review.
Retry intervals increase from one minute to at most fifteen minutes, with review
after five failed attempts. Registered quantity, product, order-number, or account
changes require review; automatic remote correction and cancellation are not supported.
Tracking uses the saved product/purchase allocations, including multiple products
sharing one retailer order or tracking number.

Migration 081 adds product metadata and the durable queue without enabling any
existing group. Verify an active reservation read-only before first enabling live
registration, since the initial account inspection contained only historical rows.

### Group submissions in development

The development Compose configuration sets `GROUP_SUBMISSIONS_ENABLED=false`.
Manual and scheduled group submissions are blocked by the backend, including
tracking and submission notes. Group lookups, authentication, receiving checks,
and store imports remain available. Restoring a production database cannot
change this environment setting. Existing submission schedules are ignored.

Buying groups have separate **Auto-submit tracking** and **Auto-check receiving**
settings and one shared whole-number interval in minutes per group (default: 360).
Each scheduled run submits first, then checks receiving, when each is enabled.
Receiving checks also run when submissions are disabled. Creating or
deleting a group, or changing an enabled setting or interval, rebuilds the run
times for all groups. Active groups start at evenly spaced times across the
shortest configured interval, then repeat at their own interval. Different
intervals can occasionally coincide in later cycles; group jobs run serially.
Next run times persist across restarts, and overdue jobs run once without replaying
missed intervals. Manual actions leave the automatic schedule unchanged.

Store browser profiles have independent **Full check** and **Check pending deliveries**
toggles. Full checks run once daily. Delivery checks run every configured number
of minutes (1–525600) and revisit orders through shipment until the retailer confirms
delivery for all outstanding items. Both check types are staggered across profiles, with their
next run times persisted across restarts. Saving schedule changes rebuilds the
stagger across store profiles. Busy profiles wait until ready; missed runs are
skipped when a check starts, and failures wait until the next scheduled run.
Migration 076 preserves the enabled checks and converts each store's old
unshipped cron cadence to minutes (falling back to 360 for invalid cron).

Migration 073 converts the old submit cron to a minute interval using the gap
between its next two runs. It enables receiving for groups whose automatic
submission was enabled, preserving the previous receiving-after-submit behavior.
Review intervals after migration for irregular cron
expressions such as specific weekdays or month days.

The production Compose override sets `GROUP_SUBMISSIONS_ENABLED=true`. Deployments
that do not use that override must explicitly set this variable on the backend
to allow submissions. No database migration is needed.

### Copy production data into development

In **Admin > Database**, choose **Export database** on production, then select that
JSON file and choose **Import database** in development. Confirm **Replace database**
to replace development data. After import, sign in with an administrator account
from the imported database. Deploy this version to production before exporting;
legacy JSON backups omitted tables and are not accepted for import.

Exports include every application table, receipt caches, users, password hashes,
and integration credentials. Keep export files private. Both environments must
have the same Alembic migration revision and table columns. Invoice PDFs and
browser session files live outside PostgreSQL and are not included or replaced.

Import is admin-only and requires `DATABASE_IMPORT_ENABLED=true`. Docker Compose
sets it for development; production defaults to disabled. Group submissions remain
controlled by the environment's `GROUP_SUBMISSIONS_ENABLED` setting. Import disables
buying-group, store-browser, and Monarch schedules; enable them manually if needed.

Imports accept JSON files up to 256 MiB, validate their structure before replacement,
and replace data in one PostgreSQL transaction. A failed import rolls back the
replacement. Before changing any rows, the app saves the current database under
`INVOICE_DIR/database-backups/before-import-*.json` on the persistent invoice volume.
To recover that file, use `docker compose cp backend:/data/invoices/database-backups/<filename> ./<filename>`
and select it in the import control. Import never removes database, invoice, or
browser profile volumes. Existing migrations are retained.

Development sets `SCHEDULED_JOBS_ENABLED=false` in Docker Compose. This environment
switch prevents the scheduler from starting and blocks scheduled store imports,
buying-group receiving/submission jobs, Monarch checks, and BFMR retries even when
the database has enabled or overdue schedules. Manual actions remain available
subject to their existing permissions and group-submission policy. The production
Compose override explicitly sets `SCHEDULED_JOBS_ENABLED=true`. The application
default is disabled; deployments outside Compose must opt in to scheduled jobs.
