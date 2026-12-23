#!/bin/bash
set -euo pipefail
PASS=0; FAIL=0
pass() { echo "  ✅ $1"; PASS=$((PASS+1)); }
fail() { echo "  ❌ $1"; FAIL=$((FAIL+1)); }

echo ""
echo "========================================="
echo "  Layer 4 Permissions + Quota Tests"
echo "========================================="
echo ""

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$SCRIPT_DIR/../lib/verify-l1-source.sh" "$SCRIPT_DIR/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}" || exit 1

PORT="${COMMHUB_PORT:-9200}"
BASE="http://127.0.0.1:${PORT}"
SERVER_ENTRY="${COMMHUB_SERVER_ENTRY:-/app/server/src/index.ts}"
WORK_TMP=$(mktemp -d)
HUB_PID=""
cleanup() {
  if [ -n "$HUB_PID" ]; then
    kill "$HUB_PID" 2>/dev/null || true
    wait "$HUB_PID" 2>/dev/null || true
  fi
  rm -rf "$WORK_TMP"
}
trap cleanup EXIT

PORT="$PORT" COMMHUB_AUTH_TOKEN="${COMMHUB_AUTH_TOKEN:-test-auth-token}" \
  bun run "$SERVER_ENTRY" &
HUB_PID=$!
for i in $(seq 1 30); do
  curl -sf "$BASE/health" >/dev/null 2>&1 && break
  sleep 0.5
done
curl -sf "$BASE/health" >/dev/null 2>&1 || { echo "❌ server failed to start"; exit 1; }

json_get() {
  python3 -c 'import json,sys; data=json.load(sys.stdin); path=sys.argv[1].split("."); cur=data
for key in path:
    if isinstance(cur, dict):
        cur=cur.get(key, "")
    else:
        cur=""
        break
print("" if cur is None else cur)' "$1" 2>/dev/null
}

# Assert exact JSON ok flag and optional exact error string (or error prefix when $3=prefix).
assert_json() {
  local raw="$1"
  local expect_ok="$2"
  local expect_err="${3:-}"
  local mode="${4:-exact}"
  printf '%s' "$raw" | python3 -c 'import json,sys
expect_ok = sys.argv[1] == "true"
expect_err = sys.argv[2]
mode = sys.argv[3]
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(1)
if d.get("ok") is not expect_ok:
    sys.exit(1)
if expect_err:
    err = d.get("error", "")
    if mode == "prefix":
        if not isinstance(err, str) or not err.startswith(expect_err):
            sys.exit(1)
    else:
        if err != expect_err:
            sys.exit(1)
sys.exit(0)' "$expect_ok" "$expect_err" "$mode"
}

# Parse MCP SSE response and assert exact inner JSON tool payload ok flag and optional exact error code.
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
        except Exception:
            continue
        content = ((rpc.get("result") or {}).get("content") or [])
        if content and isinstance(content[0], dict) and isinstance(content[0].get("text"), str):
            try:
                payload = json.loads(content[0]["text"])
            except Exception:
                sys.exit(1)
            break
if not isinstance(payload, dict):
    sys.exit(1)
if payload.get("ok") is not expect_ok:
    sys.exit(1)
if expect_err and payload.get("error") != expect_err:
    sys.exit(1)
sys.exit(0)' "$expect_ok" "$expect_err"
}

http_call() {
  local out_file="$1"
  shift
  curl -s -o "$out_file" -w "%{http_code}" "$@"
}

