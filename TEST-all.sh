#!/usr/bin/env bash
# Runs the whole TEST-* suite against a running app (default http://localhost:3000).
# Usage: ./TEST-all.sh   (override target with BASE_URL=http://host:port ./TEST-all.sh)
cd "$(dirname "$0")"
FAILED_SUITES=0
for t in TEST-orders.sh TEST-cache.sh TEST-concurrency.sh TEST-errors.sh; do
  echo
  bash "$t" || FAILED_SUITES=$((FAILED_SUITES + 1))
done
echo
echo "========================================"
if [ "$FAILED_SUITES" -eq 0 ]; then
  echo "ALL TEST SUITES PASSED"
else
  echo "$FAILED_SUITES TEST SUITE(S) FAILED"
fi
exit "$FAILED_SUITES"
