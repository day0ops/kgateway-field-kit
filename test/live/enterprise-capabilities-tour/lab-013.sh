#!/usr/bin/env bash
# Lab 013: Rate Limiting
# Mirrors screen 'rate-limiting' in config/walkthroughs/enterprise-capabilities-tour.yaml - a
# traffic-split step (15 requests, 10/min limit), tallied by status rather than a single
# pass/fail curl, approximating runTrafficSplitStep in src/lib/walkthrough-steps.js.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
source ./lib.sh

GATEWAY="${WORKSHOP_BACKEND_GATEWAY:-workshop-backend-gateway}"
HOST="tour.kgw-poc.test"
REQUEST_COUNT=15

echo "Lab 013: Rate Limiting"

LB_IP=$(gateway_ip "$GATEWAY") || exit 1
echo "  Gateway '$GATEWAY' LoadBalancer address: $LB_IP"

# Plain counters, not an associative array (`declare -A`) - macOS ships bash 3.2 at
# /bin/bash by default, which rejects `declare -A` outright, and `#!/usr/bin/env bash`
# doesn't guarantee a newer one on an SE's own machine.
ok_count=0
limited_count=0
other_count=0
other_statuses=""
for _ in $(seq 1 "$REQUEST_COUNT"); do
  status=$(curl -s -k -o /dev/null -w '%{http_code}' "https://${HOST}/get" --resolve "${HOST}:443:${LB_IP}")
  case "$status" in
    200) ok_count=$((ok_count + 1)) ;;
    429) limited_count=$((limited_count + 1)) ;;
    *) other_count=$((other_count + 1)); other_statuses="${other_statuses}${status} " ;;
  esac
done

echo "  Burst of ${REQUEST_COUNT} requests (10/min limit), tallied by status:"
echo "    200: $ok_count"
echo "    429: $limited_count"
[[ "$other_count" -gt 0 ]] && echo "    other ($other_count): $other_statuses"

if [[ "$ok_count" -le 10 ]]; then
  pass "At most 10 requests allowed through (got $ok_count)"
else
  fail "At most 10 requests allowed through (got $ok_count, expected <= 10)"
fi

if [[ "$limited_count" -ge 1 ]]; then
  pass "At least one request rate-limited (got $limited_count x 429)"
else
  fail "At least one request rate-limited (got 0 x 429)"
fi

summary
exit $?