mcp_init='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"perm-test","version":"1.0"}}}'
mcp_report_status() {
  local token="$1"
  local resume_id="$2"
  local alias="$3"
  curl -s -X POST "$BASE/mcp" \
    -H "Authorization: Bearer $token" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d "$mcp_init" > /dev/null 2>&1
  curl -s -X POST "$BASE/mcp" \
    -H "Authorization: Bearer $token" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"report_status\",\"arguments\":{\"resume_id\":\"$resume_id\",\"alias\":\"$alias\",\"status\":\"idle\",\"task\":\"ready\"}}}"
}
mcp_send_task() {
  local token="$1"
  local alias="$2"
  local task="$3"
  local net="$4"
  local from_session="$5"
  curl -s -X POST "$BASE/mcp" \
    -H "Authorization: Bearer $token" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d "$mcp_init" > /dev/null 2>&1
  curl -s -X POST "$BASE/mcp" \
    -H "Authorization: Bearer $token" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"send_task\",\"arguments\":{\"alias\":\"$alias\",\"task\":\"$task\",\"from_session\":\"$from_session\",\"network_id\":\"$net\"}}}"
}

echo "1. Register users..."
OWNER_REG=$(curl -s -X POST "$BASE/api/auth/register" -H "Content-Type: application/json" -d '{"username":"owner","password":"test123456"}')
MEMBER_REG=$(curl -s -X POST "$BASE/api/auth/register" -H "Content-Type: application/json" -d '{"username":"member","password":"test123456"}')
ADMIN_REG=$(curl -s -X POST "$BASE/api/auth/register" -H "Content-Type: application/json" -d '{"username":"adminuser","password":"test123456"}')
VIEWER_REG=$(curl -s -X POST "$BASE/api/auth/register" -H "Content-Type: application/json" -d '{"username":"viewer","password":"test123456"}')
GUEST_REG=$(curl -s -X POST "$BASE/api/auth/register" -H "Content-Type: application/json" -d '{"username":"guest","password":"test123456"}')

OWNER_ID=$(echo "$OWNER_REG" | json_get "user.user_id")
MEMBER_ID=$(echo "$MEMBER_REG" | json_get "user.user_id")
ADMIN_ID=$(echo "$ADMIN_REG" | json_get "user.user_id")
VIEWER_ID=$(echo "$VIEWER_REG" | json_get "user.user_id")
GUEST_ID=$(echo "$GUEST_REG" | json_get "user.user_id")

OWNER_LOGIN=$(curl -s -X POST "$BASE/api/auth/login" -H "Content-Type: application/json" -d '{"username":"owner","password":"test123456"}')
MEMBER_LOGIN=$(curl -s -X POST "$BASE/api/auth/login" -H "Content-Type: application/json" -d '{"username":"member","password":"test123456"}')
ADMIN_LOGIN=$(curl -s -X POST "$BASE/api/auth/login" -H "Content-Type: application/json" -d '{"username":"adminuser","password":"test123456"}')
VIEWER_LOGIN=$(curl -s -X POST "$BASE/api/auth/login" -H "Content-Type: application/json" -d '{"username":"viewer","password":"test123456"}')
GUEST_LOGIN=$(curl -s -X POST "$BASE/api/auth/login" -H "Content-Type: application/json" -d '{"username":"guest","password":"test123456"}')

OWNER_TOKEN=$(echo "$OWNER_LOGIN" | json_get "token")
MEMBER_TOKEN=$(echo "$MEMBER_LOGIN" | json_get "token")
ADMIN_TOKEN=$(echo "$ADMIN_LOGIN" | json_get "token")
VIEWER_TOKEN=$(echo "$VIEWER_LOGIN" | json_get "token")
GUEST_TOKEN=$(echo "$GUEST_LOGIN" | json_get "token")
[ -n "$OWNER_TOKEN" ] && [ -n "$MEMBER_TOKEN" ] && [ -n "$ADMIN_TOKEN" ] && [ -n "$VIEWER_TOKEN" ] && [ -n "$GUEST_TOKEN" ] \
  && pass "five users registered/login" || { fail "user setup failed"; exit 1; }
echo ""

