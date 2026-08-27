#!/usr/bin/env bash
# Cache behavior: query-scoped search cache, invalidation on catalog writes,
# and (when redis-cli is available) proof that Redis is actually being used.
cd "$(dirname "$0")" && source ./TEST-helpers.sh
require_app
echo "== TEST-cache =="

FOO="cachefoo$SUF"; BAR="cachebar$SUF"; BAZ="cachebaz$SUF"
mk_product "Product $FOO" 10 5 > /dev/null
mk_product "Product $BAR" 20 5 > /dev/null

# --- 1. search results are query-scoped (this used to collide on one key) ---
R_FOO=$(curl -s "$BASE_URL/products/search?q=$FOO" | jq -c '[.[].name]')
R_BAR=$(curl -s "$BASE_URL/products/search?q=$BAR" | jq -c '[.[].name]')
assert_contains "$R_FOO" "$FOO" "search '$FOO' finds its product"
assert_contains "$R_BAR" "$BAR" "search '$BAR' finds its product"
assert_ne "$R_FOO" "$R_BAR" "different queries return different results (no key collision)"

# --- 2. repeated identical search is served consistently (cache hit path) ---
R_FOO2=$(curl -s "$BASE_URL/products/search?q=$FOO" | jq -c '[.[].name]')
assert_eq "$R_FOO2" "$R_FOO" "repeated search returns identical results"

# --- 3. creating a product invalidates cached searches ---
R_BAZ_BEFORE=$(curl -s "$BASE_URL/products/search?q=$BAZ" | jq length)
assert_eq "$R_BAZ_BEFORE" "0" "search for not-yet-existing product is empty (and now cached)"
mk_product "Product $BAZ" 30 5 > /dev/null
sleep 1
R_BAZ_AFTER=$(curl -s "$BASE_URL/products/search?q=$BAZ" | jq length)
assert_eq "$R_BAZ_AFTER" "1" "same search sees the new product after create (cache invalidated)"

# --- 4. Redis is actually the cache backend (optional, needs redis-cli) ---
if command -v redis-cli > /dev/null; then
  DB="${REDIS_DB:-$(grep -s '^REDIS_DB=' .env | cut -d= -f2)}"; DB="${DB:-0}"
  KEYS=$(redis-cli -n "$DB" --scan --pattern '*product-search*' 2>/dev/null | head -5)
  if [ -n "$KEYS" ]; then
    pass "search cache keys present in Redis db $DB (not the in-memory fallback)"
  else
    fail "no product-search keys found in Redis db $DB"
  fi
else
  echo "  SKIP: redis-cli not available, skipping Redis backend check"
fi

summary
