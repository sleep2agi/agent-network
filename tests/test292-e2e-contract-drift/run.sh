#!/usr/bin/env bash
set -euo pipefail

unset COMMHUB_URL COMMHUB_TOKEN COMMHUB_NODE_ID COMMHUB_NETWORK_ID COMMHUB_ALIAS COMMHUB_AUTH_TOKEN ANET_HUB_URL

PASS=0
FAIL=0
PORT="${COMMHUB_PORT:-9200}"
BASE="http://127.0.0.1:${PORT}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/test292-contract.XXXXXX")"
HOME="$WORK/home"
mkdir -p "$HOME"
chmod 700 "$HOME"
export HOME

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
  /repo/tests/test292-e2e-contract-drift/run.sh \
  "${SOURCE_COMMIT:-${TEST292_CONTRACT_SOURCE_COMMIT:-}}" \
  "${RUNSH_BLOB:-}" || exit 1

source /repo/tests/lib/response-json.sh

SCRIPT=/repo/tests/docker-e2e.sh

grep -Fq 'anet upgrade --no-auto-self --dry-run' "$SCRIPT" \
  && pass "wiring: upgrade probe is explicitly side-effect free" \
  || fail "wiring: upgrade probe may perform a real self-upgrade"

grep -Fq 'response_json_error_is "$GHOST_REPLY" "reply_task_not_found"' "$SCRIPT" \
  && pass "wiring: ghost reply uses structured SSE/JSON error parsing" \
  || fail "wiring: ghost reply still parses the raw transport as plain JSON"

grep -Fq 'response_json_error_is "$AUTH_MCP_BODY" "master-token auth is deprecated; use admin utok_"' "$SCRIPT" \
  && grep -Fq '[ "$AUTH_MCP_STATUS" = "401" ]' "$SCRIPT" \
  && pass "wiring: legacy master token MCP rejection is exact" \
  || fail "wiring: aggregate still treats the legacy master token as MCP auth"

[[ $(grep -Fc 'has("sse_sessions") | not' "$SCRIPT") -eq 2 ]] \
  && pass "wiring: both anonymous health assertions preserve SSE identity redaction" \
  || fail "wiring: one anonymous health assertion still expects session identities"

grep -Fq '[ "$AUTH_WS_NO" = "404" ]' "$SCRIPT" \
  && pass "wiring: removed tmux WebSocket route expects 404" \
  || fail "wiring: aggregate still treats the removed route as live"

PORT="$PORT" COMMHUB_AUTH_TOKEN="test292-legacy-master-token" COMMHUB_DB_PATH="$WORK/commhub.db" \
  bun run /repo/server/src/index.ts >"$WORK/server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 30); do
  curl -fsS "$BASE/health" >/dev/null 2>&1 && break
  sleep 0.2
done
if ! curl -fsS "$BASE/health" >/dev/null 2>&1; then
  cat "$WORK/server.log" >&2
  fail "real Hub: Hub did not become healthy"
  exit 1
fi

HEALTH=$(curl -fsS "$BASE/health")
if printf '%s' "$HEALTH" | jq -e '.ok == true and (.sse_connections | type == "number") and (has("sse_sessions") | not)' >/dev/null; then
  pass "real Hub: anonymous health exposes count but not session identities"
else
  fail "real Hub: anonymous health contract changed"
fi

WS_STATUS=$(curl -sS -o /dev/null -w '%{http_code}' "$BASE/ws/tmux/nonexistent")
if [[ "$WS_STATUS" == 404 ]]; then
  pass "real Hub: removed tmux WebSocket route is a safe 404"
else
  fail "real Hub: removed tmux WebSocket route returned $WS_STATUS"
fi

