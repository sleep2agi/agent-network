#!/bin/bash
set -euo pipefail

PASS=0
FAIL=0

pass() { echo "  ✅ $1"; PASS=$((PASS+1)); }
fail() { echo "  ❌ $1"; FAIL=$((FAIL+1)); }

echo ""
echo "========================================="
echo "  Test 26: Network Scope Regression"
echo "========================================="
echo ""

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$SCRIPT_DIR/../lib/verify-l1-source.sh" "$SCRIPT_DIR/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}" || exit 1

PORT="${COMMHUB_PORT:-9200}"
BASE="http://127.0.0.1:${PORT}"
GLOBAL_TOKEN="${COMMHUB_AUTH_TOKEN:-test-auth-token}"
SERVER_ENTRY="${COMMHUB_SERVER_ENTRY:-/app/server/src/index.ts}"
CLI_ENTRY="${COMMHUB_CLI_ENTRY:-/app/agent-network/bin/cli.ts}"

WORK_TMP=$(mktemp -d)
HOME_DIR="$WORK_TMP/home"
DB_PATH="$WORK_TMP/commhub.db"
mkdir -p "$HOME_DIR"
SERVER_PID=""

cleanup() {
  local rc=$?
  if [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -rf "$WORK_TMP"
  exit "$rc"
}
trap cleanup EXIT

HOME="$HOME_DIR" PORT="$PORT" COMMHUB_DB="$DB_PATH" \
  COMMHUB_AUTH_TOKEN="$GLOBAL_TOKEN" HOST=127.0.0.1 \
  bun run "$SERVER_ENTRY" >"$WORK_TMP/hub.log" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 40); do
  if curl -sf "$BASE/health" | grep -q '"ok":true'; then
    break
  fi
  sleep 0.25
done

if curl -sf "$BASE/health" | grep -q '"ok":true'; then
  pass "server health in Docker"
else
  fail "server failed to start"
  tail -n 40 "$WORK_TMP/hub.log" || true
  exit 1
fi

json_get() {
  python3 -c 'import json,sys
data = json.load(sys.stdin)
cur = data
for key in sys.argv[1].split("."):
    if isinstance(cur, dict):
        cur = cur.get(key, "")
    else:
        cur = ""
        break
print("" if cur is None else cur)' "$1" 2>/dev/null
}

assert_json() {
  local raw="$1"
  local expect_ok="$2"
  local expect_err="${3:-}"
  printf '%s' "$raw" | python3 -c 'import json,sys
expect_ok = sys.argv[1] == "true"
expect_err = sys.argv[2]
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(1)
if d.get("ok") is not expect_ok:
    sys.exit(1)
if expect_err and d.get("error") != expect_err:
    sys.exit(1)
sys.exit(0)' "$expect_ok" "$expect_err"
}

assert_mcp_json() {
  local raw="$1"
  local expect_ok="$2"
  local expect_err="${3:-}"
  printf '%s' "$raw" | python3 -c 'import json,sys
expect_ok = sys.argv[1] == "true"
expect_err = sys.argv[2]
raw = sys.stdin.read()
payload = None
for line in raw.splitlines():
    if line.startswith("data:"):
        try:
            rpc = json.loads(line[5:].strip())
            text = rpc.get("result", {}).get("content", [{}])[0].get("text", "")
            payload = json.loads(text)
            break
        except Exception:
            pass
if payload is None:
    try:
        rpc = json.loads(raw)
        text = rpc.get("result", {}).get("content", [{}])[0].get("text", "")
        payload = json.loads(text)
    except Exception:
        sys.exit(1)
if payload.get("ok") is not expect_ok:
    sys.exit(1)
if expect_err and payload.get("error") != expect_err:
    sys.exit(1)
sys.exit(0)' "$expect_ok" "$expect_err"
}

