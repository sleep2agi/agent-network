#!/usr/bin/env bash
set -euo pipefail

unset COMMHUB_URL COMMHUB_TOKEN COMMHUB_NODE_ID COMMHUB_NETWORK_ID COMMHUB_ALIAS COMMHUB_AUTH_TOKEN ANET_HUB_URL

PASS=0
FAIL=0
PORT="${COMMHUB_PORT:-9200}"
BASE="http://127.0.0.1:${PORT}"
AUTH_TOKEN="test14-legacy-master-token"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/test14-agent-node.XXXXXX")"
HOME="$WORK/home"
mkdir -p "$HOME" "${WORK}/.anet/nodes/real-bot" "${WORK}/.anet/nodes/mut-bot"
chmod 700 "$HOME"
export HOME

NODE_LOG="${WORK}/agent-node.log"
SERVER_LOG="${WORK}/server.log"

pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1" >&2; FAIL=$((FAIL + 1)); }

cleanup() {
  local rc=$?
  for pid in "${AGENT_PID:-}" "${MUT_AGENT_PID:-}" "${SERVER_PID:-}" "${MUT_SERVER_PID:-}" "${MOCK_VENDOR_PID:-}"; do
    if [[ -n "$pid" ]]; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT

sh /app/tests/lib/verify-l1-source.sh \
  /app/tests/test14-agent-node/run.sh \
  "${SOURCE_COMMIT:-}" \
  "${RUNSH_BLOB:-}" || exit 1

source /app/tests/lib/response-json.sh

# Deterministic loopback HTTP/1.1 401 responder so claude-agent-sdk fails fast
# under --network none when processing the dispatched integration task.
MOCK_VENDOR_PORT_FILE="$WORK/mock-vendor.port"
python3 - "$MOCK_VENDOR_PORT_FILE" <<'PY' >"$WORK/mock-vendor.log" 2>&1 &
import http.server, json, socketserver, sys

BODY = json.dumps({
    "type": "error",
    "error": {"type": "authentication_error", "message": "test14-no-real-call"},
}).encode()

class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def _reply(self):
        length = int(self.headers.get("Content-Length", "0") or 0)
        if length > 0:
            self.rfile.read(length)
        self.send_response(401)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(BODY)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(BODY)
    do_GET = do_POST = do_PUT = do_DELETE = _reply
    def log_message(self, *args):
        pass

class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True

srv = Server(("127.0.0.1", 0), Handler)
with open(sys.argv[1], "w", encoding="utf-8") as fh:
    fh.write(str(srv.server_address[1]))
srv.serve_forever()
PY
MOCK_VENDOR_PID=$!
for _ in $(seq 1 30); do
  [[ -s "$MOCK_VENDOR_PORT_FILE" ]] && break
  sleep 0.1
done
MOCK_VENDOR_PORT="$(cat "$MOCK_VENDOR_PORT_FILE")"
export ANTHROPIC_BASE_URL="http://127.0.0.1:${MOCK_VENDOR_PORT}"

api_curl() {
  local token="$1"
  shift
  curl -fsS -H "Authorization: Bearer ${token}" "$@"
}

mcp_call() {
  local base="$1"
  local token="$2"
  local tool="$3"
  local args="$4"
  curl -fsS -X POST "${base}/mcp" \
    -H "Authorization: Bearer ${token}" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test14","version":"1"}}}' >/dev/null
  curl -fsS -X POST "${base}/mcp" \
    -H "Authorization: Bearer ${token}" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d "$(jq -cn --arg tool "$tool" --argjson args "$args" '{jsonrpc:"2.0",id:2,method:"tools/call",params:{name:$tool,arguments:$args}}')"
}

status_for_alias() {
  local base="$1"
  local token="$2"
  local target_alias="$3"
  api_curl "$token" "${base}/api/status" | python3 -c '
import json, sys
alias = sys.argv[1]
doc = json.load(sys.stdin)
s = next((x for x in doc.get("sessions", []) if x.get("alias") == alias), None)
print(s.get("status", "") if s else "")
' "$target_alias"
}

echo ""
echo "========================================="
echo "  agent-node Real Integration Test"
echo "========================================="
echo ""

echo "1. Starting server with isolated DB..."
PORT="$PORT" COMMHUB_AUTH_TOKEN="${AUTH_TOKEN}" COMMHUB_DB_PATH="${WORK}/commhub.db" \
  bun run /app/server/src/index.ts >"${SERVER_LOG}" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 120); do
  curl -sf -o /dev/null --max-time 2 "${BASE}/health" && break
  sleep 0.25
