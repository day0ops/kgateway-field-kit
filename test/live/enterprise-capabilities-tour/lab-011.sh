#!/usr/bin/env bash
# Lab 011: Global Policy Attachment
# Mirrors screen 'global-policy-attachment' in config/walkthroughs/enterprise-capabilities-tour.yaml.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
source ./lib.sh

GATEWAY="${WORKSHOP_BACKEND_GATEWAY:-workshop-backend-gateway}"
HOST="tour.kgw-poc.test"

echo "Lab 011: Global Policy Attachment"

LB_IP=$(gateway_ip "$GATEWAY") || exit 1
echo "  Gateway '$GATEWAY' LoadBalancer address: $LB_IP"

get_status() {
  curl -s -k -o /dev/null -w '%{http_code}' "https://${HOST}$1" --resolve "${HOST}:443:${LB_IP}"
}

assert_status "Delayed 1s (within the 3s timeout)" "$(get_status /delay/1)" "200"
assert_status "Delayed 4s (cut off by the label-attached 3s timeout)" "$(get_status /delay/4)" "504"

summary
exit $?