MCP_INIT='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"scope-test","version":"1.0"}}}'
mcp_call() {
  local token="$1"
  local tool="$2"
  local args="$3"
  curl -s -X POST "$BASE/mcp" \
    -H "Authorization: Bearer $token" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d "$MCP_INIT" >/dev/null 2>&1 || true
  curl -s -X POST "$BASE/mcp" \
    -H "Authorization: Bearer $token" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"$tool\",\"arguments\":$args}}"
}

echo "1. Auth boundary..."
STATUS_CODE=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/api/status")
[ "$STATUS_CODE" = "401" ] && pass "REST /api/status without token is 401" || fail "REST /api/status without token returned $STATUS_CODE"

MSG_UNAUTH=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/api/messages")
[ "$MSG_UNAUTH" = "401" ] && pass "REST /api/messages without token is 401" || fail "REST /api/messages without token returned $MSG_UNAUTH"

COMP_UNAUTH=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/api/completions")
[ "$COMP_UNAUTH" = "401" ] && pass "REST /api/completions without token is 401" || fail "REST /api/completions without token returned $COMP_UNAUTH"

echo ""
echo "2. Setup users and networks..."
curl -s -X POST "$BASE/api/auth/register" -H "Content-Type: application/json" \
  -d '{"username":"scope_admin","password":"pass123456"}' >/dev/null

REG_A=$(curl -s -X POST "$BASE/api/auth/register" -H "Content-Type: application/json" \
  -d '{"username":"scope_a","password":"pass123456"}')
UTOK_A=$(printf '%s' "$REG_A" | json_get "token")
NET_A=$(printf '%s' "$REG_A" | json_get "network_id")
UID_A=$(printf '%s' "$REG_A" | json_get "user.user_id")
ROLE_A=$(printf '%s' "$REG_A" | json_get "user.role")

REG_B=$(curl -s -X POST "$BASE/api/auth/register" -H "Content-Type: application/json" \
  -d '{"username":"scope_b","password":"pass123456"}')
UTOK_B=$(printf '%s' "$REG_B" | json_get "token")
NET_B=$(printf '%s' "$REG_B" | json_get "network_id")
UID_B=$(printf '%s' "$REG_B" | json_get "user.user_id")
ROLE_B=$(printf '%s' "$REG_B" | json_get "user.role")

NTOK_A=$(curl -s -X POST "$BASE/api/auth/node-token" -H "Authorization: Bearer $UTOK_A" -H "Content-Type: application/json" \
  -d "{\"network_id\":\"$NET_A\",\"node_name\":\"alpha-agent\"}" | json_get "token")
NTOK_B=$(curl -s -X POST "$BASE/api/auth/node-token" -H "Authorization: Bearer $UTOK_B" -H "Content-Type: application/json" \
  -d "{\"network_id\":\"$NET_B\",\"node_name\":\"beta-agent\"}" | json_get "token")

[ -n "$UTOK_A" ] && [ -n "$NTOK_A" ] && [ -n "$NET_A" ] && [ -n "$UID_A" ] && [ "$ROLE_A" = "user" ] \
  && [ -n "$UTOK_B" ] && [ -n "$NTOK_B" ] && [ -n "$NET_B" ] && [ -n "$UID_B" ] && [ "$ROLE_B" = "user" ] \
  && pass "registered non-admin users with bound node tokens" \
  || { fail "failed to register users: A=$REG_A B=$REG_B"; exit 1; }

echo ""
echo "3. MCP report_status is scoped by network token..."
RS_A=$(mcp_call "$NTOK_A" "report_status" '{"resume_id":"resume-alpha","alias":"alpha-agent","status":"idle","task":"alpha visible"}')
RS_B=$(mcp_call "$NTOK_B" "report_status" '{"resume_id":"resume-beta","alias":"beta-agent","status":"idle","task":"beta visible"}')
assert_mcp_json "$RS_A" "true" && assert_mcp_json "$RS_B" "true" \
  && pass "MCP report_status accepted for bound network tokens" || fail "MCP report_status failed ($RS_A / $RS_B)"

