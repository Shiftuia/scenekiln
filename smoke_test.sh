#!/usr/bin/env bash
# Smoke test: run AFTER `docker compose up -d --build` (or a restart) to
# confirm the deployed container actually came up healthy. Not a unit
# test - no mocking, hits the real running container.
#
# Usage: ./smoke_test.sh   (run from this service's directory)
set -uo pipefail

SERVICE_NAME="scenekiln"     # == container_name in docker-compose.yml
HEALTH_PORT="9004"           # the port /health listens on INSIDE the container (PORT env, defaults to 9004)
MAX_WAIT_S=30
INTERVAL_S=2

echo "[smoke] waiting for ${SERVICE_NAME} container to report healthy..."

elapsed=0
while [ "$elapsed" -lt "$MAX_WAIT_S" ]; do
    if ! docker inspect -f '{{.State.Running}}' "$SERVICE_NAME" 2>/dev/null | grep -q true; then
        echo "[smoke] FAIL: container '${SERVICE_NAME}' is not running"
        docker logs --tail 50 "$SERVICE_NAME" 2>&1
        exit 1
    fi

    # Node image (not Python) — use node's http module, don't assume curl
    # is installed in the slim base image.
    body=$(docker exec "$SERVICE_NAME" node -e "
const http = require('http');
http.get('http://localhost:${HEALTH_PORT}/health', res => {
  let data = '';
  res.on('data', c => data += c);
  res.on('end', () => { console.log(res.statusCode); console.log(data); });
}).on('error', e => { console.log('ERR', e.message); process.exit(1); });
" 2>/dev/null)

    if echo "$body" | head -1 | grep -q '^200$'; then
        echo "[smoke] PASS: /health returned 200"
        echo "$body" | tail -n +2

        # If a Traefik override is in play, container-internal health isn't
        # enough — the routing labels/network can be wrong even while the
        # app itself is fine (this bit us: 404 at the domain, 200 direct).
        if [ -f docker-compose.override.yml ] && docker ps --format '{{.Names}}' | grep -qx traefik; then
            domain=$(grep -oP "Host\(\`\K[^']*?(?=\`\))" docker-compose.override.yml | head -1)
            if [ -n "$domain" ]; then
                code=$(curl -s -o /dev/null -w '%{http_code}' -H "Host: ${domain}" http://127.0.0.1/ 2>/dev/null)
                if [ "$code" = "200" ]; then
                    echo "[smoke] PASS: Traefik route for ${domain} returned 200"
                else
                    echo "[smoke] FAIL: Traefik route for ${domain} returned ${code:-<no response>} (container is healthy, routing is broken)"
                    exit 1
                fi
            fi
        fi

        exit 0
    fi

    sleep "$INTERVAL_S"
    elapsed=$((elapsed + INTERVAL_S))
done

echo "[smoke] FAIL: /health did not return 200 within ${MAX_WAIT_S}s"
docker logs --tail 50 "$SERVICE_NAME" 2>&1
exit 1
