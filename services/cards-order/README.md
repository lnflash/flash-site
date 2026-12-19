# eCash Card order service

Runs next to the static site and answers `getflash.io/api/cards/*` for the checkout at `/cards/` and the order page at `/cards/order/?id=...`. Node 20 or later, no npm dependencies. Orders are JSON files under `DATA_DIR`.

## Run it locally

```bash
cd services/cards-order
npm test                                   # price, parcel, webhook and step maths
PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core node scripts/e2e.mjs   # full browser run on local mocks
```

`scripts/e2e.mjs` starts the Shippo mock, the Flash mock, the service and a static server on ports 28701 to 28704 (`E2E_PORT` moves them), drives the pages in headless Chrome, and stops everything. Add `SHOTS=/some/dir` for screenshots. Set `FLASH_API_URL`, `FLASH_WALLET_ID` and optionally `FLASH_API_KEY` to make real invoices on the Flash TEST instance instead of the mock; payment is then simulated with the test-only admin route.

By hand: start `mock/shippo-mock.js` and `mock/flash-mock.js` (or real endpoints), then `node src/server.js` with the settings from `.env.example`, then `node scripts/dev-static.js` and open `http://127.0.0.1:8080/cards/`.

## Real test services

- `node scripts/smoke-real.mjs` makes real Shippo test-mode quotes for Jamaica, the US, Nigeria and Indonesia at 10, 50 and 200 cards, then one order with a real Flash TEST invoice, and stops before payment. `--label` also marks that order paid (test mode only), buys a Shippo test label and follows a Shippo test tracking number. It reads `~/.config/shippo/test_key` and pays invoices to the Flash TEST user named by `FLASH_PAYEE_USERNAME` or `FLASH_WALLET_ID` (one is required).
- `scripts/phone-demo.sh` runs the same setup for a phone: the service, a static server that blocks `/services/` and passes `/api/cards/` on, and a cloudflared quick tunnel. It prints only the `https://...trycloudflare.com/cards/` address. Ctrl-C stops it. Orders and logs stay in a temp folder; the admin token goes to `~/.local/state/flashcard-demo/` and is never printed. `NO_TUNNEL=1` runs it locally.
- `scripts/admin-label.sh` drives that demo: `list`, `show <id>`, `paid <id>` (test only), `label <id>` (Shippo test label), `manual <id> <carrier> <number>`, `track <id> SHIPPO_TRANSIT|SHIPPO_DELIVERED|...` (Shippo's test tracking numbers, read from the real API and placed between the label and now), `refresh <id>`.

What the real Shippo API needed that the first mock did not: USPS and UPS refuse an empty `address_to.zip`, also for countries without postcodes, so `00000` is sent there; international labels need `customs_declaration.eel_pfc` (`NOEEI_30_37_a` by default); DHL Express needs a phone number, so it is not offered; service names carry ® and ™, which are stripped. Flash leaves `satoshis` empty on USD invoices, so sats are read from the BOLT11 amount.

## Address fields

`scripts/build-address-data.mjs` fetches Google's open address metadata (libaddressinput, no key) once and writes the same JSON to `cards/address-data.json` (the page) and `src/address-data.json` (the service). For each country it holds which of town, region and postcode show and in what order, their names (Parish, Post town, PIN code, Eircode and so on), which are required, the postcode pattern and an example, and a region pick list where Google has one in Latin letters. Nothing calls Google at run time. Rerun the script to refresh it; a unit test checks the two copies match.

When the buyer presses Pay and `ADDRESS_VALIDATION` is on, `POST /api/cards/address-check` asks Shippo's v2 address check. A confident correction comes back as "Did you mean ...?" (use it or keep mine); "not found" shows Shippo's reason with "Use it anyway"; countries outside Shippo's list (Jamaica and Nigeria among them), low-confidence answers and failed calls let the order go on. The page asks only after the quote and sends its `quoteId`; the service checks only an address with a live quote, once per normalised address per quote, and caches answers an hour. In live it is a paid call, so `ADDRESS_CHECK_PER_IP_HOUR` (10) and `ADDRESS_CHECK_DAILY_CAP` (100, per UTC day, kept in `DATA_DIR/address-checks.json`) cap the Shippo calls; at a cap the check is skipped and the order goes on. Only the country, the result and counts are logged.

## Endpoints

| Method and path | What it does |
|---|---|
| `GET /api/cards/config` | Mode, card limits, countries and their address rules, and the card designs on sale: `designs` (each `{id, name, image, imageWebp?, priceCents, available}`) and `defaultDesign` (an id). `cardPriceCents` is the default design's price, kept for older pages |
| `POST /api/cards/quote` | `{cards, address, design?}`. `design` is a design id; left out, it is `defaultDesign`; one that is unknown or not on sale answers 400 with `fields.design`. The answer names the `design` (`{id, name}`) and carries its `cardPriceCents`. Before the address is complete: the fixed-table estimate. Complete: Shippo rates (cheapest and fastest, plus the buffer), or the fixed table when Shippo fails. Returns a `quoteId` held for 15 minutes |
| `GET /api/cards/address-suggest` | `?country=XX&q=...` (3 to 120 characters): up to 5 street suggestions for that country from Photon (OpenStreetMap data), mapped to the page's fields. Capped by `ADDRESS_SUGGEST_PER_IP_HOUR` and `ADDRESS_SUGGEST_DAILY_CAP`, cut off after `ADDRESS_SUGGEST_TIMEOUT_MS`; at a cap or on any failure the list is empty. The query is never logged |
| `POST /api/cards/address-check` | `{address, quoteId}`: `valid`, `suggest` (with `suggestion`), `invalid` (with `reasons`) or `skipped` |
| `POST /api/cards/orders` | `{quoteId, rateId, cards, address, organisation, email, design?}`. `design` as on the quote (400 with `fields.design`); it must be the design the quote was for, at the price the quote gave, or the answer is 409 and the page asks for a new quote. Rechecks the quote against the order, works out the total on the server, makes a Lightning invoice through Flash. The buyer has `INVOICE_EXPIRY_MIN` (15) minutes to pay the order; one invoice lives as long as Flash gives it, which is 60 seconds for a USD invoice |
| `GET /api/cards/orders/:id` | What the buyer's pages show, with `design` (`{id, name}`) and `totals.cardPriceCents` as they were when the order was placed. Checks Flash for payment while unpaid. No email or street address. `payment.expiresAt` is when the invoice on show runs out, `payment.payUntil` when the order does, and `payment.renewable` says a fresh invoice can be asked for |
| `POST /api/cards/orders/:id/invoice` | No body. When the order's invoice has expired at Flash and the order still has time, makes a fresh invoice for the same order and total and answers like the `GET`. An invoice that is still open, or paid, is left as it is. 8 a minute per order, 40 per address |
| `POST /api/cards/shippo/webhook` | Shippo `track_updated`. Checked by HMAC (`Shippo-Auth-Signature`) or a `?token=`, then the track is re-read from Shippo's API |
| `GET /api/cards/admin/orders` | Bearer `ADMIN_TOKEN` (32 characters or more in live). After 20 wrong tokens from one address, every admin call from it gets 429 for 15 minutes. Orders from the other mode are listed but every action on them answers 409. One line per order, newest first: status, organisation, cards, country, total, service, tracking number. No email or street |
| `GET /api/cards/admin/orders/:id` | The full order for packing, with the buyer's steps, the order page link and which buyer emails went. Every admin `POST` below answers with this too |
| `POST /api/cards/admin/orders/:id/label` | `{"mode":"api"}` buys the label in Shippo for the service the buyer paid for; if Shippo no longer offers it, the answer lists what it does offer and `"serviceToken"` picks one. After a purchase that timed out, a retry needs `"force": true` once the Shippo dashboard shows no label. `{"mode":"manual","carrier":"usps","trackingNumber":"..."}` records a label bought elsewhere and asks Shippo to track it |
| `POST /api/cards/admin/orders/:id/dropped-off` | The parcel was handed to the carrier: marks the step and sends the buyer the "on the way" email |
| `POST /api/cards/admin/orders/:id/email` | `{"kind":"paid"\|"shipped"\|"delivered"}` sends that buyer email again; "shipped" only once the parcel is dropped off, "delivered" only once the carrier says so |
| `POST /api/cards/admin/orders/:id/refresh-tracking`, `.../refresh-payment` | Pull from Shippo or Flash now |
| `POST /api/cards/admin/orders/:id/simulate-paid` | Test mode only |
| `POST /api/cards/admin/orders/:id/test-track` | Test mode only. `{"number":"SHIPPO_TRANSIT"}` follows a Shippo test tracking number |

A background sweep checks unpaid orders every 15 seconds, so a payment is recorded even if the buyer closes the page. An order our clock expired while Flash still called its invoice pending is checked once a minute for 24 hours, so a late payment is not lost. An invoice that was replaced is still the order's: the sweep asks Flash about each one for 10 minutes after it was replaced, a payment to any of them marks the order paid, and a second payment to the same order is written on the order and mailed to `ORDER_EMAIL_TO` once so it can be refunded. The order's last invoice gets the same 10 minutes after Flash expires it. An order gets a capped number of fresh invoices (22 for 15 minutes; about 15 are needed at one a minute) and none once its time to pay is up. Each paid order sends one email to `ORDER_EMAIL_TO` with the full address for packing. The buyer gets three, built in `src/emails.js`: paid (cards, shipping, total), on the way (carrier and tracking number, sent when the admin marks the parcel dropped off or the carrier first scans it, whichever comes first) and delivered. Each goes once; a failure is kept on the order and the admin page can send it again. They are plain text plus simple HTML with no images, and the order page link is their only link. Replies go to `ORDER_EMAIL_REPLY_TO`. The `outbox` transport writes `.eml` files to `DATA_DIR/outbox` and sends nothing; `mailgun` sends, with Mailgun's open and click tracking off.

Paid-order alert (optional): with `DISCORD_WEBHOOK_URL_FILE` naming a file that holds one Discord webhook address (`https://discord.com/api/webhooks/...` or `https://discordapp.com/api/webhooks/...`), each order that becomes paid posts one line to that channel, from the same point that writes the order email, so once per order (late and simulated payments too). It carries only `[TEST] ` in test mode, "eCash Card order paid", the order id, the card count, the country, the shipping service and the total in US dollars: no name, email, organisation or street. It is plain text with `allowed_mentions` empty, so it can ping nobody. 3 second timeout, at most one retry (none after a timeout), never awaited, and any failure only logs `paid alert failed` with the order id: the order, the buyer's page and the emails are never affected. A bad address stops a live start. In test mode a valid address posts the alert with a `[TEST] ` prefix, and a bad address is ignored with one start-up line. The address is never logged and never appears in an error or the config; the start-up line says `paidAlerts: on` or `off`. Built in `src/alert.js`.

## Card designs

The designs on sale and their prices live in one file, `designs.json` (or the file `DESIGNS_FILE` names). The page and the Flash app read them from `GET /api/cards/config`, so a new design needs no app release.

```json
{
  "defaultDesign": "hummingbird",
  "designs": [
    { "id": "hummingbird", "name": "Hummingbird", "image": "/assets/merchants/flash-pos-v1/cards/flash-card.jpg", "imageWebp": "/assets/merchants/flash-pos-v1/cards/flash-card.webp", "priceCents": 1000, "available": true }
  ]
}
```

- `id`: 1 to 40 of `a-z`, `0-9` and `-`, unique. It is written on every order, so never reuse an id for different artwork; to retire a design set `available` to `false` and leave it in the file.
- `name`: what buyers, the emails and the admin page call it, up to 60 characters.
- `image`: a `.jpg` on this site under `/assets/`. `imageWebp` (optional): the same picture as `.webp`.
- `priceCents`: the price of one card in US cents, a whole number from 100 to 100000. `1000` is $10.00.
- `available`: `true` or `false`. The default design must be available.

The file is checked when the service starts and it refuses to start on any fault (a duplicate or malformed id, a missing or unavailable default, a picture outside `/assets/`, a price that is not a whole number of cents in range, an unknown key), naming it in the log. `kill -HUP` makes the running service read the file again: a good file takes effect at once and the log says `designs reloaded`; a bad one is reported (`designs NOT reloaded`) and the earlier designs stay.

The price of a card comes only from this file. Nothing the page sends can set it. A quote fixes the design and its price; an order must name the same design, and if the file's price changed since the quote the order is refused and the page fetches a new quote. An order keeps the design, name and price it was placed with: fresh invoices, emails and the order page never follow later changes to the file. Orders placed before designs existed are the first design, Hummingbird, whatever the default is later, and keep the price written on them.

`CARD_PRICE_USD` is no longer read. If it is still set and differs from the default design's price, the service refuses to start (and refuses a reload), so remove it from the env file. To add a design on the server, see DEPLOY.md, section 7a.

## Admin page

`/cards/admin/` (not linked from the site, `noindex`) is the owner's phone view. Sign in once with `ADMIN_TOKEN`; it stays in the tab's session storage. The list shows every order newest first with a status chip and filters (to pack, label bought, on the way, delivered, problem, unpaid) and a search. An order shows what to pack, the ship-to address (copy button), what was paid, and the actions: buy the label in Shippo (two taps; if the paid service is gone it lists what Shippo offers; after an unclear purchase it asks you to check Shippo first), open the label PDF, print a packing slip, record a tracking number bought elsewhere, mark dropped off, refresh tracking, and see or resend the buyer emails. In test mode it shows a TEST badge and buttons to mark an order paid and to walk Shippo's test tracking numbers.

## Deploy

[DEPLOY.md](DEPLOY.md) is the release runbook for the getflash.io droplet. Files in `deploy/` are drafts, not installed anywhere: a Caddy snippet for the getflash.io site block (it also blocks `/services/*` from the static root), a compose service and a systemd unit. Keep `DATA_DIR` and the env file outside the web root. `MODE=live` refuses to start while the price, ship-from address, keys or webhook check are still placeholders.
