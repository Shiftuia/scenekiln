#!/bin/bash
# Starts the D&D Helper server.
set -euo pipefail

cd "$(dirname "$0")"

if [ -z "${DND_HELPER_OPENROUTER_API_KEY:-}" ] && ! grep -q "^DND_HELPER_OPENROUTER_API_KEY=.\+" .env 2>/dev/null; then
  echo "DND_HELPER_OPENROUTER_API_KEY is not set (checked shell env and .env). Set it in one of those before starting." >&2
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "Installing dependencies..."
  npm install
fi

npm run dev
