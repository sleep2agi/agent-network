#!/usr/bin/env bash
set -euo pipefail

PASS=0
FAIL=0

pass() { echo "  ✅ $1"; PASS=$((PASS+1)); }
fail() { echo "  ❌ $1"; FAIL=$((FAIL+1)); }

echo ""
echo "========================================="
echo "  Test 29: Same-Alias Multi-Network E2E"
echo "========================================="
echo ""

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$SCRIPT_DIR/../lib/verify-l1-source.sh" "$SCRIPT_DIR/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}" || exit 1

PORT="${COMMHUB_PORT:-19291}"
BASE="http://127.0.0.1:${PORT}"
SERVER_ENTRY="${COMMHUB_SERVER_ENTRY:-/app/server/src/index.ts}"
WORK_TMP=$(mktemp -d)
HOME_DIR="$WORK_TMP/home"
DB_PATH="$WORK_TMP/commhub-network-alias.db"
LOG_PATH="$WORK_TMP/commhub-network-alias.log"
mkdir -p "$HOME_DIR"
SERVER_PID=""

cleanup() {
  local rc=$?
  if [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" >/dev/null 2>&1 || true
    wait "$SERVER_PID" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK_TMP"
  exit "$rc"
}
trap cleanup EXIT

HOME="$HOME_DIR" PORT="$PORT" HOST=127.0.0.1 COMMHUB_AUTH_TOKEN="${COMMHUB_AUTH_TOKEN:-testtoken}" \
  COMMHUB_DB="$DB_PATH" bun run "$SERVER_ENTRY" >"$LOG_PATH" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 40); do
  curl -sf "$BASE/health" >/dev/null 2>&1 && break
  sleep 0.25
done
if curl -sf "$BASE/health" >/dev/null 2>&1; then
  pass "CommHub started in isolated workspace"
else
  fail "CommHub failed to start"
  tail -n 40 "$LOG_PATH" || true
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

post_json() {
  local path="$1"
  local token="$2"
  local body="$3"
  if [ -n "$token" ]; then
    curl -s -H "Authorization: Bearer $token" -H "Content-Type: application/json" -d "$body" "$BASE$path"
  else
    curl -s -H "Content-Type: application/json" -d "$body" "$BASE$path"
  fi
}

mcp_call() {
  local token="$1"
  local tool="$2"
  local args="$3"
  curl -s -X POST "$BASE/mcp" \
    -H "Authorization: Bearer $token" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test29","version":"1.0"}}}' \
    >/dev/null 2>&1 || true
  curl -s -X POST "$BASE/mcp" \
    -H "Authorization: Bearer $token" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"$tool\",\"arguments\":$args}}"
}

echo "1. Auth boundary and user/network setup..."
UNAUTH_STATUS=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/api/status")
[ "$UNAUTH_STATUS" = "401" ] && pass "unauthenticated /api/status rejected (401)" || fail "unauthenticated /api/status expected 401 got $UNAUTH_STATUS"

post_json "/api/auth/register" "" '{"username":"alias_bootstrap_admin","password":"secret123"}' >/dev/null

REG_A=$(post_json "/api/auth/register" "" '{"username":"owner_a","password":"secret123"}')
ROLE_A=$(printf '%s' "$REG_A" | json_get "user.role")
NET_A0=$(printf '%s' "$REG_A" | json_get "network_id")
LOGIN_A=$(post_json "/api/auth/login" "" '{"username":"owner_a","password":"secret123"}')
USER_TOKEN_A=$(printf '%s' "$LOGIN_A" | json_get "token")

REG_B=$(post_json "/api/auth/register" "" '{"username":"owner_b","password":"secret123"}')
ROLE_B=$(printf '%s' "$REG_B" | json_get "user.role")
LOGIN_B=$(post_json "/api/auth/login" "" '{"username":"owner_b","password":"secret123"}')
USER_TOKEN_B=$(printf '%s' "$LOGIN_B" | json_get "token")

NET_A=$(post_json "/api/networks" "$USER_TOKEN_A" '{"name":"same-alias-a"}' | json_get "network_id")
NET_B=$(post_json "/api/networks" "$USER_TOKEN_B" '{"name":"same-alias-b"}' | json_get "network_id")

[ -n "$USER_TOKEN_A" ] && [ -n "$USER_TOKEN_B" ] && [ -n "$NET_A0" ] && [ -n "$NET_A" ] && [ -n "$NET_B" ] \
  && [ "$ROLE_A" = "user" ] && [ "$ROLE_B" = "user" ] \
  && pass "registered non-admin users and 3 networks (NET_A0, NET_A, NET_B)" \
  || { fail "setup failed"; exit 1; }