done
HEALTH=$(curl -s "${BASE}/health" 2>/dev/null || true)
if printf '%s' "$HEALTH" | jq -e '.ok == true' >/dev/null 2>&1; then
  pass "server started"
else
  cat "${SERVER_LOG}" >&2
  fail "server failed"
  exit 1
fi
echo ""

echo "2. Register user, verify auth boundaries, and create ntok_..."
UNAUTH_STATUS=$(curl -sS -o /dev/null -w '%{http_code}' "${BASE}/api/status")
if [[ "$UNAUTH_STATUS" == "401" ]]; then
  pass "unauthenticated /api/status rejected with 401"
else
  fail "unauthenticated /api/status returned ${UNAUTH_STATUS} (expected 401)"
fi

LEGACY_BODY_FILE="$WORK/legacy-mcp.txt"
LEGACY_STATUS=$(curl -sS -o "$LEGACY_BODY_FILE" -w '%{http_code}' -X POST "${BASE}/mcp" \
  -H "Authorization: Bearer ${AUTH_TOKEN}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test14","version":"1"}}}')
LEGACY_BODY=$(cat "$LEGACY_BODY_FILE")
if [[ "$LEGACY_STATUS" == "401" ]] && \
   response_json_error_is "$LEGACY_BODY" "master-token auth is deprecated; use admin utok_"; then
  pass "legacy master-token rejected on /mcp with 401"
else
  printf 'status=%s body=%s\n' "$LEGACY_STATUS" "$LEGACY_BODY" >&2
  fail "legacy master-token was not rejected cleanly on /mcp"
fi