RS_SPOOF=$(mcp_call "$NTOK_A" "report_status" '{"resume_id":"resume-spoof","alias":"beta-agent","status":"idle"}')
assert_mcp_json "$RS_SPOOF" "false" "alias_identity_mismatch" \
  && pass "MCP report_status mismatched alias rejected (alias_identity_mismatch)" \
  || fail "MCP alias spoof not rejected ($RS_SPOOF)"

STATUS_A=$(curl -s -H "Authorization: Bearer $UTOK_A" "$BASE/api/status")
printf '%s' "$STATUS_A" | grep -q 'alpha-agent' && pass "user A sees own session" || fail "user A missing own session: $STATUS_A"
printf '%s' "$STATUS_A" | grep -q 'beta-agent' && fail "user A can see user B session" || pass "user A cannot see user B session"

STATUS_B=$(curl -s -H "Authorization: Bearer $UTOK_B" "$BASE/api/status")
printf '%s' "$STATUS_B" | grep -q 'beta-agent' && pass "user B sees own session" || fail "user B missing own session: $STATUS_B"
printf '%s' "$STATUS_B" | grep -q 'alpha-agent' && fail "user B can see user A session" || pass "user B cannot see user A session"

CROSS_STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $UTOK_B" "$BASE/api/status?network_id=$NET_A")
[ "$CROSS_STATUS" = "403" ] && pass "cross-network /api/status?network_id=NET_A denied (403)" || fail "cross-network status expected 403 got $CROSS_STATUS"

