#!/usr/bin/env bash
# Lab 014: WAF
# Mirrors screen 'waf' in config/walkthroughs/enterprise-capabilities-tour.yaml.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
source ./lib.sh

GATEWAY="${WORKSHOP_BACKEND_GATEWAY:-workshop-backend-gateway}"
HOST="tour.kgw-poc.test"

echo "Lab 014: WAF"

LB_IP=$(gateway_ip "$GATEWAY") || exit 1
echo "  Gateway '$GATEWAY' LoadBalancer address: $LB_IP"

waf_status() {
  curl -s -k -o /dev/null -w '%{http_code}' -G "https://${HOST}/get" --resolve "${HOST}:443:${LB_IP}" --data-urlencode "$1"
}

assert_status "Ordinary request (allowed)" "$(waf_status 'id=42')" "200"
assert_status "SQL injection (blocked)" "$(waf_status 'id=1 UNION SELECT password FROM users')" "403"
assert_status "Cross-site scripting (blocked)" "$(waf_status 'q=<script>alert(1)</script>')" "403"

summary
exit $?
