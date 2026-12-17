#!/bin/bash
# Phone demo of the eCash Card checkout, in test mode against the real test services:
# Shippo test mode (~/.config/shippo/test_key) and Flash TEST (invoices paid to FLASH_PAYEE_USERNAME).
#
# Starts the order service and a small static server (the repo root, /services/ blocked, /api/cards/
# passed to the service, as the Caddy block does), then a cloudflared quick tunnel to the static server,
# and prints only the https://...trycloudflare.com URL. Ctrl-C or SIGTERM stops everything.
#
# Orders live in a temp folder outside the repo. The admin token is random and is written, not printed,
# to $STATE_DIR (default ~/.local/state/flashcard-demo) for scripts/admin-label.sh.
#
# Settings (all optional): SITE_PORT (8090), API_PORT (8797), FLASH_PAYEE_USERNAME (required),
# CARD_PRICE_USD (5.00, placeholder), STATE_DIR, NO_TUNNEL=1 (local only, prints the local URL).
set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
SITE_PORT="${SITE_PORT:-8090}"
API_PORT="${API_PORT:-8797}"
STATE_DIR="${STATE_DIR:-$HOME/.local/state/flashcard-demo}"
KEY_FILE="${SHIPPO_API_KEY_FILE:-$HOME/.config/shippo/test_key}"

die() { echo "phone-demo: $*" >&2; exit 1; }
[ -s "$KEY_FILE" ] || die "no Shippo test key at $KEY_FILE"
head -c 12 "$KEY_FILE" | grep -q '^shippo_test_' || die "the key at $KEY_FILE is not a Shippo test key"
command -v node >/dev/null || die "node is not installed"
[ "${NO_TUNNEL:-0}" = "1" ] || command -v cloudflared >/dev/null || die "cloudflared is not installed"
for p in "$SITE_PORT" "$API_PORT"; do
  if lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then die "port $p is busy (set SITE_PORT / API_PORT)"; fi
done

DATA_DIR="$(mktemp -d "${TMPDIR:-/tmp}/flashcard-demo.XXXXXX")"
mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"
umask 077
ADMIN_TOKEN="$(node -e 'process.stdout.write(require("crypto").randomBytes(24).toString("hex"))')"
WEBHOOK_TOKEN="$(node -e 'process.stdout.write(require("crypto").randomBytes(24).toString("hex"))')"
printf 'Authorization: Bearer %s\n' "$ADMIN_TOKEN" > "$STATE_DIR/admin_header"
printf 'API_URL=http://127.0.0.1:%s/api/cards\nDATA_DIR=%s\n' "$API_PORT" "$DATA_DIR" > "$STATE_DIR/demo.env"

PIDS=()
cleanup() {
  trap - INT TERM EXIT
  for pid in "${PIDS[@]:-}"; do
    if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; fi
  done
  wait 2>/dev/null || true
  # The token is useless once the service stops; blank the helper files rather than leave them live.
  : > "$STATE_DIR/admin_header"
  : > "$STATE_DIR/demo.env"
  echo "phone-demo: stopped. Orders and logs kept in $DATA_DIR" >&2
}
trap cleanup INT TERM EXIT

PUBLIC_URL="http://127.0.0.1:$SITE_PORT"
if [ "${NO_TUNNEL:-0}" != "1" ]; then
  # 127.0.0.1 rather than localhost: the static server listens on IPv4 only.
  cloudflared tunnel --protocol http2 --url "http://127.0.0.1:$SITE_PORT" --no-autoupdate > "$DATA_DIR/cloudflared.log" 2>&1 &
  PIDS+=($!)
  PUBLIC_URL=""
  for _ in $(seq 1 60); do
    PUBLIC_URL="$(grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' "$DATA_DIR/cloudflared.log" | head -1 || true)"
    if [ -n "$PUBLIC_URL" ]; then break; fi
    sleep 0.5
  done
  [ -n "$PUBLIC_URL" ] || die "no tunnel URL from cloudflared (log: $DATA_DIR/cloudflared.log)"
fi
printf 'PUBLIC_URL=%s\n' "$PUBLIC_URL" >> "$STATE_DIR/demo.env"

cd "$HERE"
env MODE=test HOST=127.0.0.1 PORT="$API_PORT" TRUST_PROXY=1 DATA_DIR="$DATA_DIR" PUBLIC_BASE_URL="$PUBLIC_URL" \
  ADMIN_TOKEN="$ADMIN_TOKEN" CARD_PRICE_USD="${CARD_PRICE_USD:-5.00}" \
  SHIPPO_API_URL=https://api.goshippo.com SHIPPO_API_KEY_FILE="$KEY_FILE" SHIPPO_WEBHOOK_TOKEN="$WEBHOOK_TOKEN" \
  FLASH_API_URL=https://api.test.flashapp.me/graphql FLASH_API_KEY= FLASH_WALLET_ID= \
  FLASH_PAYEE_USERNAME="${FLASH_PAYEE_USERNAME:?set FLASH_PAYEE_USERNAME to the Flash TEST username that takes payment}" MAIL_TRANSPORT=outbox \
  node src/server.js > "$DATA_DIR/service.log" 2>&1 &
PIDS+=($!)
env STATIC_PORT="$SITE_PORT" API_PORT="$API_PORT" node scripts/dev-static.js > "$DATA_DIR/static.log" 2>&1 &
PIDS+=($!)

for _ in $(seq 1 40); do
  if curl -fs "http://127.0.0.1:$SITE_PORT/api/cards/health" >/dev/null 2>&1; then break; fi
  sleep 0.25
done
curl -fs "http://127.0.0.1:$SITE_PORT/api/cards/health" >/dev/null 2>&1 || die "the service did not start (log: $DATA_DIR/service.log)"

echo "$PUBLIC_URL/cards/"
wait
