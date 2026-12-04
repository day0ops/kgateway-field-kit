#!/usr/bin/env bash
# Lab 009: Buffering
# Mirrors screen 'buffering' in config/walkthroughs/enterprise-capabilities-tour.yaml.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
source ./lib.sh

GATEWAY="${WORKSHOP_BACKEND_GATEWAY:-workshop-backend-gateway}"
HOST="tour.kgw-poc.test"

echo "Lab 009: Buffering"

LB_IP=$(gateway_ip "$GATEWAY") || exit 1
echo "  Gateway '$GATEWAY' LoadBalancer address: $LB_IP"

BODY=$(printf 'a%.0s' $(seq 1 2048))

status=$(curl -s -k -o /dev/null -w '%{http_code}' -X POST "https://${HOST}/post" --resolve "${HOST}:443:${LB_IP}" \
  -d "$BODY")
assert_status "Oversized POST (rejected)" "$status" "413"

summary
exit $?
