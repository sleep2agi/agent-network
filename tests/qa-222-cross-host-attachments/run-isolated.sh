#!/usr/bin/env bash
# Optional two-container integration, using the same immutable image as qa-222.
set -euo pipefail
image="${1:?pass a locally built qa-222 image}"
id=$(docker image inspect --format '{{.Id}}' "$image")
network="qa222-isolated-$$-$RANDOM"
hub="$network-hub"
docker network create --internal "$network" >/dev/null
cleanup() {
  docker rm -f "$hub" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker run --rm -d --cpus=2 --log-driver=none --network "$network" --network-alias isolated-hub \
  --name "$hub" -e NODE_ENV=test -e HOST=0.0.0.0 -e PORT=9238 \
  -e COMMHUB_DB=/tmp/hub.db -e COMMHUB_UPLOADS_DIR=/tmp/hub-only \
  -w /app/server --entrypoint bun "$id" run src/index.ts >/dev/null
docker exec "$hub" curl --retry 15 --retry-delay 1 --retry-connrefused \
  --max-time 3 -fs http://127.0.0.1:9238/health >/dev/null
docker run --rm --init --cpus=2 --user 1000:1000 --network "$network" --read-only \
  --tmpfs /tmp:exec -e HOME=/tmp --entrypoint bun "$id" /app/tests/qa-222-cross-host-attachments/isolated.ts
