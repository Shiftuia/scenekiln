#!/usr/bin/env bash
set -euo pipefail

# Deploy entrypoint for scenekiln (app only).
# postgres is digest-pinned to the running image and must not be recreated;
# --no-deps keeps the app redeploy strictly app-scoped.
cd "$(dirname "$0")/.."

echo "[deploy] Building and starting scenekiln (app only)..."
docker compose -p scenekiln up -d --build --no-deps scenekiln

echo "[deploy] Waiting for scenekiln container to report healthy..."
MAX_WAIT_S=120
INTERVAL_S=2
elapsed=0
status=""
while [ "$elapsed" -lt "$MAX_WAIT_S" ]; do
    status=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' scenekiln 2>/dev/null || true)
    if [ "$status" = "healthy" ]; then
        echo "[deploy] scenekiln is healthy"
        break
    fi
    if [ "$(docker inspect -f '{{.State.Running}}' scenekiln 2>/dev/null || echo false)" != "true" ]; then
        echo "[deploy] FAIL: container 'scenekiln' is not running"
        docker logs --tail 50 scenekiln 2>&1 || true
        exit 1
    fi
    sleep "$INTERVAL_S"
    elapsed=$((elapsed + INTERVAL_S))
done
if [ "$status" != "healthy" ]; then
    echo "[deploy] FAIL: scenekiln did not become healthy within ${MAX_WAIT_S}s (current status: ${status:-unknown})"
    docker logs --tail 50 scenekiln 2>&1 || true
    exit 1
fi

# Optional Traefik probe: DEPLOY_PROBE_HOSTS="host-a host-b" (space-separated Host headers).
if [ -n "${DEPLOY_PROBE_HOSTS:-}" ]; then
    echo "[deploy] Probing Traefik routes (LAN basic-auth baseline must hold)..."
    for probe_host in $DEPLOY_PROBE_HOSTS; do
        code=$(curl -sk -o /dev/null -w '%{http_code}' -H "Host: ${probe_host}" http://127.0.0.1/health)
        echo "${probe_host} /health: ${code}"
    done
fi

echo "[deploy] scenekiln deployed successfully."