REGISTER=$(curl -fsS -X POST "${BASE}/api/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"username":"realbotuser","password":"test123456","email":"realbot@example.com"}')
printf '%s' "$REGISTER" | jq -e '.ok == true' >/dev/null \
  && pass "register succeeded" || { echo "$REGISTER" >&2; fail "register failed"; exit 1; }
UTOK=$(printf '%s' "$REGISTER" | jq -r '.token // empty')
NET_ID=$(printf '%s' "$REGISTER" | jq -r '.network_id // empty')
[[ "$UTOK" == utok_* ]] && pass "utok received" || { fail "utok missing"; exit 1; }
[[ -n "$NET_ID" ]] && pass "network_id received" || { fail "network_id missing"; exit 1; }

NODE_TOKEN_RESP=$(curl -fsS -X POST "${BASE}/api/auth/node-token" \
  -H "Authorization: Bearer ${UTOK}" \
  -H "Content-Type: application/json" \
  -d "{\"network_id\":\"${NET_ID}\",\"node_name\":\"real-bot\"}")
printf '%s' "$NODE_TOKEN_RESP" | jq -e '.ok == true' >/dev/null \
  && pass "node-token created" || { echo "$NODE_TOKEN_RESP" >&2; fail "node-token failed"; exit 1; }
NTOK=$(printf '%s' "$NODE_TOKEN_RESP" | jq -r '.token // empty')
NODE_ID=$(printf '%s' "$NODE_TOKEN_RESP" | jq -r '.node_id // empty')
[[ "$NTOK" == ntok_* ]] && pass "ntok received" || { fail "ntok missing"; exit 1; }
if [[ -z "$NODE_ID" ]]; then
  NODE_ID="n_test14realbot"
fi
echo ""

echo "3. Writing config.json for agent-node..."
CFG_PATH="${WORK}/.anet/nodes/real-bot/config.json"
cat > "$CFG_PATH" <<EOF
{
  "alias": "real-bot",
  "node_name": "real-bot",
  "node_id": "${NODE_ID}",
  "runtime": "claude-agent-sdk",
  "model": "claude-sonnet-4-6",
  "hub": "${BASE}",
  "token": "${NTOK}",
  "network_id": "${NET_ID}"
}
EOF
chmod 600 "$CFG_PATH"
[[ -f "$CFG_PATH" ]] && pass "config.json written (0600)" || { fail "config.json missing"; exit 1; }
echo ""

echo "4. Starting real agent-node..."
cd "${WORK}"
CLAUDE_CODE_MAX_RETRIES=0 ANTHROPIC_API_KEY="test14-no-real-call" \
  agent-node --config "$CFG_PATH" --alias real-bot --runtime claude-agent-sdk >"${NODE_LOG}" 2>&1 &
AGENT_PID=$!
STARTED=0
for _ in $(seq 1 60); do
  if grep -q "启动" "${NODE_LOG}" 2>/dev/null && grep -q "已注册到 CommHub" "${NODE_LOG}" 2>/dev/null; then
    STARTED=1
    break
  fi
  sleep 0.25
done
if [[ "$STARTED" -eq 1 ]]; then
  pass "agent-node started and registered"
else
  cat "${NODE_LOG}" >&2 || true
  fail "agent-node did not start/register"
  exit 1
fi
echo ""

echo "5. Verify /api/status shows real-bot idle and ntok_ cannot impersonate another alias..."
STATUS_ONLINE=""
for _ in $(seq 1 40); do
  STATUS_ONLINE=$(status_for_alias "$BASE" "$UTOK" "real-bot")
  [[ "$STATUS_ONLINE" == "idle" ]] && break
  sleep 0.25
done
if [[ "$STATUS_ONLINE" == "idle" ]]; then
  pass "real-bot online (idle) in /api/status"
else
  cat "${NODE_LOG}" >&2 || true
  fail "real-bot not online (status=${STATUS_ONLINE:-missing})"
fi

IMPERSONATE_RESP=$(mcp_call "$BASE" "$NTOK" "report_status" \
  "$(jq -cn --arg node_id "$NODE_ID" '{resume_id:"imp-1",alias:"impersonated-bot",node_id:$node_id,status:"idle"}')")
if response_json_error_is "$IMPERSONATE_RESP" "alias_identity_mismatch"; then
  pass "ntok_ alias impersonation rejected with alias_identity_mismatch"
else
  printf '%s\n' "$IMPERSONATE_RESP" >&2
  fail "ntok_ alias impersonation was not rejected"
fi
echo ""

echo "6. Send task to real-bot via MCP..."
SEND=$(mcp_call "$BASE" "$UTOK" "send_task" \
  "$(jq -cn --arg net "$NET_ID" '{alias:"real-bot",task:"real integration task",network_id:$net}')")
if response_json_ok "$SEND"; then
  pass "send_task accepted"
else
  printf '%s\n' "$SEND" >&2
  fail "send_task failed"
fi
echo ""

echo "7. Verify agent-node entered processing path and handled offline 401 cleanly..."
SAW_PROCESSING=0
SAW_RUNTIME_ERR=0
for _ in $(seq 1 80); do
  grep -q "processing" "${NODE_LOG}" 2>/dev/null && SAW_PROCESSING=1
  grep -Eq "test14-no-real-call|authentication_error|401|errored|all [0-9]+ attempts failed|claude.*错误" "${NODE_LOG}" 2>/dev/null && SAW_RUNTIME_ERR=1
  if [[ "$SAW_PROCESSING" -eq 1 && "$SAW_RUNTIME_ERR" -eq 1 ]]; then
    break
  fi
  sleep 0.25
done
if [[ "$SAW_PROCESSING" -eq 1 ]]; then
  pass "agent-node entered processing path"
else
  cat "${NODE_LOG}" >&2 || true
  fail "processing log missing"
fi
if [[ "$SAW_RUNTIME_ERR" -eq 1 ]]; then
  pass "claude-agent-sdk runtime attempted and surfaced expected offline 401 error"
else
  cat "${NODE_LOG}" >&2 || true
  fail "runtime error log missing"
fi
echo ""

echo "8. Verify startup showed user/network info..."
grep -q "user:    realbotuser" "${NODE_LOG}" \
  && pass "startup displayed user info" || { cat "${NODE_LOG}" >&2; fail "user info missing"; }
grep -q "network:" "${NODE_LOG}" \
  && pass "startup displayed network info" || { cat "${NODE_LOG}" >&2; fail "network info missing"; }
echo ""

echo "9. Stop agent-node cleanly (SIGTERM)..."
kill -TERM "${AGENT_PID}" 2>/dev/null || true
wait "${AGENT_PID}" 2>/dev/null || true
AGENT_PID=""
pass "agent-node process stopped"
echo ""

echo "10. Verify /api/status shows offline..."
STATUS_OFFLINE=""
for _ in $(seq 1 40); do
  STATUS_OFFLINE=$(status_for_alias "$BASE" "$UTOK" "real-bot")
  [[ "$STATUS_OFFLINE" == "offline" ]] && break
  sleep 0.25
done
if [[ "$STATUS_OFFLINE" == "offline" ]]; then
  pass "real-bot offline after stop"
else
  cat "${NODE_LOG}" >&2 || true
  fail "real-bot not offline (status=${STATUS_OFFLINE:-missing})"
fi
echo ""

echo "11. Live mutation 1: disabling ntok_ alias_identity_mismatch guard turns identity check red..."
MUT_SERVER_DIR="${WORK}/mut-server"
cp -a /app/server "$MUT_SERVER_DIR"
sed -i 's/if (callerTokenIsNetwork && callerAlias && !canonical\.renamed && effectiveAlias !== callerAlias) {/if (false \&\& callerTokenIsNetwork \&\& callerAlias \&\& !canonical.renamed \&\& effectiveAlias !== callerAlias) {/' "$MUT_SERVER_DIR/src/tools.ts"
if cmp -s /app/server/src/tools.ts "$MUT_SERVER_DIR/src/tools.ts"; then
  fail "mutation 1: alias_identity_mismatch anchor did not match"
else
  MUT_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
  MUT_BASE="http://127.0.0.1:${MUT_PORT}"
  PORT="$MUT_PORT" COMMHUB_DB_PATH="${WORK}/mut-commhub.db" \
    bun run "$MUT_SERVER_DIR/src/index.ts" >"${WORK}/mut-server.log" 2>&1 &
  MUT_SERVER_PID=$!
  for _ in $(seq 1 80); do
    curl -sf -o /dev/null --max-time 2 "${MUT_BASE}/health" && break
    sleep 0.25
  done
  MUT_REG=$(curl -fsS -X POST "${MUT_BASE}/api/auth/register" \
    -H "Content-Type: application/json" \
    -d '{"username":"mutowner","password":"mutpassword123"}')
  MUT_UTOK=$(printf '%s' "$MUT_REG" | jq -r '.token')
  MUT_NET=$(printf '%s' "$MUT_REG" | jq -r '.network_id')
  MUT_NT_RESP=$(curl -fsS -X POST "${MUT_BASE}/api/auth/node-token" \
    -H "Authorization: Bearer ${MUT_UTOK}" \
    -H "Content-Type: application/json" \
    -d "{\"network_id\":\"${MUT_NET}\",\"node_name\":\"real-bot\"}")
  MUT_NTOK=$(printf '%s' "$MUT_NT_RESP" | jq -r '.token')
  MUT_NODE_ID=$(printf '%s' "$MUT_NT_RESP" | jq -r '.node_id // "n_mutbot"')
  MUT_IMP_RESP=$(mcp_call "$MUT_BASE" "$MUT_NTOK" "report_status" \
    "$(jq -cn --arg node_id "$MUT_NODE_ID" '{resume_id:"mut-imp-1",alias:"impersonated-bot",node_id:$node_id,status:"idle"}')")
  kill "${MUT_SERVER_PID}" 2>/dev/null || true
  wait "${MUT_SERVER_PID}" 2>/dev/null || true
  MUT_SERVER_PID=""
  if response_json_error_is "$MUT_IMP_RESP" "alias_identity_mismatch"; then
    printf '%s\n' "$MUT_IMP_RESP" >&2
    fail "mutation 1: disabled alias_identity_mismatch guard still refused"
  elif response_json_ok "$MUT_IMP_RESP"; then
    pass "mutation 1: disabling ntok_ alias guard turns identity assertion red (impersonation escaped)"
  else
    printf '%s\n' "$MUT_IMP_RESP" >&2
    fail "mutation 1: unexpected mutated response"
  fi
fi
echo ""

echo "12. Live mutation 2: skipping shutdown reportStatus(\"offline\") turns offline convergence check red..."
MUT_NODE_ROOT="${WORK}/mut-node"
mkdir -p "$MUT_NODE_ROOT"
ln -s /app/contracts "$MUT_NODE_ROOT/contracts"
ln -s /app/server "$MUT_NODE_ROOT/server"
cp -a /app/agent-node "$MUT_NODE_ROOT/agent-node"
sed -i 's/^  await reportStatus("offline")\.catch(() => {});$/  \/\* mutated: skip shutdown offline report \*\//' "$MUT_NODE_ROOT/agent-node/src/cli.ts"
if cmp -s /app/agent-node/src/cli.ts "$MUT_NODE_ROOT/agent-node/src/cli.ts"; then
  fail "mutation 2: shutdown offline report anchor did not match"
else
  MUT_BOT_RESP=$(curl -fsS -X POST "${BASE}/api/auth/node-token" \
    -H "Authorization: Bearer ${UTOK}" \
    -H "Content-Type: application/json" \
    -d "{\"network_id\":\"${NET_ID}\",\"node_name\":\"mut-bot\"}")
  MUT_BOT_NTOK=$(printf '%s' "$MUT_BOT_RESP" | jq -r '.token')
  MUT_BOT_ID=$(printf '%s' "$MUT_BOT_RESP" | jq -r '.node_id // "n_test14mutbot"')
  MUT_CFG="${WORK}/.anet/nodes/mut-bot/config.json"
  cat > "$MUT_CFG" <<EOF
{
  "alias": "mut-bot",
  "node_name": "mut-bot",
  "node_id": "${MUT_BOT_ID}",
  "runtime": "claude-agent-sdk",
  "model": "claude-sonnet-4-6",
  "hub": "${BASE}",
  "token": "${MUT_BOT_NTOK}",
  "network_id": "${NET_ID}"
}
EOF
  chmod 600 "$MUT_CFG"
  MUT_NODE_LOG="${WORK}/mut-agent-node.log"
  CLAUDE_CODE_MAX_RETRIES=0 ANTHROPIC_API_KEY="test14-no-real-call" \
    bun run "$MUT_NODE_ROOT/agent-node/src/cli.ts" --config "$MUT_CFG" --alias mut-bot --runtime claude-agent-sdk >"${MUT_NODE_LOG}" 2>&1 &
  MUT_AGENT_PID=$!
  MUT_ONLINE=""
  for _ in $(seq 1 60); do
    MUT_ONLINE=$(status_for_alias "$BASE" "$UTOK" "mut-bot")
    [[ "$MUT_ONLINE" == "idle" ]] && break
    sleep 0.25
  done
  if [[ "$MUT_ONLINE" != "idle" ]]; then
    cat "${MUT_NODE_LOG}" >&2 || true
    fail "mutation 2: mutated agent-node never came online"
  else
    kill -TERM "${MUT_AGENT_PID}" 2>/dev/null || true
    wait "${MUT_AGENT_PID}" 2>/dev/null || true
    MUT_AGENT_PID=""
    sleep 0.5
    MUT_AFTER=$(status_for_alias "$BASE" "$UTOK" "mut-bot")
    if [[ "$MUT_AFTER" == "offline" ]]; then
      fail "mutation 2: mut-bot still converged to offline despite skipping shutdown report"
    else
      pass "mutation 2: skipping shutdown offline report leaves status=${MUT_AFTER:-missing} (turns offline assertion red)"
    fi
  fi
fi
echo ""

echo "========================================="
echo "Result: ${PASS} passed, ${FAIL} failed"
echo "========================================="

[[ "${FAIL}" -eq 0 ]]
