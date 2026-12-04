#!/usr/bin/env bash
# Lab 012: BackendConfigPolicy
# Mirrors screen 'backend-config-policy' in config/walkthroughs/enterprise-capabilities-tour.yaml.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
source ./lib.sh

GATEWAY="${WORKSHOP_BACKEND_GATEWAY:-workshop-backend-gateway}"
HOST="tour.kgw-poc.test"

echo "Lab 012: BackendConfigPolicy"

LB_IP=$(gateway_ip "$GATEWAY") || exit 1
echo "  Gateway '$GATEWAY' LoadBalancer address: $LB_IP"

get_status() {
  curl -s -k -o /dev/null -w '%{http_code}' "https://${HOST}$1" --resolve "${HOST}:443:${LB_IP}"
}

many_headers=""
for i in $(seq 1 25); do many_headers="${many_headers}&h${i}=x"; done

assert_status "A response with a few headers (allowed)" "$(get_status '/response-headers?x=1')" "200"
assert_status "A response with 25 extra headers (over maxHeadersCount)" "$(get_status "/response-headers?${many_headers#&}")" "502"

summary
exit $?
