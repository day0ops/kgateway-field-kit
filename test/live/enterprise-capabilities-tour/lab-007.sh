#!/usr/bin/env bash
# Lab 007: mTLS Termination
# Mirrors screen 'mtls-termination' in config/walkthroughs/enterprise-capabilities-tour.yaml.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
source ./lib.sh

GATEWAY="${MTLS_TERMINATION_GATEWAY:-mtls-termination-gateway}"
HOST="007-mtls.tour.kgw-poc.test"
CLIENT_SECRET="mtls-termination-client"

echo "Lab 007: mTLS Termination"

LB_IP=$(gateway_ip "$GATEWAY") || exit 1
echo "  Gateway '$GATEWAY' LoadBalancer address: $LB_IP"

curl -s -k -o /dev/null "https://${HOST}/get" --resolve "${HOST}:443:${LB_IP}"
assert_connection_failed "No client cert" "$?"

CERT_DIR=$(mktemp -d)
trap 'rm -rf "$CERT_DIR"' EXIT
secret_field "$CLIENT_SECRET" "$NAMESPACE" 'tls\.crt' > "${CERT_DIR}/client.crt"
secret_field "$CLIENT_SECRET" "$NAMESPACE" 'tls\.key' > "${CERT_DIR}/client.key"

status=$(curl -s -k -o /dev/null -w '%{http_code}' "https://${HOST}/get" --resolve "${HOST}:443:${LB_IP}" \
  --cert "${CERT_DIR}/client.crt" --key "${CERT_DIR}/client.key")
assert_status "Valid client cert" "$status" "200"

summary
exit $?
