#!/usr/bin/env bash
# Lab 006: Observability
# Mirrors screen 'observability' in config/walkthroughs/enterprise-capabilities-tour.yaml.
# Reaches the Envoy admin and control-plane metrics ports via `kubectl port-forward` -
# neither is exposed through a Service, so this is the same path an SE would use by hand.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
source ./lib.sh

GATEWAY_DEPLOYMENT="${WORKSHOP_BACKEND_GATEWAY:-workshop-backend-gateway}"
CONTROL_PLANE_DEPLOYMENT="${CONTROL_PLANE_DEPLOYMENT:-enterprise-kgateway}"

echo "Lab 006: Observability"

HOST="tour.kgw-poc.test"
LB_IP=$(gateway_ip "$GATEWAY_DEPLOYMENT") || exit 1
status_probe=$(curl -s -k -o /dev/null -w '%{http_code}' "https://${HOST}/anything/observability-probe" --resolve "${HOST}:443:${LB_IP}")
assert_status "Send a request to log" "$status_probe" "200"

sleep 2
log_hits=$(kubectl logs "deployment/${GATEWAY_DEPLOYMENT}" -n "$NAMESPACE" --since=2m | grep -cF 'observability-probe')
if [[ "$log_hits" -ge 1 ]]; then
  pass "The Gateway's JSON access log recorded the request ($log_hits line(s))"
else
  fail "The Gateway's JSON access log has no line for the request"
fi

GATEWAY_POD=$(pod_for_deployment "$GATEWAY_DEPLOYMENT" "$NAMESPACE") || exit 1
echo "  Gateway pod: $GATEWAY_POD"
CONTROL_PLANE_POD=$(pod_for_deployment "$CONTROL_PLANE_DEPLOYMENT" "$NAMESPACE") || exit 1
echo "  Control-plane pod: $CONTROL_PLANE_POD"

kubectl port-forward -n "$NAMESPACE" "pod/${GATEWAY_POD}" 19000:19000 >/dev/null 2>&1 &
GATEWAY_PF_PID=$!
kubectl port-forward -n "$NAMESPACE" "pod/${CONTROL_PLANE_POD}" 9092:9092 >/dev/null 2>&1 &
CONTROL_PLANE_PF_PID=$!
trap 'kill "$GATEWAY_PF_PID" "$CONTROL_PLANE_PF_PID" 2>/dev/null' EXIT
sleep 2

status_stats=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:19000/stats/prometheus")
assert_status "Envoy stats" "$status_stats" "200"

status_metrics=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:9092/metrics")
assert_status "Control-plane metrics" "$status_metrics" "200"

kill "$GATEWAY_PF_PID" "$CONTROL_PLANE_PF_PID" 2>/dev/null
trap - EXIT

summary
exit $?
