#!/usr/bin/env bash
# Shared helpers for the TEST-*.sh scripts. Not a test itself.
# Requirements: curl, jq. App running at $BASE_URL (default http://localhost:3000).

BASE_URL="${BASE_URL:-http://localhost:3000}"
JSON=(-H "Content-Type: application/json")
PASSED=0
FAILED=0

pass() { PASSED=$((PASSED + 1)); echo "  PASS: $1"; }
fail() { FAILED=$((FAILED + 1)); echo "  FAIL: $1"; }

# assert_eq <actual> <expected> <label>
assert_eq() {
  if [ "$1" == "$2" ]; then pass "$3 (= $2)"; else fail "$3 (expected '$2', got '$1')"; fi
}

# assert_ne <actual> <not-expected> <label>
assert_ne() {
  if [ "$1" != "$2" ]; then pass "$3"; else fail "$3 (both were '$1')"; fi
}

# assert_contains <haystack> <needle> <label>
assert_contains() {
  case "$1" in *"$2"*) pass "$3" ;; *) fail "$3 (no '$2' in: ${1:0:120})" ;; esac
}

summary() {
  echo "----------------------------------------"
  echo "$(basename "$0"): $PASSED passed, $FAILED failed"
  [ "$FAILED" -eq 0 ]
}

# Unique suffix so scripts can be re-run against a dirty database.
SUF="$(date +%s)$RANDOM"

require_app() {
  if ! curl -s -m 3 "$BASE_URL/" > /dev/null; then
    echo "ERROR: app not reachable at $BASE_URL — start it first (pnpm start:dev)" >&2
    exit 2
  fi
  if ! command -v jq > /dev/null; then
    echo "ERROR: jq is required to run these tests" >&2
    exit 2
  fi
}

mk_user() { # mk_user -> user id
  curl -s "${JSON[@]}" -d "{\"email\":\"test-$SUF-$RANDOM@example.com\",\"name\":\"Test User\"}" "$BASE_URL/users" | jq .id
}

mk_product() { # mk_product <name> <price> <stock> -> product id
  curl -s "${JSON[@]}" -d "{\"name\":\"$1\",\"description\":\"test product\",\"price\":$2,\"stock\":$3}" "$BASE_URL/products" | jq .id
}

get_stock() { curl -s "$BASE_URL/products/$1" | jq .stock; }
