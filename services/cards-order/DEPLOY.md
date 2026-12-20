# Release runbook: eCash Card order service on the getflash.io droplet

The order service runs next to the static site on the droplet that serves getflash.io. The site stays as it is: static files rsynced into `/opt/stack/getflash.io`, served by Caddy in Docker under `/opt/stack`. The service runs as one more container in that compose stack, and Caddy passes `/api/cards/*` to it.

Nothing here has been run yet. Each step says what to check before you go on. `$DROPLET` is the droplet's SSH address (root). Commands marked "Mac" run in your checkout of this repo; the rest run on the droplet.

## What lives where

| What | Where on the droplet | Notes |
|---|---|---|
| Site (static) | `/opt/stack/getflash.io` | As today. Shipped without `services/`. |
| Service code | `/opt/stack/cards-order/app` | `services/cards-order` from the repo, read-only in the container |
| Settings and keys | `/opt/stack/cards-order/cards-order.env` | chmod 600. Never in any repo. |
| Orders and outbox | `/opt/stack/cards-order/data` | Owned by uid 1000, chmod 700. Holds names, addresses and emails. |
| Backups | `/root/backups/cards-order/daily/` | Daily archives of the data folder, chmod 600, kept 30 days (section 6) |

`/opt/stack` is itself a git repo. Keep the new folder out of it: `echo cards-order/ >> /opt/stack/.git/info/exclude`, then `git -C /opt/stack status` must not list it.

## 1. First install (test mode)

Install in `MODE=test` first. Test mode uses the Shippo test key, the Flash TEST instance and the outbox, so nothing is charged or sent.

1. Mac, ship the service code from a clean tree:

   ```bash
   C=$(git rev-parse --short HEAD)
   rm -rf /tmp/cards-order-$C && mkdir -p /tmp/cards-order-$C
   git archive "$C" services/cards-order | tar -x -C /tmp/cards-order-$C --strip-components=2
   ssh $DROPLET 'mkdir -p /opt/stack/cards-order/{app,data} /root/backups/cards-order && chown 1000:1000 /opt/stack/cards-order/data && chmod 700 /opt/stack/cards-order/data'
   rsync -a --checksum --delete --exclude '.env' --exclude 'data/' /tmp/cards-order-$C/ $DROPLET:/opt/stack/cards-order/app/
   ```

2. Droplet, write the env file from `.env.example`:

   ```bash
   install -m 600 /opt/stack/cards-order/app/.env.example /opt/stack/cards-order/cards-order.env
   ```

   Then edit it. Set at least: `MODE=test`, `PUBLIC_BASE_URL=https://getflash.io`, `TRUST_PROXY=1`, `ADMIN_TOKEN` (make one with `openssl rand -hex 32`), `SHIPPO_API_KEY` (the test key), `SHIPPO_WEBHOOK_TOKEN` (`openssl rand -hex 24`), `FLASH_API_URL=https://api.test.flashapp.me/graphql` and `FLASH_PAYEE_USERNAME` or `FLASH_WALLET_ID`, `MAIL_TRANSPORT=outbox`. Leave `HOST`, `PORT` and `DATA_DIR` to the compose file. `TRUST_PROXY=1` matters: the per-address limits, including the lockout after 20 wrong admin tokens, read the address Caddy puts in `X-Forwarded-For`. Without it every visitor looks like Caddy, and anyone could lock you out of the admin page for 15 minutes. The live guard refuses an `ADMIN_TOKEN` shorter than 32 characters. Keep a copy of the admin token in your password manager; it is the only way into `/cards/admin/`.

3. Droplet, add the service to the stack. Merge `app/deploy/compose.cards-order.yml` into `/opt/stack/docker-compose.yml` (or start it with a second `-f`). If the stack's services use a named network, put `cards-order` on the same one as `caddy`. Do not publish a port: Caddy reaches it on the compose network.

   ```bash
   cd /opt/stack && cp docker-compose.yml docker-compose.yml.bak.pre-cards
   docker compose up -d cards-order
   docker compose logs --tail 20 cards-order     # one line "cards-order listening", mode test
   ```

   The service refuses to start on a bad setting and says which one in that log.

