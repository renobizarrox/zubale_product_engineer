#!/usr/bin/env bash
# Error handling & previously-crashing endpoints: honest batch results, input
# validation, clear messages, category tree, 404s.
cd "$(dirname "$0")" && source ./TEST-helpers.sh
require_app
echo "== TEST-errors =="

USER_ID=$(mk_user)
P=$(mk_product "Error Probe $SUF" 15 3)

# --- 1. batch processing reports failures honestly ---
B=$(curl -s "${JSON[@]}" -d "{\"productIds\":[$P,999999]}" "$BASE_URL/products/batch")
assert_eq "$(echo "$B" | jq .success)" "false" "batch with a bad id reports success=false"
assert_eq "$(echo "$B" | jq .processed)" "1" "batch counts the processed item"
assert_eq "$(echo "$B" | jq .failed)" "1" "batch counts the failed item"
assert_contains "$(echo "$B" | jq -r '.errors[0].error')" "not found" "per-item error says why it failed"

# --- 2. batch input validation (used to crash with a raw TypeError) ---
B2=$(curl -s "${JSON[@]}" -d '{"productIds":"not-an-array"}' "$BASE_URL/products/batch")
assert_eq "$(echo "$B2" | jq .statusCode)" "400" "non-array productIds rejected with 400"
B3=$(curl -s "${JSON[@]}" -d '{}' "$BASE_URL/products/batch")
assert_eq "$(echo "$B3" | jq .statusCode)" "400" "missing productIds rejected with 400"

# --- 3. invalid order status gets a clear message ---
O=$(curl -s "${JSON[@]}" -d "{\"userId\":$USER_ID,\"items\":[{\"productId\":$P,\"quantity\":1}]}" "$BASE_URL/orders" | jq .id)
S=$(curl -s -X PATCH "${JSON[@]}" -d '{"status":"teleported"}' "$BASE_URL/orders/$O/status")
assert_eq "$(echo "$S" | jq .statusCode)" "400" "invalid status rejected with 400"
assert_contains "$(echo "$S" | jq -r .message)" "Valid values" "message lists the valid statuses"

# --- 4. category tree (used to 500 for any category with children) ---
C1=$(curl -s "${JSON[@]}" -d "{\"name\":\"Root $SUF\"}" "$BASE_URL/categories" | jq .id)
C2=$(curl -s "${JSON[@]}" -d "{\"name\":\"Mid $SUF\",\"parentId\":$C1}" "$BASE_URL/categories" | jq .id)
C3=$(curl -s "${JSON[@]}" -d "{\"name\":\"Leaf $SUF\",\"parentId\":$C2}" "$BASE_URL/categories" | jq .id)
T=$(curl -s "$BASE_URL/categories/$C1/tree")
assert_eq "$(echo "$T" | jq .children[0].children[0].id)" "$C3" "root tree reaches the grandchild"
TM=$(curl -s "$BASE_URL/categories/$C2/tree")
assert_eq "$(echo "$TM" | jq .parent.id)" "$C1" "middle node's tree includes its parent"
assert_eq "$(echo "$TM" | jq .children[0].id)" "$C3" "middle node's tree includes its child"

# --- 5. referential validation gives 404s, not opaque 500s ---
assert_eq "$(curl -s "${JSON[@]}" -d '{"name":"Orphan","parentId":999999}' "$BASE_URL/categories" | jq .statusCode)" "404" "unknown parent category -> 404"
assert_eq "$(curl -s "${JSON[@]}" -d '{"name":"NoCat","price":1,"categoryId":999999}' "$BASE_URL/products" | jq .statusCode)" "404" "unknown product category -> 404"
assert_eq "$(curl -s "${JSON[@]}" -d "{\"userId\":999999,\"items\":[{\"productId\":$P,\"quantity\":1}]}" "$BASE_URL/orders" | jq .statusCode)" "404" "unknown user on order -> 404"
assert_eq "$(curl -s "${JSON[@]}" -d "{\"userId\":$USER_ID,\"items\":[{\"productId\":999999,\"quantity\":1}]}" "$BASE_URL/orders" | jq .statusCode)" "404" "unknown product on order -> 404"

# --- 6. decimal fields are numbers ---
assert_eq "$(curl -s "$BASE_URL/products/$P" | jq '.price | type')" '"number"' "product price is a JSON number"

summary
