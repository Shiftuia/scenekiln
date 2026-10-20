#!/usr/bin/env bash
set -euo pipefail

# Unit slice of `npm test`: every *.test.ts file that never imports
# testing/test-db.js, i.e. doesn't need Postgres. Runs in seconds for fast
# local iteration; `npm test` (the full suite) is still the pre-commit gate.
#
# config.ts requires DATABASE_URL at import time even for files that never
# open a connection, so a placeholder value (never dialed) satisfies that.
files=$(grep -rL 'test-db\.js' --include='*.test.ts' --include='*.test.tsx' src public-src/src)
exec env DATABASE_URL="${DATABASE_URL:-postgresql://unit-tests-do-not-connect/unused}" \
  NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=1536}" \
  tsx --tsconfig public-src/tsconfig.json --import ./src/testing/offline-network-guard.ts --test --test-concurrency=2 $files
