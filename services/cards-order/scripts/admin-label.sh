#!/bin/bash
# Admin helper for the phone demo (scripts/phone-demo.sh must be running). Reads the API address and the
# admin token header that phone-demo.sh wrote to $STATE_DIR; never prints the token.
#
#   admin-label.sh list                            orders, newest first
#   admin-label.sh show <id>                       one order: status, payment, label, tracking events
#   admin-label.sh paid <id>                       mark paid without paying (test mode only)
#   admin-label.sh label <id>                      buy the label in Shippo test mode, the service the buyer paid for
#   admin-label.sh label <id> <serviceToken>       ...or another service (the error lists what Shippo offers)
#   admin-label.sh manual <id> <carrier> <number>  record a label bought elsewhere
#   admin-label.sh track <id> <number>             walk the order page with a Shippo test tracking number:
#                                                  SHIPPO_PRE_TRANSIT, SHIPPO_TRANSIT, SHIPPO_DELIVERED,
#                                                  SHIPPO_RETURNED, SHIPPO_FAILURE
#   admin-label.sh drop <id>                       mark dropped off (sends the buyer the "on the way" email)
#   admin-label.sh refresh <id>                    re-read the label's own tracking from Shippo
# The same is on the admin page: <site>/cards/admin/
set -euo pipefail
STATE_DIR="${STATE_DIR:-$HOME/.local/state/flashcard-demo}"
if ! [ -s "$STATE_DIR/demo.env" ] || ! [ -s "$STATE_DIR/admin_header" ]; then
  echo "phone-demo.sh is not running (nothing in $STATE_DIR)" >&2
  exit 1
fi
API_URL="$(grep '^API_URL=' "$STATE_DIR/demo.env" | cut -d= -f2-)"

call() { # method path [json]
  curl -sS -X "$1" -H @"$STATE_DIR/admin_header" -H 'Content-Type: application/json' ${3:+--data "$3"} "$API_URL/admin$2"
}
show() {
  node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    let o; try { o = JSON.parse(s); } catch { console.log(s); return; }
    if (Array.isArray(o)) { for (const x of o) console.log([x.id, x.mode, x.status, x.cards + " cards", x.country, "$" + x.totalCents / 100, x.tracking || ""].join("  ")); return; }
    if (o.error) { console.log("error:", o.error); return; }
    const sh = o.shipment || {};
    console.log(`${o.id}  ${o.mode}  ${o.status}  ${o.cards} cards to ${o.address?.city}, ${o.address?.country}  total $${o.totals?.totalCents / 100}`);
    console.log(`paid: ${o.paidAt || "no"}   delivery paid for: ${o.rate?.service}`);
    console.log(`label: ${sh.trackingNumber ? sh.mode + " " + sh.service + " " + sh.trackingNumber : "none"}${sh.labelUrl ? "  " + sh.labelUrl : ""}${sh.testTracking ? "  (test tracking " + sh.testTracking + ")" : ""}`);
    for (const e of o.tracking?.events || []) console.log(`  ${e.date}  ${e.status}  ${e.where}  ${e.text}`);
    if (o.labelAttempt) console.log("last label attempt:", JSON.stringify(o.labelAttempt));
    if ((o.notes || []).length) console.log("notes:", o.notes.join(" | "));
  });'
}

cmd="${1:-}"
id="${2:-}"
case "$cmd" in
  list) call GET /orders | show ;;
  show) call GET "/orders/$id" | show ;;
  paid) call POST "/orders/$id/simulate-paid" | show ;;
  label)
    if [ -n "${3:-}" ]; then call POST "/orders/$id/label" "{\"mode\":\"api\",\"serviceToken\":\"$3\"}" | show
    else call POST "/orders/$id/label" '{"mode":"api"}' | show; fi ;;
  manual) call POST "/orders/$id/label" "{\"mode\":\"manual\",\"carrier\":\"${3:?carrier}\",\"trackingNumber\":\"${4:?number}\"}" | show ;;
  track) call POST "/orders/$id/test-track" "{\"number\":\"${3:?test tracking number}\"}" | show ;;
  drop) call POST "/orders/$id/dropped-off" | show ;;
  refresh) call POST "/orders/$id/refresh-tracking" | show ;;
  *) sed -n '2,16p' "$0"; exit 1 ;;
esac