echo ""

echo "2. Same alias across same-owner and cross-tenant networks..."
TOK_A0=$(post_json "/api/auth/node-token" "$USER_TOKEN_A" "{\"network_id\":\"$NET_A0\",\"node_name\":\"same-agent\"}" | json_get "token")
TOK_A=$(post_json "/api/auth/node-token" "$USER_TOKEN_A" "{\"network_id\":\"$NET_A\",\"node_name\":\"same-agent\"}" | json_get "token")
TOK_B=$(post_json "/api/auth/node-token" "$USER_TOKEN_B" "{\"network_id\":\"$NET_B\",\"node_name\":\"same-agent\"}" | json_get "token")
[ -n "$TOK_A0" ] && [ -n "$TOK_A" ] && [ -n "$TOK_B" ] \
  && pass "minted bound same-agent node tokens in NET_A0, NET_A, and NET_B" \
  || { fail "mint node tokens failed"; exit 1; }

RS_A0=$(mcp_call "$TOK_A0" "report_status" '{"resume_id":"resume-a0","alias":"same-agent","status":"idle"}')
RS_A=$(mcp_call "$TOK_A" "report_status" '{"resume_id":"resume-a","alias":"same-agent","status":"idle"}')
RS_B=$(mcp_call "$TOK_B" "report_status" '{"resume_id":"resume-b","alias":"same-agent","status":"idle"}')
assert_mcp_json "$RS_A0" "true" && assert_mcp_json "$RS_A" "true" && assert_mcp_json "$RS_B" "true" \
  && pass "same alias registered concurrently in all 3 networks" \
  || fail "report_status failed ($RS_A0 / $RS_A / $RS_B)"

STATUS_A0=$(curl -s -H "Authorization: Bearer $USER_TOKEN_A" "$BASE/api/status?network_id=$NET_A0")
STATUS_A=$(curl -s -H "Authorization: Bearer $USER_TOKEN_A" "$BASE/api/status?network_id=$NET_A")
STATUS_B=$(curl -s -H "Authorization: Bearer $USER_TOKEN_B" "$BASE/api/status?network_id=$NET_B")

printf '%s' "$STATUS_A0" | python3 -c 'import json,sys
net_id = sys.argv[1]
sessions = json.load(sys.stdin).get("sessions") or []
ok = len(sessions) == 1 and sessions[0].get("alias") == "same-agent" and sessions[0].get("resume_id") == "resume-a0" and sessions[0].get("network_id") == net_id
sys.exit(0 if ok else 1)' "$NET_A0" \
  && pass "NET_A0 status strictly contains only resume-a0" || fail "NET_A0 status mismatch ($STATUS_A0)"

printf '%s' "$STATUS_A" | python3 -c 'import json,sys
net_id = sys.argv[1]
sessions = json.load(sys.stdin).get("sessions") or []
ok = len(sessions) == 1 and sessions[0].get("alias") == "same-agent" and sessions[0].get("resume_id") == "resume-a" and sessions[0].get("network_id") == net_id
sys.exit(0 if ok else 1)' "$NET_A" \
  && pass "NET_A status strictly contains only resume-a" || fail "NET_A status mismatch ($STATUS_A)"

printf '%s' "$STATUS_B" | python3 -c 'import json,sys
net_id = sys.argv[1]
sessions = json.load(sys.stdin).get("sessions") or []
ok = len(sessions) == 1 and sessions[0].get("alias") == "same-agent" and sessions[0].get("resume_id") == "resume-b" and sessions[0].get("network_id") == net_id
sys.exit(0 if ok else 1)' "$NET_B" \
  && pass "NET_B status strictly contains only resume-b" || fail "NET_B status mismatch ($STATUS_B)"
echo ""

echo "3. Same-alias cross-network task, inbox, and identity guards..."
SEND_A=$(mcp_call "$TOK_A" "send_task" '{"alias":"same-agent","task":"only-for-net-a"}')
SEND_B=$(mcp_call "$TOK_B" "send_task" '{"alias":"same-agent","task":"only-for-net-b"}')
assert_mcp_json "$SEND_A" "true" && assert_mcp_json "$SEND_B" "true" \
  && pass "same-alias send_task delivered inside NET_A and NET_B" \
  || fail "same-alias send_task failed ($SEND_A / $SEND_B)"

INBOX_A=$(mcp_call "$TOK_A" "get_inbox" '{"alias":"same-agent","limit":20}')
INBOX_B=$(mcp_call "$TOK_B" "get_inbox" '{"alias":"same-agent","limit":20}')
INBOX_A0=$(mcp_call "$TOK_A0" "get_inbox" '{"alias":"same-agent","limit":20}')