LEGACY_MCP_BODY_FILE="$WORK/legacy-mcp-body.txt"
LEGACY_MCP_STATUS=$(curl -sS -o "$LEGACY_MCP_BODY_FILE" -w '%{http_code}' -X POST "$BASE/mcp" \
  -H "Authorization: Bearer test292-legacy-master-token" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test292","version":"1"}}}')
LEGACY_MCP_BODY=$(cat "$LEGACY_MCP_BODY_FILE")
if [[ "$LEGACY_MCP_STATUS" == 401 ]] && \
   response_json_error_is "$LEGACY_MCP_BODY" "master-token auth is deprecated; use admin utok_"; then
  pass "real Hub: legacy master token on /mcp is rejected with 401 and exact error"
else
  printf 'status=%s body=%s\n' "$LEGACY_MCP_STATUS" "$LEGACY_MCP_BODY" >&2
  fail "real Hub: legacy master token on /mcp was not rejected cleanly"
fi

REGISTER=$(curl -fsS -X POST "$BASE/api/auth/register" -H 'Content-Type: application/json' \
  -d '{"username":"contract-owner","password":"contract-pass-123"}')
TOKEN=$(printf '%s' "$REGISTER" | jq -r .token)
NETWORK=$(curl -fsS -X POST "$BASE/api/networks" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"contract-network"}' | jq -r .network_id)

mcp_call() {
  local name=$1 arguments=$2
  curl -fsS -X POST "$BASE/mcp" \
    -H "Authorization: Bearer $TOKEN" \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test292","version":"1"}}}' >/dev/null
  curl -fsS -X POST "$BASE/mcp" \
    -H "Authorization: Bearer $TOKEN" \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -d "$(jq -cn --arg name "$name" --argjson arguments "$arguments" '{jsonrpc:"2.0",id:2,method:"tools/call",params:{name:$name,arguments:$arguments}}')"
}

INIT=$(curl -fsS -X POST "$BASE/mcp" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":3,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test292","version":"1"}}}')
if declare -F response_json_has_result >/dev/null && response_json_has_result "$INIT"; then
  pass "real Hub: structured predicate accepts MCP initialize result"
else
  fail "real Hub: no structured MCP result predicate"
fi

GHOST=$(mcp_call send_reply "$(jq -cn --arg network "$NETWORK" '{alias:"nobody",text:"ghost",in_reply_to:"missing-task",from_session:"contract-owner",network_id:$network}')")
if declare -F response_json_error_is >/dev/null && response_json_error_is "$GHOST" reply_task_not_found; then
  pass "real Hub: structured predicate recognizes exact ghost-reply error"
else
  printf '%s\n' "$GHOST" >&2
  fail "real Hub: exact ghost-reply error was not recognized"
fi

strict_helper_check() {
  local helper=$1
  (
    source "$helper"
    if response_json_has_result 'event: message
data: {"jsonrpc":"2.0","id":1}'; then
      return 1
    fi
    if response_json_error_is 'event: message
data: {"error":"permission_denied","jsonrpc":"2.0","id":2}' reply_task_not_found; then
      return 1
    fi
    return 0
  )
}

if declare -F response_json_has_result >/dev/null && declare -F response_json_error_is >/dev/null && \
   strict_helper_check /repo/tests/lib/response-json.sh; then
  pass "negative controls: absent result and wrong error stay rejected"
else
  fail "negative controls: structured predicates are missing or fail open"
fi

RESULT_MUTANT="$WORK/result-mutant.sh"
cp /repo/tests/lib/response-json.sh "$RESULT_MUTANT"
sed -i 's/and "result" in value/and True/' "$RESULT_MUTANT"
if cmp -s /repo/tests/lib/response-json.sh "$RESULT_MUTANT"; then
  fail "mutation: result predicate anchor did not match"
elif strict_helper_check "$RESULT_MUTANT"; then
  fail "mutation: accepting a response without result stayed green"
else
  pass "mutation: accepting a response without result turns red"
fi

ERROR_MUTANT="$WORK/error-mutant.sh"
cp /repo/tests/lib/response-json.sh "$ERROR_MUTANT"
sed -i 's/value.get("error") == expected/value.get("error") is not None/' "$ERROR_MUTANT"
if cmp -s /repo/tests/lib/response-json.sh "$ERROR_MUTANT"; then
  fail "mutation: exact error predicate anchor did not match"
elif strict_helper_check "$ERROR_MUTANT"; then
  fail "mutation: accepting any error code stayed green"
else
  pass "mutation: accepting any error code turns red"
fi

echo "RESULT: $PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
