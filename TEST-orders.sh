#!/usr/bin/env bash
# Order lifecycle: transactional creation with rollback, totals, full details,
# payment guards, cancellation with stock restore.
cd "$(dirname "$0")" && source ./TEST-helpers.sh
require_app
echo "== TEST-orders =="

USER_ID=$(mk_user)
PA=$(mk_product "Order Widget A $SUF" 100.50 10)
PB=$(mk_product "Order Widget B $SUF" 50 2)

# --- 1. failing order rolls back completely (item 2 exceeds stock) ---
ORDERS_BEFORE=$(curl -s "$BASE_URL/orders?userId=$USER_ID" | jq length)
R=$(curl -s "${JSON[@]}" -d "{\"userId\":$USER_ID,\"items\":[{\"productId\":$PA,\"quantity\":2},{\"productId\":$PB,\"quantity\":99}]}" "$BASE_URL/orders")
assert_eq "$(echo "$R" | jq .statusCode)" "400" "insufficient stock rejected with 400"
assert_contains "$(echo "$R" | jq -r .message)" "Not enough stock" "error message names the problem"
assert_eq "$(get_stock "$PA")" "10" "stock of item 1 untouched after rollback"
assert_eq "$(curl -s "$BASE_URL/orders?userId=$USER_ID" | jq length)" "$ORDERS_BEFORE" "no partial order was committed"

# --- 2. valid order: items, computed total, numeric types ---
O=$(curl -s "${JSON[@]}" -d "{\"userId\":$USER_ID,\"items\":[{\"productId\":$PA,\"quantity\":2},{\"productId\":$PB,\"quantity\":1}]}" "$BASE_URL/orders")
OID=$(echo "$O" | jq .id)
assert_eq "$(echo "$O" | jq .status)" '"pending"' "new order is pending"
assert_eq "$(echo "$O" | jq '.items | length')" "2" "order has both items"
assert_eq "$(echo "$O" | jq .total)" "251" "total computed correctly (2*100.50 + 1*50)"
assert_eq "$(echo "$O" | jq '.total | type')" '"number"' "total is a number, not a string"
assert_eq "$(get_stock "$PA")" "8" "stock decremented for item 1"
assert_eq "$(get_stock "$PB")" "1" "stock decremented for item 2"

# --- 3. full details endpoint (used to 500 with circular JSON) ---
CODE=$(curl -s -o /dev/null -w "%{http_code}" "$BASE_URL/orders/$OID/full")
assert_eq "$CODE" "200" "GET /orders/:id/full returns 200"

# --- 4. payment: succeeds, is fast, and refuses double-pay ---
START=$(date +%s)
PAY=$(curl -s -X POST "$BASE_URL/orders/$OID/pay")
ELAPSED=$(( $(date +%s) - START ))
assert_eq "$(echo "$PAY" | jq .success)" "true" "payment succeeds"
if [ "$ELAPSED" -le 10 ]; then pass "payment bounded (${ELAPSED}s, no runaway retries)"; else fail "payment took ${ELAPSED}s"; fi
assert_eq "$(curl -s "$BASE_URL/orders/$OID" | jq .status)" '"confirmed"' "order confirmed after payment"
PAY2=$(curl -s -X POST "$BASE_URL/orders/$OID/pay")
assert_eq "$(echo "$PAY2" | jq .statusCode)" "400" "double payment rejected with 400"

# --- 5. cancel: confirmed order refused; pending order restores stock ---
C1=$(curl -s -X POST "$BASE_URL/orders/$OID/cancel")
assert_eq "$(echo "$C1" | jq .statusCode)" "400" "cancelling a confirmed order rejected"
O2=$(curl -s "${JSON[@]}" -d "{\"userId\":$USER_ID,\"items\":[{\"productId\":$PA,\"quantity\":3}]}" "$BASE_URL/orders" | jq .id)
assert_eq "$(get_stock "$PA")" "5" "stock decremented by second order"
C2=$(curl -s -X POST "$BASE_URL/orders/$O2/cancel")
assert_eq "$(echo "$C2" | jq .status)" '"cancelled"' "pending order cancelled"
assert_eq "$(get_stock "$PA")" "8" "stock restored after cancellation"

summary