echo "2. Owner creates network and invites member/admin/viewer..."
NET_RES=$(curl -s -X POST "$BASE/api/networks" \
  -H "Authorization: Bearer $OWNER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"perm-net","description":"permissions test"}')
NET_ID=$(echo "$NET_RES" | json_get "network_id")
assert_json "$NET_RES" "true" && [ -n "$NET_ID" ] && pass "owner creates network" || fail "owner create network failed"

INV_MEMBER=$(curl -s -X POST "$BASE/api/networks/$NET_ID/invite" \
  -H "Authorization: Bearer $OWNER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"role":"member","max_uses":1}')
INV_ADMIN=$(curl -s -X POST "$BASE/api/networks/$NET_ID/invite" \
  -H "Authorization: Bearer $OWNER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"role":"admin","max_uses":1}')
INV_VIEWER=$(curl -s -X POST "$BASE/api/networks/$NET_ID/invite" \
  -H "Authorization: Bearer $OWNER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"role":"viewer","max_uses":1}')
MEMBER_CODE=$(echo "$INV_MEMBER" | json_get "invite_code")
ADMIN_CODE=$(echo "$INV_ADMIN" | json_get "invite_code")
VIEWER_CODE=$(echo "$INV_VIEWER" | json_get "invite_code")
assert_json "$INV_MEMBER" "true" && assert_json "$INV_ADMIN" "true" && assert_json "$INV_VIEWER" "true" \
  && pass "owner creates invites" || fail "owner invite failed"

JOIN_MEMBER=$(curl -s -X POST "$BASE/api/networks/join" \
  -H "Authorization: Bearer $MEMBER_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"invite_code\":\"$MEMBER_CODE\"}")
JOIN_ADMIN=$(curl -s -X POST "$BASE/api/networks/join" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"invite_code\":\"$ADMIN_CODE\"}")
JOIN_VIEWER=$(curl -s -X POST "$BASE/api/networks/join" \
  -H "Authorization: Bearer $VIEWER_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"invite_code\":\"$VIEWER_CODE\"}")
assert_json "$JOIN_MEMBER" "true" && assert_json "$JOIN_ADMIN" "true" && assert_json "$JOIN_VIEWER" "true" \
  && pass "member/admin/viewer join network" || fail "join failed"

# Default-restricted member (agent_access='granted') must be rejected before owner grants unrestricted access.
RESTRICTED_CODE=$(http_call "$WORK_TMP/restricted_nt.json" -X POST "$BASE/api/auth/node-token" \
  -H "Authorization: Bearer $MEMBER_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"network_id\":\"$NET_ID\",\"node_name\":\"member-mcp-node\"}")
RESTRICTED_BODY=$(cat "$WORK_TMP/restricted_nt.json")
[ "$RESTRICTED_CODE" = "400" ] && assert_json "$RESTRICTED_BODY" "false" "restricted members cannot create network tokens" \
  && pass "default-restricted member node-token rejected (HTTP 400)" \
  || fail "default-restricted member node-token unexpectedly allowed (HTTP $RESTRICTED_CODE: $RESTRICTED_BODY)"

GRANT_MEMBER_ALL=$(curl -s -X PUT "$BASE/api/networks/$NET_ID/members/$MEMBER_ID/agent-grants" \
  -H "Authorization: Bearer $OWNER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"agent_access":"all"}')
assert_json "$GRANT_MEMBER_ALL" "true" \
  && pass "owner grants member agent_access=all" \
  || fail "owner grant member agent_access=all failed: $GRANT_MEMBER_ALL"

OWNER_NODE_TOKEN_RES=$(curl -s -X POST "$BASE/api/auth/node-token" \
  -H "Authorization: Bearer $OWNER_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"network_id\":\"$NET_ID\",\"node_name\":\"owner-mcp-node\"}")
MEMBER_NODE_TOKEN_RES=$(curl -s -X POST "$BASE/api/auth/node-token" \
  -H "Authorization: Bearer $MEMBER_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"network_id\":\"$NET_ID\",\"node_name\":\"member-mcp-node\"}")
ADMIN_NODE_TOKEN_RES=$(curl -s -X POST "$BASE/api/auth/node-token" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"network_id\":\"$NET_ID\",\"node_name\":\"admin-mcp-node\"}")
VIEWER_NT_CODE=$(http_call "$WORK_TMP/viewer_nt.json" -X POST "$BASE/api/auth/node-token" \
  -H "Authorization: Bearer $VIEWER_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"network_id\":\"$NET_ID\",\"node_name\":\"viewer-mcp-node\"}")
VIEWER_NODE_TOKEN_RES=$(cat "$WORK_TMP/viewer_nt.json")
OWNER_NODE_MCP_TOKEN=$(echo "$OWNER_NODE_TOKEN_RES" | json_get "token")
MEMBER_NODE_MCP_TOKEN=$(echo "$MEMBER_NODE_TOKEN_RES" | json_get "token")
ADMIN_NODE_MCP_TOKEN=$(echo "$ADMIN_NODE_TOKEN_RES" | json_get "token")
VIEWER_NODE_MCP_TOKEN=$(echo "$VIEWER_NODE_TOKEN_RES" | json_get "token")
assert_json "$OWNER_NODE_TOKEN_RES" "true" \
  && assert_json "$MEMBER_NODE_TOKEN_RES" "true" \
  && assert_json "$ADMIN_NODE_TOKEN_RES" "true" \
  && [ "$VIEWER_NT_CODE" = "400" ] \
  && assert_json "$VIEWER_NODE_TOKEN_RES" "false" "no write access to this network" \
  && [ -n "$OWNER_NODE_MCP_TOKEN" ] \
  && [ -n "$MEMBER_NODE_MCP_TOKEN" ] \
  && [ -n "$ADMIN_NODE_MCP_TOKEN" ] \
  && [ -z "$VIEWER_NODE_MCP_TOKEN" ] \
  && pass "node-token permissions enforced" \
  || fail "node-token permission setup failed"

OWNER_BOT_TOKEN_RES=$(curl -s -X POST "$BASE/api/auth/node-token" \
  -H "Authorization: Bearer $OWNER_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"network_id\":\"$NET_ID\",\"node_name\":\"owner-bot\"}")
OWNER_BOT_TOKEN=$(echo "$OWNER_BOT_TOKEN_RES" | json_get "token")

# #203 identity guard: network token cannot heartbeat under a mismatched alias.
BOT_SPOOF_STATUS=$(mcp_report_status "$OWNER_BOT_TOKEN" "owner-bot-resume" "hijack-bot")
assert_mcp_json "$BOT_SPOOF_STATUS" "false" "alias_identity_mismatch" \
  && pass "report_status spoofed alias rejected (alias_identity_mismatch)" \
  || fail "report_status spoofed alias not blocked: $BOT_SPOOF_STATUS"

OWNER_BOT_STATUS=$(mcp_report_status "$OWNER_BOT_TOKEN" "owner-bot-resume" "owner-bot")
assert_json "$OWNER_BOT_TOKEN_RES" "true" \
  && assert_mcp_json "$OWNER_BOT_STATUS" "true" \
  && pass "target session owner-bot registered online" \
  || fail "target session owner-bot setup failed: $OWNER_BOT_STATUS"
echo ""

echo "3. Viewer restrictions..."
[ "$VIEWER_NT_CODE" = "400" ] && assert_json "$VIEWER_NODE_TOKEN_RES" "false" "no write access to this network" \
  && pass "viewer create agent rejected (HTTP 400, no write access)" \
  || fail "viewer create agent allowed (HTTP $VIEWER_NT_CODE: $VIEWER_NODE_TOKEN_RES)"

VIEWER_TASK=$(mcp_send_task "$VIEWER_TOKEN" "owner-bot" "viewer cannot send" "$NET_ID" "viewer")
assert_mcp_json "$VIEWER_TASK" "false" "permission_denied" \
  && pass "viewer send_task rejected (permission_denied)" \
  || fail "viewer send_task unexpectedly allowed: $VIEWER_TASK"
echo ""

echo "4. Member restrictions and allowed actions..."
MEMBER_SPOOF=$(mcp_send_task "$MEMBER_NODE_MCP_TOKEN" "owner-bot" "spoof attempt" "$NET_ID" "perm-test")
assert_mcp_json "$MEMBER_SPOOF" "false" "from_session_identity_mismatch" \
  && pass "member spoofed from_session rejected (from_session_identity_mismatch)" \
  || fail "member spoofed from_session not blocked: $MEMBER_SPOOF"

MEMBER_TASK=$(mcp_send_task "$MEMBER_NODE_MCP_TOKEN" "owner-bot" "member can send" "$NET_ID" "member-mcp-node")
assert_mcp_json "$MEMBER_TASK" "true" \
  && pass "member send_task allowed with bound from_session" \
  || fail "member send_task rejected: $MEMBER_TASK"

MEMBER_INVITE_CODE=$(http_call "$WORK_TMP/member_invite.json" -X POST "$BASE/api/networks/$NET_ID/invite" \
  -H "Authorization: Bearer $MEMBER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"role":"viewer","max_uses":1}')
MEMBER_INVITE_BODY=$(cat "$WORK_TMP/member_invite.json")
[ "$MEMBER_INVITE_CODE" = "403" ] && assert_json "$MEMBER_INVITE_BODY" "false" "owner/admin required" \
  && pass "member invite rejected (HTTP 403, owner/admin required)" \
  || fail "member invite allowed (HTTP $MEMBER_INVITE_CODE: $MEMBER_INVITE_BODY)"

MEMBER_REMOVE_CODE=$(http_call "$WORK_TMP/member_remove.json" -X DELETE "$BASE/api/networks/$NET_ID/members/$VIEWER_ID" \
  -H "Authorization: Bearer $MEMBER_TOKEN")
MEMBER_REMOVE_BODY=$(cat "$WORK_TMP/member_remove.json")
[ "$MEMBER_REMOVE_CODE" = "403" ] && assert_json "$MEMBER_REMOVE_BODY" "false" "owner/admin required" \
  && pass "member remove rejected (HTTP 403, owner/admin required)" \
  || fail "member remove allowed (HTTP $MEMBER_REMOVE_CODE: $MEMBER_REMOVE_BODY)"
echo ""

echo "5. Admin permissions..."
ADMIN_SPOOF=$(mcp_send_task "$ADMIN_NODE_MCP_TOKEN" "owner-bot" "spoof attempt" "$NET_ID" "perm-test")
assert_mcp_json "$ADMIN_SPOOF" "false" "from_session_identity_mismatch" \
  && pass "admin spoofed from_session rejected (from_session_identity_mismatch)" \
  || fail "admin spoofed from_session not blocked: $ADMIN_SPOOF"

ADMIN_TASK=$(mcp_send_task "$ADMIN_NODE_MCP_TOKEN" "owner-bot" "admin can send" "$NET_ID" "admin-mcp-node")
assert_mcp_json "$ADMIN_TASK" "true" \
  && pass "admin send_task allowed with bound from_session" \
  || fail "admin send_task rejected: $ADMIN_TASK"

ADMIN_INVITE=$(curl -s -X POST "$BASE/api/networks/$NET_ID/invite" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"role":"member","max_uses":1}')
GUEST_CODE=$(echo "$ADMIN_INVITE" | json_get "invite_code")
assert_json "$ADMIN_INVITE" "true" && [ -n "$GUEST_CODE" ] && pass "admin invite allowed" || fail "admin invite rejected"

JOIN_GUEST=$(curl -s -X POST "$BASE/api/networks/join" \
  -H "Authorization: Bearer $GUEST_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"invite_code\":\"$GUEST_CODE\"}")
assert_json "$JOIN_GUEST" "true" && pass "guest joins admin invite" || fail "guest join failed"

ADMIN_REMOVE=$(curl -s -X DELETE "$BASE/api/networks/$NET_ID/members/$VIEWER_ID" \
  -H "Authorization: Bearer $ADMIN_TOKEN")
assert_json "$ADMIN_REMOVE" "true" && pass "admin remove member allowed" || fail "admin remove member rejected"

ADMIN_DELETE_CODE=$(http_call "$WORK_TMP/admin_delete.json" -X DELETE "$BASE/api/networks/$NET_ID" \
  -H "Authorization: Bearer $ADMIN_TOKEN")
ADMIN_DELETE_BODY=$(cat "$WORK_TMP/admin_delete.json")
[ "$ADMIN_DELETE_CODE" = "400" ] && assert_json "$ADMIN_DELETE_BODY" "false" "not your network" \
  && pass "admin delete network rejected (HTTP 400, not your network)" \
  || fail "admin delete network allowed (HTTP $ADMIN_DELETE_CODE: $ADMIN_DELETE_BODY)"
echo ""

echo "6. Owner full permissions..."
OWNER_SPOOF=$(mcp_send_task "$OWNER_NODE_MCP_TOKEN" "owner-bot" "spoof attempt" "$NET_ID" "perm-test")
assert_mcp_json "$OWNER_SPOOF" "false" "from_session_identity_mismatch" \
  && pass "owner spoofed from_session rejected (from_session_identity_mismatch)" \
  || fail "owner spoofed from_session not blocked: $OWNER_SPOOF"

OWNER_TASK=$(mcp_send_task "$OWNER_NODE_MCP_TOKEN" "owner-bot" "owner can send" "$NET_ID" "owner-mcp-node")
assert_mcp_json "$OWNER_TASK" "true" \
  && pass "owner send_task allowed with bound from_session" \
  || fail "owner send_task rejected: $OWNER_TASK"

OWNER_NODE=$(curl -s -X POST "$BASE/api/auth/node-token" \
  -H "Authorization: Bearer $OWNER_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"network_id\":\"$NET_ID\",\"node_name\":\"owner-node\"}")
assert_json "$OWNER_NODE" "true" && pass "owner create agent allowed" || fail "owner create agent rejected"

OWNER_REMOVE=$(curl -s -X DELETE "$BASE/api/networks/$NET_ID/members/$GUEST_ID" \
  -H "Authorization: Bearer $OWNER_TOKEN")
assert_json "$OWNER_REMOVE" "true" && pass "owner remove member allowed" || fail "owner remove member rejected"
echo ""

echo "7. Quota checks..."
Q1_CODE=$(http_call "$WORK_TMP/q1.json" -X POST "$BASE/api/networks" \
  -H "Authorization: Bearer $MEMBER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"limit-a"}')
Q1_BODY=$(cat "$WORK_TMP/q1.json")
Q2_CODE=$(http_call "$WORK_TMP/q2.json" -X POST "$BASE/api/networks" \
  -H "Authorization: Bearer $MEMBER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"limit-b"}')
Q2_BODY=$(cat "$WORK_TMP/q2.json")
Q3_CODE=$(http_call "$WORK_TMP/q3.json" -X POST "$BASE/api/networks" \
  -H "Authorization: Bearer $MEMBER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"limit-c"}')
Q3_BODY=$(cat "$WORK_TMP/q3.json")
if [ "$Q1_CODE" = "200" ] && assert_json "$Q1_BODY" "true" \
   && [ "$Q2_CODE" = "400" ] && assert_json "$Q2_BODY" "false" "quota exceeded: max 2 networks per user" "prefix" \
   && [ "$Q3_CODE" = "400" ] && assert_json "$Q3_BODY" "false" "quota exceeded: max 2 networks per user" "prefix"; then
  pass "network quota enforced (HTTP 200 -> 400/400 quota exceeded)"
else
  fail "network quota not enforced (Q1=$Q1_CODE:$Q1_BODY Q2=$Q2_CODE:$Q2_BODY Q3=$Q3_CODE:$Q3_BODY)"
fi
echo ""

echo "========================================="
echo "  Results: $PASS passed, $FAIL failed"
echo "========================================="
[ "$FAIL" -eq 0 ] && exit 0 || exit 1
