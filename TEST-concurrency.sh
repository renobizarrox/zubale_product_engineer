#!/usr/bin/env bash
# Concurrency: N parallel orders against limited stock must never oversell.
cd "$(dirname "$0")" && source ./TEST-helpers.sh
require_app
echo "== TEST-concurrency =="

USER_ID=$(mk_user)
STOCK=5
ATTEMPTS=12
P=$(mk_product "Scarce Item $SUF" 42 $STOCK)

TMP=$(mktemp -d)
for i in $(seq 1 $ATTEMPTS); do
  curl -s "${JSON[@]}" \
    -d "{\"userId\":$USER_ID,\"items\":[{\"productId\":$P,\"quantity\":1}]}" \
    "$BASE_URL/orders" > "$TMP/r$i.json" &
done
wait

OK=0; REJECTED=0
for f in "$TMP"/r*.json; do
  if [ "$(jq -r '.status // empty' "$f")" == "pending" ]; then OK=$((OK+1)); fi
  if [ "$(jq -r '.statusCode // empty' "$f")" == "400" ]; then REJECTED=$((REJECTED+1)); fi
done
rm -rf "$TMP"

assert_eq "$OK" "$STOCK" "exactly $STOCK of $ATTEMPTS parallel orders succeeded"
assert_eq "$REJECTED" "$((ATTEMPTS - STOCK))" "the rest were cleanly rejected with 400"
assert_eq "$(get_stock "$P")" "0" "final stock is 0 (never negative)"
assert_eq "$(curl -s "$BASE_URL/orders?userId=$USER_ID" | jq length)" "$STOCK" "database holds exactly $STOCK orders"

summary
