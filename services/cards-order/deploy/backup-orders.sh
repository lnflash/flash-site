#!/bin/sh
# Daily copy of the eCash Card order files on the droplet (cron, as root; see DEPLOY.md section 6).
# Makes orders-YYYYMMDD-HHMM.tgz of the data folder, readable by root only, and keeps 30 days of them.
# The service keeps running: each order file is written to a temp name and renamed, so tar never sees half of one.
# Prints one status line (names and sizes only, never order content).
set -eu

DATA="${CARDS_ORDER_DATA:-/opt/stack/cards-order/data}"
DEST="${CARDS_ORDER_BACKUPS:-/root/backups/cards-order/daily}"
KEEP_DAYS=30

umask 077
now() { date '+%Y-%m-%dT%H:%M:%S%z'; }
fail() { echo "$(now) backup-orders: $1" >&2; exit 1; }

[ -d "$DATA" ] || fail "data folder $DATA is missing"
mkdir -p "$DEST"

STAMP=$(date +%Y%m%d-%H%M)
OUT="$DEST/orders-$STAMP.tgz"
TMP="$DEST/.orders-$STAMP.tgz.tmp.$$"
trap 'rm -f "$TMP"' EXIT

# GNU tar exits 1 when a file changed or vanished while it read (an order being saved); only 2 or more is fatal.
rc=0
tar -czf "$TMP" -C "$(dirname "$DATA")" "$(basename "$DATA")" || rc=$?
[ "$rc" -le 1 ] || fail "tar failed (exit $rc)"
[ -s "$TMP" ] || fail "archive is empty"
FILES=$(tar -tzf "$TMP" | grep -vc '/$' || true)
[ "$FILES" -gt 0 ] || fail "archive is empty (no files in $DATA)"

mv "$TMP" "$OUT"

# Old archives in this folder only, and only the ones this script makes.
find "$DEST" -maxdepth 1 -type f -name 'orders-*.tgz' -mtime +"$KEEP_DAYS" -exec rm -f {} +

echo "$(now) backup-orders: wrote $OUT ($FILES files, $(wc -c < "$OUT" | tr -d ' ') bytes)"
