# Flashcard order service

Runs next to the static site and answers `getflash.io/api/cards/*` for the checkout at `/cards/` and the order page at `/cards/order/?id=...`. Node 20 or later, no npm dependencies. Orders are JSON files under `DATA_DIR`.

## Run it locally

```bash
cd services/cards-order
npm test                                   # price, parcel, webhook and step maths
PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core node scripts/e2e.mjs   # full browser run on local mocks
```

`scripts/e2e.mjs` starts the Shippo mock, the Flash mock, the service and a static server on ports 28701 to 28704 (`E2E_PORT` moves them), drives the pages in headless Chrome, and stops everything. Add `SHOTS=/some/dir` for screenshots. Set `FLASH_API_URL`, `FLASH_WALLET_ID` and optionally `FLASH_API_KEY` to make real invoices on the Flash TEST instance instead of the mock; payment is then simulated with the test-only admin route.

By hand: start `mock/shippo-mock.js` and `mock/flash-mock.js` (or real endpoints), then `node src/server.js` with the settings from `.env.example`, then `node scripts/dev-static.js` and open `http://127.0.0.1:8080/cards/`.

## Endpoints

| Method and path | What it does |
|---|---|
| `GET /api/cards/config` | Mode, price per card, card limits, countries and their address rules |
| `POST /api/cards/quote` | `{cards, address}`. Before the address is complete: the fixed-table estimate. Complete: Shippo rates (cheapest and fastest, plus the buffer), or the fixed table when Shippo fails. Returns a `quoteId` held for 15 minutes |
| `POST /api/cards/orders` | `{quoteId, rateId, cards, address, organisation, email}`. Rechecks the quote against the order, works out the total on the server, makes a Lightning invoice through Flash (15 minutes) |
| `GET /api/cards/orders/:id` | What the buyer's pages show. Checks Flash for payment while unpaid. No email or street address |
| `POST /api/cards/shippo/webhook` | Shippo `track_updated`. Checked by HMAC (`Shippo-Auth-Signature`) or a `?token=`, then the track is re-read from Shippo's API |
| `GET /api/cards/admin/orders`, `GET /api/cards/admin/orders/:id` | Bearer `ADMIN_TOKEN`. Full orders, for packing |
| `POST /api/cards/admin/orders/:id/label` | `{"mode":"api"}` buys the label in Shippo for the service the buyer paid for; if Shippo no longer offers it, the answer lists what it does offer and `"serviceToken"` picks one. After a purchase that timed out, a retry needs `"force": true` once the Shippo dashboard shows no label. `{"mode":"manual","carrier":"usps","trackingNumber":"..."}` records a label bought elsewhere and asks Shippo to track it |
| `POST /api/cards/admin/orders/:id/refresh-tracking`, `.../refresh-payment` | Pull from Shippo or Flash now |
| `POST /api/cards/admin/orders/:id/simulate-paid` | Test mode only |

A background sweep checks unpaid orders every 15 seconds, so a payment is recorded even if the buyer closes the page. An order our clock expired while Flash still called its invoice pending is checked once a minute for 24 hours, so a late payment is not lost. Each paid order sends one email to `ORDER_EMAIL_TO` through the mail transport (`outbox` writes `.eml` files and sends nothing).

## Deploy

Files in `deploy/` are drafts, not installed anywhere: a Caddy snippet for the getflash.io site block (it also blocks `/services/*` from the static root), a compose service and a systemd unit. Keep `DATA_DIR` and the env file outside the web root. `MODE=live` refuses to start while the price, ship-from address, keys or webhook check are still placeholders.