CROSS_MSGS=$(curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $UTOK_B" "$BASE/api/messages?network_id=$NET_A")
[ "$CROSS_MSGS" = "403" ] && pass "cross-network /api/messages?network_id=NET_A denied (403)" || fail "cross-network messages expected 403 got $CROSS_MSGS"

CROSS_COMPS=$(curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $UTOK_B" "$BASE/api/completions?network_id=$NET_A")
[ "$CROSS_COMPS" = "403" ] && pass "cross-network /api/completions?network_id=NET_A denied (403)" || fail "cross-network completions expected 403 got $CROSS_COMPS"

echo ""
echo "4. MCP inbox, task, broadcast, and completion isolation..."
SEND_A=$(mcp_call "$NTOK_A" "send_task" '{"alias":"alpha-agent","task":"secret-from-alpha"}')
assert_mcp_json "$SEND_A" "true" || fail "send_task failed ($SEND_A)"

INBOX_A=$(mcp_call "$NTOK_A" "get_inbox" '{"alias":"alpha-agent","limit":20}')
INBOX_B_ALPHA_ALIAS=$(mcp_call "$NTOK_B" "get_inbox" '{"alias":"alpha-agent","limit":20}')
printf '%s' "$INBOX_A" | grep -q 'secret-from-alpha' && pass "alpha task visible in alpha inbox" || fail "alpha task missing from alpha inbox ($INBOX_A)"
if assert_mcp_json "$INBOX_B_ALPHA_ALIAS" "false" "inbox_identity_mismatch" && ! printf '%s' "$INBOX_B_ALPHA_ALIAS" | grep -q 'secret-from-alpha'; then
  pass "beta token cannot read alpha inbox by alias (inbox_identity_mismatch)"
else
  fail "beta token alpha inbox check failed ($INBOX_B_ALPHA_ALIAS)"
fi

BCAST_B=$(mcp_call "$NTOK_B" "broadcast" '{"message":"broadcast-from-beta"}')
assert_mcp_json "$BCAST_B" "true" || fail "broadcast failed ($BCAST_B)"
INBOX_A_AFTER_BCAST=$(mcp_call "$NTOK_A" "get_inbox" '{"alias":"alpha-agent","limit":20}')
INBOX_B_AFTER_BCAST=$(mcp_call "$NTOK_B" "get_inbox" '{"alias":"beta-agent","limit":20}')
printf '%s' "$INBOX_A_AFTER_BCAST" | grep -q 'broadcast-from-beta' && fail "beta broadcast leaked to alpha" || pass "beta broadcast did not leak to alpha"
printf '%s' "$INBOX_B_AFTER_BCAST" | grep -q 'broadcast-from-beta' && pass "beta broadcast reaches beta session" || fail "beta broadcast missing from beta ($INBOX_B_AFTER_BCAST)"

COMP_CALL=$(mcp_call "$NTOK_A" "report_completion" '{"alias":"alpha-agent","task":"secret-from-alpha","result":"done-alpha"}')
assert_mcp_json "$COMP_CALL" "true" || fail "report_completion failed ($COMP_CALL)"
COMP_A=$(curl -s -H "Authorization: Bearer $UTOK_A" "$BASE/api/completions")
COMP_B=$(curl -s -H "Authorization: Bearer $UTOK_B" "$BASE/api/completions")
printf '%s' "$COMP_A" | grep -q 'done-alpha' && pass "alpha completion visible to alpha user" || fail "alpha completion missing ($COMP_A)"
printf '%s' "$COMP_B" | grep -q 'done-alpha' && fail "alpha completion leaked to beta user" || pass "alpha completion hidden from beta user"

MSG_A=$(curl -s -H "Authorization: Bearer $UTOK_A" "$BASE/api/messages")
MSG_B=$(curl -s -H "Authorization: Bearer $UTOK_B" "$BASE/api/messages")
printf '%s' "$MSG_A" | grep -q 'secret-from-alpha' && pass "alpha messages include alpha task" || fail "alpha messages missing alpha task ($MSG_A)"
printf '%s' "$MSG_B" | grep -q 'secret-from-alpha' && fail "alpha message leaked to beta REST messages" || pass "alpha message hidden from beta REST messages"

echo ""
echo "5. Viewer cannot escalate or write..."
ADD_VIEWER=$(curl -s -X POST "$BASE/api/networks/$NET_A/members" \
  -H "Authorization: Bearer $UTOK_A" \
  -H "Content-Type: application/json" \
  -d "{\"user_id\":\"$UID_B\",\"role\":\"viewer\"}")
assert_json "$ADD_VIEWER" "true" && pass "added user B as viewer to A network" || fail "could not add viewer: $ADD_VIEWER"

VIEWER_TOKEN=$(curl -s -X POST "$BASE/api/auth/tokens" \
  -H "Authorization: Bearer $UTOK_B" \
  -H "Content-Type: application/json" \
  -d "{\"name\":\"viewer-full\",\"network_id\":\"$NET_A\"}")
assert_json "$VIEWER_TOKEN" "false" "viewer cannot create full-access network tokens" \
  && pass "viewer full-token escalation blocked" || fail "viewer full-token escalation not blocked: $VIEWER_TOKEN"

VIEWER_TASK_BODY="$WORK_TMP/viewer_task.json"
VIEWER_TASK_CODE=$(curl -s -o "$VIEWER_TASK_BODY" -w "%{http_code}" -X POST "$BASE/api/task" \
  -H "Authorization: Bearer $UTOK_B" \
  -H "Content-Type: application/json" \
  -d "{\"alias\":\"alpha-agent\",\"task\":\"viewer-write\",\"network_id\":\"$NET_A\"}")
if [ "$VIEWER_TASK_CODE" = "403" ] && assert_json "$(cat "$VIEWER_TASK_BODY")" "false" "permission_denied"; then
  pass "viewer REST task write blocked (403 permission_denied)"
else
  fail "viewer REST task write expected 403 permission_denied got $VIEWER_TASK_CODE ($(cat "$VIEWER_TASK_BODY"))"
fi

echo ""
echo "6. CLI syntax/build check in Docker..."
if bun build "$CLI_ENTRY" \
  --outdir "$WORK_TMP/cli-build" \
  --target node \
  --packages=external \
  --external '../../server/*' >"$WORK_TMP/cli-build.log" 2>&1; then
  pass "agent-network CLI builds in Docker"
else
  fail "agent-network CLI build failed"
  cat "$WORK_TMP/cli-build.log"
fi

echo ""
echo "========================================="
echo "  Results: $PASS passed, $FAIL failed"
echo "========================================="

[ "$FAIL" -eq 0 ] && exit 0 || exit 1
