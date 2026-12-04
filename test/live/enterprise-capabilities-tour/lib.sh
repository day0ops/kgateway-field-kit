#!/usr/bin/env bash
# Shared helpers for the enterprise-capabilities-tour live acceptance scripts.
# Sourced by each lab-0NN.sh script - not meant to be run directly.
#
# Every hostname, status, and header the lab scripts assert is taken 1:1 from each
# screen's `steps` in config/walkthroughs/enterprise-capabilities-tour.yaml, the
# source of truth; this library only provides the plumbing to assert against it.
#
# All dedicated Gateways in this tour terminate TLS with a cert-manager
# `selfsigned-issuer`-issued certificate (see features/workshop-backend,
# features/routing-tls-sni, features/routing-mtls-*), which a plain curl never
# trusts. Every https:// request in these scripts therefore uses `-k`,
# regardless of whether the corresponding walkthrough step sets `insecure:
# true` - that field only controls the live TUI engine's Node `fetch` options
# (and documents a doc-only hint), not whether curl itself trusts the chain.

set -uo pipefail

NAMESPACE="${TOUR_NAMESPACE:-kgateway-system}"

PASS=0
FAIL=0

require_cmd() {
  for cmd in "$@"; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      echo "ERROR: required command '$cmd' not found on PATH" >&2
      exit 1
    fi
  done
}

require_cmd kubectl curl jq base64

pass() {
  echo "  PASS: $1"
  PASS=$((PASS + 1))
}

fail() {
  echo "  FAIL: $1"
  FAIL=$((FAIL + 1))
}

# Asserts an HTTP status code matches the walkthrough step's `expectStatus`.
assert_status() {
  local label=$1 actual=$2 expected=$3
  if [[ "$actual" == "$expected" ]]; then
    pass "$label (got $actual)"
  else
    fail "$label (expected $expected, got $actual)"
  fi
}

# Asserts a curl invocation failed at the TLS handshake - for steps the walkthrough
# declares `expectConnectionFailure: true` (a rejected mTLS handshake). Pass curl's
# own exit code. Only 35 (TLS handshake failed) and 56 (connection reset after the
# handshake, how TLS 1.3 servers reject a client cert) count: a DNS failure (6),
# refused connection (7), or timeout (28) means the Gateway was never reached, so
# the policy under test was never exercised.
assert_connection_failed() {
  local label=$1 curl_exit=$2
  case "$curl_exit" in
    35 | 56) pass "$label (TLS handshake rejected, curl exit $curl_exit)" ;;
    0) fail "$label (expected the TLS handshake to be rejected, but curl succeeded)" ;;
    *) fail "$label (curl exit $curl_exit is not a TLS rejection - the Gateway was likely never reached)" ;;
  esac
}

# Resolves a Service's LoadBalancer IP (or hostname), retrying briefly - mirrors
# KubernetesHelper.getLoadBalancerAddress in src/lib/common.js.
gateway_ip() {
  local svc=$1 ns=${2:-$NAMESPACE} tries=30 ip
  for ((i = 0; i < tries; i++)); do
    ip=$(kubectl get svc "$svc" -n "$ns" \
      -o jsonpath='{.status.loadBalancer.ingress[0].ip}{.status.loadBalancer.ingress[0].hostname}' 2>/dev/null)
    if [[ -n "$ip" ]]; then
      echo "$ip"
      return 0
    fi
    sleep 2
  done
  echo "ERROR: no LoadBalancer address for service '$svc' in namespace '$ns'" >&2
  return 1
}

# Finds one Running pod backing a Deployment, by reading the Deployment's own
# selector rather than guessing a label scheme.
pod_for_deployment() {
  local name=$1 ns=${2:-$NAMESPACE} selector
  selector=$(kubectl get deployment "$name" -n "$ns" -o json 2>/dev/null \
    | jq -r '.spec.selector.matchLabels | to_entries | map("\(.key)=\(.value)") | join(",")')
  if [[ -z "$selector" || "$selector" == "null" ]]; then
    echo "ERROR: deployment '$name' not found in namespace '$ns'" >&2
    return 1
  fi
  kubectl get pods -n "$ns" -l "$selector" -o jsonpath='{.items[0].metadata.name}'
}

# Decodes one field (jsonpath-escaped, e.g. 'tls\.crt') from a Secret's `data` map.
secret_field() {
  local secret=$1 ns=$2 field=$3
  kubectl get secret "$secret" -n "$ns" -o jsonpath="{.data.${field}}" | base64 -d
}

# Prints this script's pass/fail summary. Returns non-zero (via the final `exit $?`
# every lab script ends with) if anything failed.
summary() {
  echo ""
  echo "$(basename "$0"): ${PASS} passed, ${FAIL} failed"
  [[ "$FAIL" -eq 0 ]]
}
