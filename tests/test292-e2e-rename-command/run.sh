#!/usr/bin/env bash
set -euo pipefail

unset COMMHUB_URL COMMHUB_TOKEN COMMHUB_NODE_ID COMMHUB_NETWORK_ID COMMHUB_ALIAS COMMHUB_AUTH_TOKEN ANET_HUB_URL

PASS=0
FAIL=0
PORT="${COMMHUB_PORT:-9200}"
BASE="http://127.0.0.1:${PORT}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/test292-rename.XXXXXX")"

pass() { PASS=$((PASS + 1)); echo "PASS: $*"; }
fail() { FAIL=$((FAIL + 1)); echo "FAIL: $*" >&2; }

cleanup() {
  local rc=$?
  kill "${SERVER_PID:-}" 2>/dev/null || true
  wait "${SERVER_PID:-}" 2>/dev/null || true
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT

sh /repo/tests/lib/verify-l1-source.sh \
  /repo/tests/test292-e2e-rename-command/run.sh \
  "${SOURCE_COMMIT:-${TEST292_RENAME_SOURCE_COMMIT:-}}" \
  "${RUNSH_BLOB:-}" || exit 1

for script in /repo/tests/docker-e2e.sh /repo/tests/test4-base/run.sh; do
  if grep -Fq 'anet node rename "$NODE_ID" renamed-node' "$script"; then
    pass "wiring: $(basename "$script") uses the canonical rename command"
  else
    fail "wiring: $(basename "$script") still uses the legacy rename command"
  fi
done

for dockerfile in /repo/tests/Dockerfile /repo/tests/test4-base/Dockerfile; do
  if grep -Eq 'apt-get install[^&]*\bprocps\b' "$dockerfile"; then
    pass "environment wiring: $(dirname "$dockerfile" | xargs basename)/$(basename "$dockerfile") installs process inspection"
  else
    fail "environment wiring: $dockerfile cannot satisfy rename fail-closed process inspection"
  fi
done

if [[ $FAIL -ne 0 ]]; then
  echo "RESULT: $PASS passed, $FAIL failed"
  exit 1
fi

mkdir -p "$WORK/home" "$WORK/project"
chmod 700 "$WORK/home"
export HOME="$WORK/home"
cd "$WORK/project"

PORT="$PORT" COMMHUB_DB_PATH="$WORK/commhub.db" bun run /repo/server/src/index.ts >"$WORK/server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 30); do
  curl -fsS "$BASE/health" >/dev/null 2>&1 && break
  sleep 0.2
done
if curl -fsS "$BASE/health" >/dev/null 2>&1; then
  pass "environment: real Hub is healthy"
else
  cat "$WORK/server.log" >&2
  fail "environment: Hub did not become healthy"
  exit 1
fi

anet() { bun run /repo/agent-network/bin/cli.ts "$@"; }

curl -fsS -X POST "$BASE/api/auth/register" -H 'Content-Type: application/json' \
  -d '{"username":"rename-owner","password":"rename-pass-123"}' >/dev/null
anet login --hub "$BASE" --username rename-owner --password rename-pass-123 </dev/null >/dev/null
NETWORK_ID=$(curl -fsS "$BASE/api/networks" -H "Authorization: Bearer $(jq -r .token "$HOME/.anet/config.json")" | jq -r '.networks[0].network_id')
anet network use "$NETWORK_ID" </dev/null >/dev/null
pass "auth: writable network selected"

anet node create test-node --runtime codex-sdk --model gpt-5.4 </dev/null >/dev/null
NODE_ID=$(jq -r .node_id .anet/nodes/test-node/config.json)
RENAME_OUTPUT=$(anet node rename "$NODE_ID" renamed-node </dev/null 2>&1)
if [[ -f .anet/nodes/renamed-node/config.json ]] && \
   [[ ! -e .anet/nodes/test-node ]] && \
   jq -e --arg node_id "$NODE_ID" '.node_name == "renamed-node" and .node_id == $node_id' .anet/nodes/renamed-node/config.json >/dev/null; then
  pass "complete flow: canonical rename updates path, removes old dir, and preserves node_id"
else
  printf '%s\n' "$RENAME_OUTPUT" >&2
  fail "complete flow: canonical rename did not commit cleanly"
fi

set +e
LEGACY_OUTPUT=$(anet rename "$NODE_ID" legacy-rejected </dev/null 2>&1)
LEGACY_RC=$?
set -e
if [[ $LEGACY_RC -ne 0 && ! -e .anet/nodes/legacy-rejected ]]; then
  pass "security/lifecycle: legacy top-level rename command is rejected (rc=$LEGACY_RC)"
else
  printf '%s\n' "$LEGACY_OUTPUT" >&2
  fail "security/lifecycle: legacy top-level rename command unexpectedly succeeded"
fi

anet channel add telegram renamed-node --bot-token fixture-token --allow 999 </dev/null >/dev/null
if [[ -f .anet/nodes/renamed-node/channels/telegram/.env ]] && \
   [[ $(stat -c %a .anet/nodes/renamed-node/channels/telegram/.env) == 600 ]] && \
   jq -e '.channels | index("telegram") != null' .anet/nodes/renamed-node/config.json >/dev/null; then
  pass "complete flow: Telegram config follows the renamed node with mode 0600"
else
  fail "complete flow: Telegram config did not follow the renamed node"
fi

MUTATED="$WORK/docker-e2e-legacy.sh"
cp /repo/tests/docker-e2e.sh "$MUTATED"
sed -i 's/anet node rename "\$NODE_ID" renamed-node/anet rename "\$NODE_ID" renamed-node/' "$MUTATED"
if cmp -s /repo/tests/docker-e2e.sh "$MUTATED"; then
  fail "mutation: canonical rename anchor did not match"
elif grep -Fq 'anet node rename "$NODE_ID" renamed-node' "$MUTATED"; then
  fail "mutation: legacy command still passed the canonical wiring gate"
else
  pass "mutation: restoring the legacy aggregate command turns red"
fi

MUTATED_DOCKERFILE="$WORK/Dockerfile-without-procps"
cp /repo/tests/Dockerfile "$MUTATED_DOCKERFILE"
sed -i 's/ jq procps/ jq/' "$MUTATED_DOCKERFILE"
if cmp -s /repo/tests/Dockerfile "$MUTATED_DOCKERFILE"; then
  fail "mutation: process-inspection package anchor did not match"
elif grep -Eq 'apt-get install[^&]*\bprocps\b' "$MUTATED_DOCKERFILE"; then
  fail "mutation: aggregate environment still passed without process inspection"
else
  pass "mutation: deleting process inspection from the aggregate environment turns red"
fi

echo "RESULT: $PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
