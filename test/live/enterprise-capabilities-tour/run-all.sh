#!/usr/bin/env bash
# Runs every enterprise-capabilities-tour lab script in order and summarizes pass/fail
# across the whole tour. See README.md before running this against a live cluster.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1

SCRIPTS=(
  lab-003.sh
  lab-004.sh
  lab-005.sh
  lab-006.sh
  lab-007.sh
  lab-008.sh
  lab-009.sh
  lab-010.sh
  lab-011.sh
  lab-012.sh
  lab-013.sh
  lab-014.sh
)

echo "NOTE: most screens in this walkthrough tear down the previous screen's resources (see"
echo "README.md's 'Resource lifecycle' table) - after a complete, in-order live run, only"
echo "labs 006, 008, and 014 still have their resources live. Failures below are expected"
echo "unless every screen's resources are currently deployed independently of the tour's"
echo "own progression."
echo ""

passed=()
failed=()

for script in "${SCRIPTS[@]}"; do
  echo "=============================================="
  echo "Running $script"
  echo "=============================================="
  if ./"$script"; then
    passed+=("$script")
  else
    failed+=("$script")
  fi
  echo ""
done

echo "=============================================="
echo "enterprise-capabilities-tour: ${#passed[@]}/${#SCRIPTS[@]} labs passed"
echo "=============================================="
if [[ ${#failed[@]} -gt 0 ]]; then
  echo "Failed labs:"
  for script in "${failed[@]}"; do
    echo "  - $script"
  done
  exit 1
fi

exit 0
