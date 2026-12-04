#!/usr/bin/env bash
# Lab 003: TLS Termination
# Mirrors screen 'tls-termination' in config/walkthroughs/enterprise-capabilities-tour.yaml.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
source ./lib.sh

GATEWAY="${TLS_TERMINATION_GATEWAY:-tls-termination-gateway}"
HOST="003-tls.tour.kgw-poc.test"

echo "Lab 003: TLS Termination"

LB_IP=$(gateway_ip "$GATEWAY") || exit 1
echo "  Gateway '$GATEWAY' LoadBalancer address: $LB_IP"

status=$(curl -s -k -o /dev/null -w '%{http_code}' "https://${HOST}/get" --resolve "${HOST}:443:${LB_IP}")
assert_status "GET /get (TLS)" "$status" "200"

summary
exit $?
