#!/usr/bin/env bash
# scripts/verify-checks.sh
#
# Verify required CI job results passed via environment variables:
#   LINT_RESULT      must be "success"
#   DISCOVER_RESULT  must be "success"
#   TEST_RESULT      must be "success" or "skipped"
#   SWAMP_RESULT     must be "success" or "skipped"
set -euo pipefail

failed=0

if [ "${LINT_RESULT:-}" != "success" ]; then
  echo "::error::lint job ended with status: ${LINT_RESULT:-<unset>}"
  failed=1
fi

if [ "${DISCOVER_RESULT:-}" != "success" ]; then
  echo "::error::discover job ended with status: ${DISCOVER_RESULT:-<unset>}"
  failed=1
fi

if [ "${TEST_RESULT:-}" != "success" ] && [ "${TEST_RESULT:-}" != "skipped" ]; then
  echo "::error::test job ended with status: ${TEST_RESULT:-<unset>}"
  failed=1
fi

if [ "${SWAMP_RESULT:-}" != "success" ] && [ "${SWAMP_RESULT:-}" != "skipped" ]; then
  echo "::error::swamp job ended with status: ${SWAMP_RESULT:-<unset>}"
  failed=1
fi

exit "$failed"