4. Droplet, the Caddy block. Back up first: `cp /opt/stack/caddy/Caddyfile /opt/stack/caddy/Caddyfile.bak.pre-cards`. Paste `app/deploy/Caddyfile.snippet` inside the getflash.io site block. It does three things: passes `/api/cards/*` to `cards-order:8787` with the client address in `X-Forwarded-For`, answers 404 for `/services/*`, and keeps the path unchanged. Add these lines in the same block for the admin page. The last two stop another site from framing it:

   ```
   header /cards/admin/* X-Robots-Tag "noindex, nofollow"
   header /cards/admin/* Cache-Control "no-store"
   header /cards/admin/* X-Frame-Options "DENY"
   header /cards/admin/* Content-Security-Policy "frame-ancestors 'none'"
   ```

   The `header` line replaces any `Content-Security-Policy` the block already sends for those paths; if there is one, copy it into that line and add `frame-ancestors 'none'` to it. If the block sets a `Content-Security-Policy`, it must allow `connect-src 'self'` (the checkout and the admin page call `/api/cards/`) and Google Fonts, which the site already loads. Neither page uses inline scripts.

   Check, then reload:

   ```bash
   docker exec caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
   docker exec caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
   ```

   Use the path where the caddy container mounts the Caddyfile if it is not `/etc/caddy/Caddyfile`.

5. Mac, ship the site pages (`cards/`, `cards/order/`, `cards/admin/`) the usual way, with `services/` left out of the web root:

   ```bash
   ssh $DROPLET 'tar czf /root/getflash.io.backup-$(date +%Y%m%d-%H%M).tar.gz -C /opt/stack getflash.io'
   rm -rf /tmp/site && mkdir /tmp/site && git archive "$C" | tar -x -C /tmp/site
   rsync -a --checksum --delete --itemize-changes \
     --exclude '.git/' --exclude '.github/' --exclude '.gitleaks.toml' --exclude 'services/' \
     /tmp/site/ $DROPLET:/opt/stack/getflash.io/ > /tmp/site-rsync.log
   ```

   Never pipe rsync through `head`; read the log. Run the same rsync once more and check it lists nothing. `--exclude 'services/'` also deletes nothing there, because excluded paths are left alone by `--delete`; if an earlier deploy did copy `services/` into the web root, remove it by hand: `rm -rf /opt/stack/getflash.io/services`.

   When a later release changes `cards/checkout.js`, `cards/checkout.css`, `cards/order/order.js` or the files in `cards/admin/`, bump the `?v=` token in the HTML that links them. Those files are cached for 30 days.

6. Smoke test, below. Then a test order from your phone: pay is simulated on the admin page (Test: mark paid), the label is a Shippo test label, and the three buyer emails land in `/opt/stack/cards-order/data/outbox` as `.eml` files.

## 2. Smoke test

Run after every install or update.

```bash
curl -s https://getflash.io/api/cards/health                       # {"ok":true,"mode":"test"} (or "live")
curl -s https://getflash.io/api/cards/config | head -c 200; echo   # mode, price, card limits
curl -s -o /dev/null -w '%{http_code}\n' https://getflash.io/api/cards/admin/orders                    # 401
curl -s -o /dev/null -w '%{http_code}\n' https://getflash.io/services/cards-order/README.md            # 404
curl -s -o /dev/null -w '%{http_code}\n' https://getflash.io/services/cards-order/.env.example         # 404
curl -sI https://getflash.io/cards/admin/ | grep -i 'x-robots-tag\|x-frame-options'                  # noindex, nofollow and DENY
curl -s -X POST https://getflash.io/api/cards/quote -H 'Content-Type: application/json' \
  -d '{"cards":10,"address":{"country":"US","name":"Test","street1":"1600 Amphitheatre Pkwy","city":"Mountain View","state":"CA","zip":"94043"}}' | head -c 300; echo
```

The quote must show `"source":"live"` with one or two rates. `"source":"table"` means Shippo did not answer; read the service log. Then, on your phone: `/cards/` shows the right price and live shipping, and `/cards/admin/` signs in with the admin token and lists orders.

## 3. Shippo tracking webhook

Without it, tracking moves only when you press "Refresh tracking" on the admin page. With it, Shippo tells the service when a parcel moves, and the buyer's page and emails follow on their own.

1. In the Shippo dashboard, open the webhook settings for the API and add one webhook:
   - Event: `track_updated`
   - URL: `https://getflash.io/api/cards/shippo/webhook?token=<SHIPPO_WEBHOOK_TOKEN>`
   - Mode: test first, then a second one for live with the live service's token.
