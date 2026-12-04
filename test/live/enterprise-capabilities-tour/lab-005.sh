#!/usr/bin/env bash
# Lab 005: JWT Validation
# Mirrors screen 'jwt-validation' in config/walkthroughs/enterprise-capabilities-tour.yaml.
# Mints its own test JWT the same way features/auth-jwt-local/runbook.js documents for the
# SE: read the cluster's own signing-key Secret live, sign a token with it, never print the key.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
source ./lib.sh
require_cmd openssl

GATEWAY="${WORKSHOP_BACKEND_GATEWAY:-workshop-backend-gateway}"
HOST="tour.kgw-poc.test"
SECRET_NAME="auth-jwt-local-signing-key"
ISSUER="kgw-poc.test"
KEY_ID="auth-jwt-local"

echo "Lab 005: JWT Validation"

LB_IP=$(gateway_ip "$GATEWAY") || exit 1
echo "  Gateway '$GATEWAY' LoadBalancer address: $LB_IP"

status_no_token=$(curl -s -k -o /dev/null -w '%{http_code}' "https://${HOST}/get" --resolve "${HOST}:443:${LB_IP}")
assert_status "No token" "$status_no_token" "401"

PEM_FILE=$(mktemp)
trap 'rm -f "$PEM_FILE"' EXIT

secret_field "$SECRET_NAME" "$NAMESPACE" 'privateKey' > "$PEM_FILE"
HEADER=$(printf '{"alg":"RS256","typ":"JWT","kid":"%s"}' "$KEY_ID" | openssl base64 -A | tr '+/' '-_' | tr -d '=')
PAYLOAD=$(printf '{"iss":"%s","sub":"demo-user","exp":%s}' "$ISSUER" "$(($(date +%s) + 3600))" | openssl base64 -A | tr '+/' '-_' | tr -d '=')
SIGNATURE=$(printf '%s.%s' "$HEADER" "$PAYLOAD" | openssl dgst -sha256 -sign "$PEM_FILE" | openssl base64 -A | tr '+/' '-_' | tr -d '=')
TOKEN="$HEADER.$PAYLOAD.$SIGNATURE"
rm -f "$PEM_FILE"
trap - EXIT

status_valid_token=$(curl -s -k -o /dev/null -w '%{http_code}' "https://${HOST}/get" --resolve "${HOST}:443:${LB_IP}" \
  -H "Authorization: Bearer ${TOKEN}")
assert_status "Valid token (minted per the command above)" "$status_valid_token" "200"

summary
exit $?
