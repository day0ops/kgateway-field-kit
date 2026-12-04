#!/usr/bin/env bash
# Lab 004: SNI Matching
# Mirrors screen 'sni-matching' in config/walkthroughs/enterprise-capabilities-tour.yaml.
# Only hosts a/b are asserted here - the walkthrough's own `steps` list only exercises
# those two of the three hostnames the screen's `setup` provisions.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
source ./lib.sh

GATEWAY="${SNI_MATCHING_GATEWAY:-sni-matching-gateway}"
HOST_A="004-a.tour.kgw-poc.test"
HOST_B="004-b.tour.kgw-poc.test"

echo "Lab 004: SNI Matching"

LB_IP=$(gateway_ip "$GATEWAY") || exit 1
echo "  Gateway '$GATEWAY' LoadBalancer address: $LB_IP"

status_a=$(curl -s -k -o /dev/null -w '%{http_code}' "https://${HOST_A}/get" --resolve "${HOST_A}:443:${LB_IP}")
assert_status "GET via host a" "$status_a" "200"

status_b=$(curl -s -k -o /dev/null -w '%{http_code}' "https://${HOST_B}/get" --resolve "${HOST_B}:443:${LB_IP}")
assert_status "GET via host b" "$status_b" "200"

summary
exit $?
