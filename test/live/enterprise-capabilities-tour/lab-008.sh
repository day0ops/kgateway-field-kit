#!/usr/bin/env bash
# Lab 008: Multi-Tenant mTLS
# Mirrors screen 'multi-tenant-mtls' in config/walkthroughs/enterprise-capabilities-tour.yaml.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
source ./lib.sh

GATEWAY="${MULTI_TENANT_MTLS_GATEWAY:-multi-tenant-mtls-gateway}"
HOST_A="008-tenant-a.tour.kgw-poc.test"
HOST_B="008-tenant-b.tour.kgw-poc.test"
TENANT_A_SECRET="multi-tenant-mtls-tenant-a-client"

echo "Lab 008: Multi-Tenant mTLS"

LB_IP=$(gateway_ip "$GATEWAY") || exit 1
echo "  Gateway '$GATEWAY' LoadBalancer address: $LB_IP"

CERT_DIR=$(mktemp -d)
trap 'rm -rf "$CERT_DIR"' EXIT
secret_field "$TENANT_A_SECRET" "$NAMESPACE" 'tls\.crt' > "${CERT_DIR}/tenant-a-client.crt"
secret_field "$TENANT_A_SECRET" "$NAMESPACE" 'tls\.key' > "${CERT_DIR}/tenant-a-client.key"

status_a=$(curl -s -k -o /dev/null -w '%{http_code}' "https://${HOST_A}/get" --resolve "${HOST_A}:443:${LB_IP}" \
  --cert "${CERT_DIR}/tenant-a-client.crt" --key "${CERT_DIR}/tenant-a-client.key")
assert_status "Tenant A cert against tenant A listener" "$status_a" "200"

curl -s -k -o /dev/null "https://${HOST_B}/get" --resolve "${HOST_B}:443:${LB_IP}" \
  --cert "${CERT_DIR}/tenant-a-client.crt" --key "${CERT_DIR}/tenant-a-client.key"
assert_connection_failed "Tenant A cert against tenant B listener (rejected)" "$?"

summary
exit $?
