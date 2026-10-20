#!/usr/bin/env bash
set -euo pipefail

# Usage: scripts/test-local.sh [npm-script]
# Defaults to "test"; pass "test:coverage" to run the c8-instrumented suite.
# Postgres/MinIO are raised by the npm script itself (scripts/test-containers.ts,
# testcontainers) — same request path as CI, no manual container here anymore.
npm_script="${1:-test}"
if [ "$npm_script" = "test" ] || [ "$npm_script" = "test:coverage" ]; then
  # Typecheck first so strictness regressions surface in seconds, not after
  # a full container-backed suite.
  npm run typecheck
  # Same rationale for lint.
  npm run lint
fi
exec npm run "$npm_script"

