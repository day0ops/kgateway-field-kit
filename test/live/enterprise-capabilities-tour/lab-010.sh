#!/usr/bin/env bash
# Lab 010: Timeouts and Retries
# Mirrors screen 'timeouts-retries' in config/walkthroughs/enterprise-capabilities-tour.yaml.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
source ./lib.sh

GATEWAY="${WORKSHOP_BACKEND_GATEWAY:-workshop-backend-gateway}"
HOST="tour.kgw-poc.test"

echo "Lab 010: Timeouts and Retries"

LB_IP=$(gateway_ip "$GATEWAY") || exit 1
echo "  Gateway '$GATEWAY' LoadBalancer address: $LB_IP"

get_status() {
  curl -s -k -o /dev/null -w '%{http_code}' "https://${HOST}$1" --resolve "${HOST}:443:${LB_IP}"
}

assert_status "Delayed 1s (within the 2s per-try timeout)" "$(get_status /delay/1)" "200"
assert_status "Delayed 3s (every try times out)" "$(get_status /delay/3)" "504"
assert_status "Forced 503 (retried, then returned)" "$(get_status /status/503)" "503"

# Without retries the backend logs that request exactly once.
hits=$(kubectl logs deployment/workshop-backend -n "$NAMESPACE" --since=1m | grep -cF '/status/503')
if [[ "$hits" -ge 2 ]]; then
  pass "The backend saw the 503 request more than once ($hits times)"
else
  fail "The backend saw the 503 request $hits time(s) - expected at least 2, so no retry happened"
fi

summary
exit $?