if printf '%s' "$INBOX_A" | grep -q 'only-for-net-a' && ! printf '%s' "$INBOX_A" | grep -q 'only-for-net-b'; then
  pass "NET_A same-agent inbox sees only NET_A task (zero cross-net bleed)"
else
  fail "NET_A inbox isolation failed ($INBOX_A)"
fi

if printf '%s' "$INBOX_B" | grep -q 'only-for-net-b' && ! printf '%s' "$INBOX_B" | grep -q 'only-for-net-a'; then
  pass "NET_B same-agent inbox sees only NET_B task (zero cross-net bleed)"
else
  fail "NET_B inbox isolation failed ($INBOX_B)"
fi

if ! printf '%s' "$INBOX_A0" | grep -q 'only-for-net-a' && ! printf '%s' "$INBOX_A0" | grep -q 'only-for-net-b'; then
  pass "same-owner NET_A0 same-agent inbox sees neither NET_A nor NET_B tasks"
else
  fail "NET_A0 inbox leaked task ($INBOX_A0)"
fi

SPOOF_RS=$(mcp_call "$TOK_A" "report_status" '{"resume_id":"spoof","alias":"other-agent","status":"idle"}')
assert_mcp_json "$SPOOF_RS" "false" "alias_identity_mismatch" \
  && pass "mismatched alias on report_status rejected (alias_identity_mismatch)" \
  || fail "mismatched alias report_status not rejected ($SPOOF_RS)"

SPOOF_INBOX=$(mcp_call "$TOK_A" "get_inbox" '{"alias":"other-agent","limit":20}')
assert_mcp_json "$SPOOF_INBOX" "false" "inbox_identity_mismatch" \
  && pass "mismatched alias on get_inbox rejected (inbox_identity_mismatch)" \
  || fail "mismatched alias get_inbox not rejected ($SPOOF_INBOX)"
echo ""

echo "4. Cross-tenant 403/400 isolation on same-alias networks..."
CROSS_STATUS=$(curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $USER_TOKEN_B" "$BASE/api/status?network_id=$NET_A")
[ "$CROSS_STATUS" = "403" ] && pass "cross-tenant GET /api/status?network_id=NET_A rejected (403)" || fail "cross-tenant status expected 403 got $CROSS_STATUS"

CROSS_TASKS=$(curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $USER_TOKEN_B" "$BASE/api/tasks?network_id=$NET_A")
[ "$CROSS_TASKS" = "403" ] && pass "cross-tenant GET /api/tasks?network_id=NET_A rejected (403)" || fail "cross-tenant tasks expected 403 got $CROSS_TASKS"

CROSS_POST_BODY="$WORK_TMP/cross_post_task.json"
CROSS_POST_CODE=$(curl -s -o "$CROSS_POST_BODY" -w "%{http_code}" -X POST "$BASE/api/task" \
  -H "Authorization: Bearer $USER_TOKEN_B" -H "Content-Type: application/json" \
  -d "{\"alias\":\"same-agent\",\"task\":\"hijack\",\"network_id\":\"$NET_A\"}")
if [ "$CROSS_POST_CODE" = "403" ] && assert_json "$(cat "$CROSS_POST_BODY")" "false" "access denied to requested network"; then
  pass "cross-tenant POST /api/task to same-agent in NET_A rejected (403)"
else
  fail "cross-tenant POST /api/task expected 403 got $CROSS_POST_CODE ($(cat "$CROSS_POST_BODY"))"
fi

CROSS_MINT_BODY="$WORK_TMP/cross_mint.json"
CROSS_MINT_CODE=$(curl -s -o "$CROSS_MINT_BODY" -w "%{http_code}" -X POST "$BASE/api/auth/node-token" \
  -H "Authorization: Bearer $USER_TOKEN_B" -H "Content-Type: application/json" \
  -d "{\"network_id\":\"$NET_A\",\"node_name\":\"same-agent\"}")
if [ "$CROSS_MINT_CODE" = "400" ] && assert_json "$(cat "$CROSS_MINT_BODY")" "false" "no write access to this network"; then
  pass "cross-tenant POST /api/auth/node-token on NET_A rejected (400 no write access)"
else
  fail "cross-tenant node-token expected 400 got $CROSS_MINT_CODE ($(cat "$CROSS_MINT_BODY"))"
fi
echo ""

echo "========================================="
echo "  Results: $PASS passed, $FAIL failed"
echo "========================================="
[ "$FAIL" -eq 0 ] && exit 0 || exit 1