2. Send Shippo's sample event from that page. The service log shows `webhook refused` for a wrong token. A right token with an unknown tracking number answers 200 `ignored`.
3. Optional, the HMAC check: Shippo can sign each webhook. Put its secret in `SHIPPO_WEBHOOK_HMAC_SECRET` and restart. When that secret is set, it wins over the token. The header format this code expects (`Shippo-Auth-Signature: t=...,v1=...` over `t.body`) has only been tested against our own mock, so send a sample event and look for 200 before you rely on it. If it answers 401, remove the secret and keep the token.

The token sits in the webhook URL, so it also lands in any access log Caddy keeps for the site. If the site block has a `log` directive, either keep that log private on the droplet or use the HMAC check and drop the token.

The service never trusts the webhook body: it reads the parcel's track from Shippo's API before it changes an order.

## 4. Mail

Test mode writes every email to `data/outbox` and sends nothing. Live mode sends through SendGrid, the way Flash already sends its invite emails from `noreply@getflash.io`. The service calls SendGrid's v3 HTTP API directly (`POST /v3/mail/send`), so there is no extra package.

1. In SendGrid, make an API key with Mail Send access only. Check that getflash.io is an authenticated sender domain there (Flash's own mail uses it).
2. On the droplet, put the key in a file the container user (uid 1000) can read and nobody else: `install -m 400 -o 1000 -g 1000 /dev/null /opt/stack/cards-order/sendgrid_key`, then open it in an editor and paste the key (not `echo`, which leaves it in the shell history). Mount it read-only into the container by adding `- /opt/stack/cards-order/sendgrid_key:/run/secrets/sendgrid_key:ro` under the service's `volumes`. Do the same for the Shippo live key (`shippo_live_key`). Keep both files out of `/opt/stack`'s git (the `cards-order/` exclude already covers them).
3. In the env file: `MAIL_TRANSPORT=sendgrid`, `SENDGRID_API_KEY_FILE=/run/secrets/sendgrid_key`, `MAIL_FROM=eCash Card <noreply@getflash.io>`, `ORDER_EMAIL_REPLY_TO=card@getflash.io`. The service refuses to start with `sendgrid` and no readable key file, in either mode.
4. Every message turns SendGrid's click, open and subscription tracking off, whatever the account defaults say, so links stay as written and no pixel is added.

Mailgun stays as an alternative: `MAIL_TRANSPORT=mailgun`, `MAILGUN_DOMAIN=mg.getflash.io`, `MAILGUN_API_KEY_FILE=...`, and a `MAIL_FROM` on that domain (for example `eCash Card <orders@mg.getflash.io>`). Use `MAILGUN_API_URL=https://api.eu.mailgun.net` only if the domain is in Mailgun's EU region.

Emails that go out, all with Reply-To `card@getflash.io`: one to `ORDER_EMAIL_TO` (card@getflash.io) for each paid order, with the full address for packing; and three to the buyer: paid, on the way (when you press "Mark dropped off" or the carrier first scans the parcel, whichever is first), delivered. A failed email is kept on the order; the admin page shows it with a Retry button.

## 5. Going live

Switch only after a test order has gone through on the droplet from pay to delivered.

The live guard refuses to start, and lists what is missing, unless all of these hold:

- `PUBLIC_BASE_URL` is https, and `FLASH_API_URL` is the Flash PROD API (`https://api.flashapp.me/graphql`): the TEST instance, a mock or any other host is refused
- `DATA_DIR` is set explicitly (the compose file sets `/data`)
- `SHIPPO_API_KEY` is a live key (not `shippo_test_...`)
- `FLASH_PAYEE_USERNAME` (or `FLASH_WALLET_ID`, never both: an id left over from test would win) names who takes payment. No `FLASH_API_KEY` is needed: as in test, the service looks up that user's default USD wallet and makes an on-behalf-of-recipient USD invoice
- `ADMIN_TOKEN` is set, 32 characters or more
- `SHIPPO_WEBHOOK_HMAC_SECRET` or `SHIPPO_WEBHOOK_TOKEN` is set
- The prices in `designs.json` are the real ones and `CARD_PRICE_IS_PLACEHOLDER=0`. `CARD_PRICE_USD` is no longer read: remove it from the env file (the service refuses to start if it is set and differs from the default design's price). The page and every email read the price from the service; nothing on them names a price
- `SHIP_FROM_STREET1`, `_CITY`, `_STATE`, `_ZIP` and `_PHONE` are set explicitly, are not Shippo's San Francisco example or a 555-01xx phone, and `SHIP_FROM_IS_PLACEHOLDER=0`. The ship-from address goes on labels only; buyer pages and buyer emails never show it
- `MAIL_TRANSPORT=sendgrid` with a readable `SENDGRID_API_KEY_FILE` holding an `SG.` key (or `mailgun` with its domain and key)
- `SHIPPO_API_URL`, `SENDGRID_API_URL` and `MAILGUN_API_URL` are unset or the real https services (`api.goshippo.com`, `api.sendgrid.com` or `api.eu.sendgrid.com`, `api.mailgun.net` or `api.eu.mailgun.net`), so a mock URL left from testing cannot take a live key; `ORDER_EMAIL_TO` and `ORDER_EMAIL_REPLY_TO` are addresses
- `ADDRESS_SUGGEST_URL` is unset or https (not `mock`)
- `DISCORD_WEBHOOK_URL_FILE` is unset, or names a file holding one `https://discord.com/api/webhooks/` address: any other address stops the start

Test mode in turn refuses a live Shippo key and the production Flash API, so a test install can never take real money or buy real postage. In live, "Test: mark paid" and the test tracking buttons are gone and their routes answer 403.

Also decide before the switch: `CUSTOMS_*` (description, HS code, value per card, signer) and `SHIPPING_BUFFER_PCT`. A Shippo live key also needs a payment card on the Shippo account for postage.

### Address check in live

`ADDRESS_VALIDATION=on` turns on Shippo's address check, a paid call. What stops abuse:

- The page asks only when the buyer confirms a valid address in the address sheet (Done), after a fresh quote for it, and asks again only if the address changes; the service checks only an address that has a live quote (so every check also cost the caller a quote, 40 a minute per IP).
- One Shippo call per normalised address (case, accents, spacing and punctuation folded, name left out) per quote; answers are cached an hour by that address, so the same address asked again costs nothing.
- 20 checks a minute per IP (429 past that).
- `ADDRESS_CHECK_PER_IP_HOUR` (default 10): Shippo calls per IP per hour.
- `ADDRESS_CHECK_DAILY_CAP` (default 100): Shippo calls per UTC day for the whole service. The count is kept in `DATA_DIR/address-checks.json`, so a restart does not reset it.

At any cap the check is skipped and the order goes on; a buyer is never blocked. The log line `address check daily cap reached` (or `hourly cap reached for one IP`) carries only the count and the cap, never an IP or an address, and each `address checked` line carries `today`, the day's count so far.

### Paid-order alert

Optional: one Discord message on your phone for each paid order.

1. In the Discord channel's settings: Integrations, Webhooks, New Webhook, Copy Webhook URL. Anyone holding that address can post to the channel, so treat it as a key.
2. Droplet: put it in a chmod 600 file the service can read, the same way as the SendGrid key file, and set `DISCORD_WEBHOOK_URL_FILE` to that file's path as the service sees it.
3. Restart and read the start-up line: it must say `paidAlerts: on`. In test mode, mark a test order paid on the admin page: the channel gets `[TEST] eCash Card order paid: <id>, <n> cards to <country>, <service>, <total> total`.

The message holds only the order id, card count, country, shipping service and total; never the buyer's name, email, organisation or address, and it can ping nobody. A slow or failing webhook never changes the order, the buyer's page or the emails; it logs `paid alert failed` with the order id. A bad address stops a live start. In test mode a valid address posts the alert with a `[TEST] ` prefix, and a bad address is ignored with one start-up line. Empty the setting to turn alerts off.

### The env file for live

Every live setting by name. Values in angle brackets are placeholders; the real ones live only in the droplet's env file and key files.

```bash
# /opt/stack/cards-order/cards-order.env  (chmod 600, never in any repo). Placeholders only below.
MODE=live
TRUST_PROXY=1
PUBLIC_BASE_URL=https://getflash.io
ADMIN_TOKEN=<openssl rand -hex 32>
# HOST, PORT and DATA_DIR come from the compose file (DATA_DIR=/data)

CARD_PRICE_IS_PLACEHOLDER=0     # prices come from app/designs.json
MAX_CARDS=200
SHIPPING_BUFFER_PCT=10
INVOICE_EXPIRY_MIN=15

SHIP_FROM_NAME=<name on the label>
SHIP_FROM_COMPANY=<company on the label>
SHIP_FROM_STREET1=<street>
SHIP_FROM_STREET2=<optional>
SHIP_FROM_CITY=<city>
SHIP_FROM_STATE=<two-letter state>
SHIP_FROM_ZIP=<ZIP>
SHIP_FROM_PHONE=<phone the carrier can call>
SHIP_FROM_EMAIL=<email for the carrier>
SHIP_FROM_IS_PLACEHOLDER=0

CUSTOMS_DESCRIPTION=<what is in the parcel>
CUSTOMS_HS_CODE=<HS code>
CUSTOMS_VALUE_PER_CARD_USD=<declared value per card>
CUSTOMS_SIGNER=<name>
CUSTOMS_EEL_PFC=NOEEI_30_37_a

ADDRESS_VALIDATION=on
ADDRESS_CHECK_PER_IP_HOUR=10
ADDRESS_CHECK_DAILY_CAP=100

# Suggestions while typing the street (the defaults; the URL must be https in live)
ADDRESS_SUGGEST_URL=https://photon.komoot.io/api/
ADDRESS_SUGGEST_PER_IP_HOUR=60
ADDRESS_SUGGEST_DAILY_CAP=3000
ADDRESS_SUGGEST_TIMEOUT_MS=2500

SHIPPO_API_KEY_FILE=/run/secrets/shippo_live_key   # or SHIPPO_API_KEY=<shippo_live_...>
SHIPPO_WEBHOOK_TOKEN=<openssl rand -hex 24>          # or SHIPPO_WEBHOOK_HMAC_SECRET=<from Shippo>

FLASH_API_URL=https://api.flashapp.me/graphql
FLASH_PAYEE_USERNAME=<Flash username that takes payment>
# FLASH_API_KEY and FLASH_WALLET_ID stay empty for the on-behalf-of-recipient invoice

MAIL_TRANSPORT=sendgrid
SENDGRID_API_KEY_FILE=/run/secrets/sendgrid_key
MAIL_FROM=eCash Card <noreply@getflash.io>
ORDER_EMAIL_REPLY_TO=card@getflash.io
ORDER_EMAIL_TO=card@getflash.io

DISCORD_WEBHOOK_URL_FILE=/run/secrets/discord_webhook   # optional: paid-order alert (see above)
```

Steps:

1. Back up the data folder (section 6) and the env file: `cp cards-order.env cards-order.env.bak.test`.
2. Edit the env file to match the example above, and put the Shippo and SendGrid keys in their files. Change the webhook token to a new one and add the live webhook in Shippo with it.
3. `docker compose up -d cards-order`, then read the log: it must say `mode: live`. If it lists missing settings, fix them and start again.
4. Smoke test (section 2). The admin page shows no TEST badge.
5. Test orders made before the switch stay in the list with a TEST tag. The service refuses to buy a label for them in live mode.
6. First live order: order a few cards to yourself and pay. Check the card@getflash.io email and the buyer's paid email: from `noreply@getflash.io`, Reply-To `card@getflash.io`, and the order link is the plain getflash.io address, not a SendGrid tracking link. Buy the label only if you mean to ship it; postage is charged when you press "Buy label in Shippo".

## 6. Backups

`deploy/backup-orders.sh` copies the data folder (orders, outbox, address-check count) once a day to `/root/backups/cards-order/daily/orders-YYYYMMDD-HHMM.tgz`. Archives are readable by root only and kept 30 days; older ones in that folder are deleted, nothing else. The service keeps running while it copies. The script prints one line (file name, file count, size), never order content, and exits non-zero with a one-line message if the data folder is missing or the archive is empty. It replaces the earlier `/etc/cron.daily/cards-order-backup`: if that file exists, `rm /etc/cron.daily/cards-order-backup`.

Install, as root on the droplet (the script arrives with the service code in `app/deploy/`):

```bash
mkdir -p /root/backups/cards-order/daily && chmod 700 /root/backups/cards-order
sh /opt/stack/cards-order/app/deploy/backup-orders.sh && ls -l /root/backups/cards-order/daily
crontab -e   # add the line below
```

```cron
17 3 * * * sh /opt/stack/cards-order/app/deploy/backup-orders.sh >> /root/backups/cards-order/backup-orders.log 2>&1
```

That runs daily at 03:17 server time and appends its line to `/root/backups/cards-order/backup-orders.log`. `CARDS_ORDER_DATA` and `CARDS_ORDER_BACKUPS` override the two folders.

This copy sits on the same server as the orders. It guards against a mistake or a bad deploy, not against losing the server. Copy the archives off the droplet too, for example weekly: `scp $DROPLET:/root/backups/cards-order/daily/orders-*.tgz` to an encrypted folder on your Mac. They hold buyers' names and addresses, so keep them off any shared drive. The env file and key files are not in them: keep your own copy of those (`cp cards-order.env cards-order.env.bak`).

List what an archive holds (file names only):

```bash
tar -tzf /root/backups/cards-order/daily/orders-20261216-0317.tgz
```

Put one order file back (the service can stay up; the rename swaps the file in one step):

```bash
A=/root/backups/cards-order/daily/orders-20261216-0317.tgz   # the archive to restore from
ID=<order id>
D=/opt/stack/cards-order/data/orders
R=$(mktemp -d) && tar -xzf "$A" -C "$R" "data/orders/$ID.json"
install -o 1000 -g 1000 -m 600 "$R/data/orders/$ID.json" "$D/.$ID.restore" && mv "$D/.$ID.restore" "$D/$ID.json"
rm -rf "$R"
```

Whole folder: `docker compose stop cards-order`, move the current `data` aside, `tar -xzf` the archive into `/opt/stack/cards-order`, `chown -R 1000:1000 data && chmod 700 data`, then `docker compose up -d cards-order`.

## 7. Updating

1. Mac: step 1 of the install with the new commit. Keep the previous code: on the droplet, `cp -a /opt/stack/cards-order/app /opt/stack/cards-order/app.prev` before the rsync.
2. Droplet: `docker compose restart cards-order` and read the log.
3. Mac: ship the site pages (install step 5) if `cards/` changed, with bumped `?v=` tokens.
4. Smoke test.

## 7a. Adding or changing a card design

No app release and no change to the page: the page and the Flash app read the designs from the service. The catalog is `services/cards-order/designs.json` in this repo (README, "Card designs").

1. Mac: add the artwork under `assets/` (a `.jpg`, and the same picture as `.webp` if you have it), then add the design to `designs.json`, or change a price or `available`. Check the file before it goes anywhere:

   ```bash
   cd services/cards-order && node -e "import('./src/designs.js').then(m => console.log(m.loadCatalog('designs.json').designs))"
   npm test
   ```

   Commit both.
2. Mac: ship the site so the artwork is live first (install step 5). Check the picture opens: `curl -s -o /dev/null -w '%{http_code}\n' https://getflash.io/assets/<path>.jpg` must print 200.
3. Mac: ship the service code (install step 1; it carries `designs.json`).
4. Droplet: `cd /opt/stack && docker compose kill -s HUP cards-order`, then `docker compose logs --tail 5 cards-order`. It must say `designs reloaded` and list every design with its price in cents. `designs NOT reloaded` means the file has a fault, named on that line; the earlier designs are still on sale. If step 3 also brought new code, `docker compose restart cards-order` instead and read the start line, which lists the designs too.
5. Check what buyers get: `curl -s https://getflash.io/api/cards/config | head -c 600` shows `designs` and `defaultDesign`.

A price change applies to new quotes at once. A buyer who was shown the old price and presses Pay is asked to look at the new one; nobody is charged a price they did not see. A page that was already open keeps the designs it loaded until it is reloaded. Orders already placed keep their design and price. To take a design off sale set `"available": false`; do not delete it or reuse its id.

## 8. Rollback

- Service: `rm -rf /opt/stack/cards-order/app && mv /opt/stack/cards-order/app.prev /opt/stack/cards-order/app && docker compose restart cards-order`. Orders on disk keep working: new fields are only added, never renamed.
- Settings: restore the env file backup and restart.
- Rolling the service back to code from before the card designs (before `designs.json` existed): that code reads the price from `CARD_PRICE_USD` and, in live, refuses to start without it. Put `CARD_PRICE_USD=<the default design's price, e.g. 10>` back in the env file first. In test mode the old code would otherwise quietly charge its $5.00 placeholder.
- Pages: rsync the previous commit's `cards/` the same way (install step 5 with the old commit), or untar the site backup taken in step 5.
- Turn the checkout off fast: `docker compose stop cards-order`. The checkout then shows an error on quote and nobody can pay. Unpaid invoices simply expire. Paid orders stay on disk; start the service again to work through them.
- Caddy: `cp Caddyfile.bak.pre-cards Caddyfile` and reload. `/api/cards/` then falls through to the static site and answers 404.

## Without Docker (systemd)

`deploy/cards-order.service` runs the same code with the host's Node 20 or later: code in `/opt/cards-order`, env file `/etc/cards-order.env` (chmod 600), data in `/var/lib/cards-order`. Caddy in Docker then reaches it at `host.docker.internal:8787`, which needs `extra_hosts: ["host.docker.internal:host-gateway"]` on the caddy service and `HOST=0.0.0.0` with a firewall rule that keeps port 8787 closed to the internet. The compose route above avoids both, so prefer it.
