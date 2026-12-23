#!/bin/bash
set -euo pipefail
PASS=0
FAIL=0

pass() { echo "  ✅ $1"; PASS=$((PASS+1)); }
fail() { echo "  ❌ $1"; FAIL=$((FAIL+1)); }

echo ""
echo "========================================="
echo "  V3 Network Management + Isolation Tests"
echo "========================================="
echo ""

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$SCRIPT_DIR/../lib/verify-l1-source.sh" "$SCRIPT_DIR/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}" || exit 1

PORT="${COMMHUB_PORT:-9200}"
BASE="http://127.0.0.1:${PORT}"
SERVER_ENTRY="${COMMHUB_SERVER_ENTRY:-/app/server/src/index.ts}"
WORK_TMP=$(mktemp -d)
HOME_DIR="$WORK_TMP/home"
DB_PATH="$WORK_TMP/commhub.db"
mkdir -p "$HOME_DIR"
HUB_PID=""

cleanup() {
  local rc=$?
  if [ -n "$HUB_PID" ]; then
    kill "$HUB_PID" 2>/dev/null || true
    wait "$HUB_PID" 2>/dev/null || true
  fi
  rm -rf "$WORK_TMP"
  exit "$rc"
}
trap cleanup EXIT

HOME="$HOME_DIR" PORT="$PORT" COMMHUB_DB="$DB_PATH" \
  COMMHUB_AUTH_TOKEN="${COMMHUB_AUTH_TOKEN:-test-auth-token}" \
  bun run "$SERVER_ENTRY" >"$WORK_TMP/hub.log" 2>&1 &
HUB_PID=$!

for _ in $(seq 1 40); do
  curl -sf "$BASE/health" >/dev/null 2>&1 && break
  sleep 0.25
done
if ! curl -sf "$BASE/health" >/dev/null 2>&1; then
  echo "❌ server failed to start"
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

mcp_call() {
  local token="$1"
  local tool="$2"
  local args_json="$3"
  curl -s -X POST "$BASE/mcp" \
    -H "Authorization: Bearer $token" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"net-test","version":"1.0"}}}' \
    >/dev/null 2>&1 || true
  curl -s -X POST "$BASE/mcp" \
    -H "Authorization: Bearer $token" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"$tool\",\"arguments\":$args_json}}"
}

# Setup: bootstrap first Hub admin separately so netuser_a / netuser_b / netuser_c are regular non-admin users
UNAUTH_NETS=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/api/networks")
[ "$UNAUTH_NETS" = "401" ] && pass "unauthenticated /api/networks rejected (401)" || fail "unauthenticated /api/networks expected 401 got $UNAUTH_NETS"

curl -s -X POST "$BASE/api/auth/register" -H "Content-Type: application/json" \
  -d '{"username":"hub_bootstrap_admin","password":"test123456"}' >/dev/null

REG_A=$(curl -s -X POST "$BASE/api/auth/register" -H "Content-Type: application/json" \
  -d '{"username":"netuser_a","password":"test123456"}')
ROLE_A=$(printf '%s' "$REG_A" | json_get "user.role")
LOGIN_A=$(curl -s -X POST "$BASE/api/auth/login" -H "Content-Type: application/json" \
  -d '{"username":"netuser_a","password":"test123456"}')
TOKEN_A=$(printf '%s' "$LOGIN_A" | json_get "token")

REG_B=$(curl -s -X POST "$BASE/api/auth/register" -H "Content-Type: application/json" \
  -d '{"username":"netuser_b","password":"test123456"}')
ROLE_B=$(printf '%s' "$REG_B" | json_get "user.role")
LOGIN_B=$(curl -s -X POST "$BASE/api/auth/login" -H "Content-Type: application/json" \
  -d '{"username":"netuser_b","password":"test123456"}')
TOKEN_B=$(printf '%s' "$LOGIN_B" | json_get "token")

REG_C=$(curl -s -X POST "$BASE/api/auth/register" -H "Content-Type: application/json" \
  -d '{"username":"netuser_c","password":"test123456"}')
ROLE_C=$(printf '%s' "$REG_C" | json_get "user.role")
LOGIN_C=$(curl -s -X POST "$BASE/api/auth/login" -H "Content-Type: application/json" \
  -d '{"username":"netuser_c","password":"test123456"}')
TOKEN_C=$(printf '%s' "$LOGIN_C" | json_get "token")

[ -n "$TOKEN_A" ] && [ -n "$TOKEN_B" ] && [ -n "$TOKEN_C" ] \
  && [ "$ROLE_A" = "user" ] && [ "$ROLE_B" = "user" ] && [ "$ROLE_C" = "user" ] \
  && pass "3 regular non-admin users registered" || { fail "setup failed (roles=$ROLE_A/$ROLE_B/$ROLE_C)"; exit 1; }
echo ""

# 1. Network CRUD (duplicate name check below quota + quota enforcement at cap)
echo "1. Network CRUD..."
DUP_BODY="$WORK_TMP/dup.json"
DUP_CODE=$(curl -s -o "$DUP_BODY" -w "%{http_code}" -X POST "$BASE/api/networks" \
  -H "Content-Type: application/json" -H "Authorization: Bearer $TOKEN_A" -d '{"name":"netuser_a"}')
if [ "$DUP_CODE" = "400" ] && assert_json "$(cat "$DUP_BODY")" "false" "network name already exists"; then
  pass "duplicate name rejected (400 network name already exists)"
else
  fail "duplicate expected 400 network name already exists got $DUP_CODE ($(cat "$DUP_BODY"))"
fi

NET=$(curl -s -X POST "$BASE/api/networks" -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN_A" -d '{"name":"team-alpha","description":"Alpha team network"}')
assert_json "$NET" "true" && pass "create network" || { fail "create failed ($NET)"; exit 1; }
NET_A_ID=$(printf '%s' "$NET" | json_get "network_id")

QUOTA_BODY="$WORK_TMP/quota.json"
QUOTA_CODE=$(curl -s -o "$QUOTA_BODY" -w "%{http_code}" -X POST "$BASE/api/networks" \
  -H "Content-Type: application/json" -H "Authorization: Bearer $TOKEN_A" -d '{"name":"third-net-over-quota"}')
if [ "$QUOTA_CODE" = "400" ] && printf '%s' "$(cat "$QUOTA_BODY")" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("ok") is False and str(d.get("error","")).startswith("quota exceeded:") else 1)'; then
  pass "3rd network rejected by per-user quota (400 quota exceeded)"
else
  fail "quota check expected 400 quota exceeded got $QUOTA_CODE ($(cat "$QUOTA_BODY"))"
fi

NET_B=$(curl -s -X POST "$BASE/api/networks" -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN_B" -d '{"name":"team-beta"}')
NET_B_ID=$(printf '%s' "$NET_B" | json_get "network_id")
[ -n "$NET_B_ID" ] && pass "user B network created" || { fail "user B net failed ($NET_B)"; exit 1; }
echo ""

# 2. Network list per user
echo "2. Network visibility..."
NETS_A=$(curl -s -H "Authorization: Bearer $TOKEN_A" "$BASE/api/networks")
printf '%s' "$NETS_A" | python3 -c 'import json,sys
names = [n.get("network_name") for n in (json.load(sys.stdin).get("networks") or [])]
sys.exit(0 if "team-alpha" in names else 1)' && pass "user A sees alpha" || fail "A missing alpha ($NETS_A)"
printf '%s' "$NETS_A" | python3 -c 'import json,sys
names = [n.get("network_name") for n in (json.load(sys.stdin).get("networks") or [])]
sys.exit(1 if "team-beta" in names else 0)' && pass "A cannot see beta (isolated)" || fail "A sees B network ($NETS_A)"

NETS_B=$(curl -s -H "Authorization: Bearer $TOKEN_B" "$BASE/api/networks")
printf '%s' "$NETS_B" | python3 -c 'import json,sys
names = [n.get("network_name") for n in (json.load(sys.stdin).get("networks") or [])]
sys.exit(0 if "team-beta" in names else 1)' && pass "user B sees beta" || fail "B missing beta ($NETS_B)"
printf '%s' "$NETS_B" | python3 -c 'import json,sys
names = [n.get("network_name") for n in (json.load(sys.stdin).get("networks") or [])]
sys.exit(1 if "team-alpha" in names else 0)' && pass "B cannot see alpha (isolated)" || fail "B sees A network ($NETS_B)"
echo ""

# 3. Network detail + ownership
echo "3. Network ownership..."
DETAIL_A=$(curl -s -H "Authorization: Bearer $TOKEN_A" "$BASE/api/networks/$NET_A_ID")
assert_json "$DETAIL_A" "true" && pass "owner can view own network" || fail "owner view failed ($DETAIL_A)"

CROSS_BODY="$WORK_TMP/cross_detail.json"
CROSS=$(curl -s -o "$CROSS_BODY" -w "%{http_code}" -H "Authorization: Bearer $TOKEN_B" "$BASE/api/networks/$NET_A_ID")
if [ "$CROSS" = "403" ] && assert_json "$(cat "$CROSS_BODY")" "false" "access denied"; then
  pass "cross-user network detail denied (403)"
else
  fail "cross detail expected 403 got $CROSS ($(cat "$CROSS_BODY"))"
fi

CROSS_TASKS_BODY="$WORK_TMP/cross_tasks.json"
CROSS_TASKS=$(curl -s -o "$CROSS_TASKS_BODY" -w "%{http_code}" -H "Authorization: Bearer $TOKEN_B" "$BASE/api/tasks?network_id=$NET_A_ID")
if [ "$CROSS_TASKS" = "403" ] && assert_json "$(cat "$CROSS_TASKS_BODY")" "false" "access denied to requested network"; then
  pass "cross-user /api/tasks denied (403)"
else
  fail "cross tasks expected 403 got $CROSS_TASKS ($(cat "$CROSS_TASKS_BODY"))"
fi
echo ""

# 4. Data isolation via MCP + REST
echo "4. Data isolation..."
NTOK_AGENT_A=$(curl -s -X POST "$BASE/api/auth/node-token" -H "Authorization: Bearer $TOKEN_A" -H "Content-Type: application/json" \
  -d "{\"network_id\":\"$NET_A_ID\",\"node_name\":\"agent-a\"}" | json_get "token")
NTOK_SENDER_A=$(curl -s -X POST "$BASE/api/auth/node-token" -H "Authorization: Bearer $TOKEN_A" -H "Content-Type: application/json" \
  -d "{\"network_id\":\"$NET_A_ID\",\"node_name\":\"sender-a\"}" | json_get "token")
NTOK_AGENT_B=$(curl -s -X POST "$BASE/api/auth/node-token" -H "Authorization: Bearer $TOKEN_B" -H "Content-Type: application/json" \
  -d "{\"network_id\":\"$NET_B_ID\",\"node_name\":\"agent-b\"}" | json_get "token")
NTOK_SENDER_B=$(curl -s -X POST "$BASE/api/auth/node-token" -H "Authorization: Bearer $TOKEN_B" -H "Content-Type: application/json" \
  -d "{\"network_id\":\"$NET_B_ID\",\"node_name\":\"sender-b\"}" | json_get "token")

RS_A=$(mcp_call "$NTOK_AGENT_A" "report_status" "{\"resume_id\":\"r-agent-a\",\"alias\":\"agent-a\",\"status\":\"idle\",\"network_id\":\"$NET_A_ID\"}")
RS_B=$(mcp_call "$NTOK_AGENT_B" "report_status" "{\"resume_id\":\"r-agent-b\",\"alias\":\"agent-b\",\"status\":\"idle\",\"network_id\":\"$NET_B_ID\"}")
assert_mcp_json "$RS_A" "true" && assert_mcp_json "$RS_B" "true" \
  && pass "bound agents registered in alpha and beta" || fail "agent registration failed ($RS_A / $RS_B)"

SEND_A=$(mcp_call "$NTOK_SENDER_A" "send_task" "{\"alias\":\"agent-a\",\"task\":\"alpha only\",\"network_id\":\"$NET_A_ID\"}")
SEND_B=$(mcp_call "$NTOK_SENDER_B" "send_task" "{\"alias\":\"agent-b\",\"task\":\"beta only\",\"network_id\":\"$NET_B_ID\"}")
assert_mcp_json "$SEND_A" "true" && assert_mcp_json "$SEND_B" "true" \
  && pass "in-network send_task succeeded for alpha and beta" || fail "send_task failed ($SEND_A / $SEND_B)"

CROSS_SEND=$(mcp_call "$NTOK_SENDER_A" "send_task" "{\"alias\":\"agent-b\",\"task\":\"cross leak\",\"network_id\":\"$NET_B_ID\"}")
assert_mcp_json "$CROSS_SEND" "false" "alias_not_found" \
  && pass "cross-network MCP send_task rejected (alias_not_found)" || fail "cross-network send_task not rejected ($CROSS_SEND)"

TASKS_A=$(curl -s -H "Authorization: Bearer $TOKEN_A" "$BASE/api/tasks?network_id=$NET_A_ID")
printf '%s' "$TASKS_A" | grep -q 'alpha only' && pass "alpha task in alpha network" || fail "alpha task missing ($TASKS_A)"
printf '%s' "$TASKS_A" | grep -q 'beta only' && fail "beta task leaked to alpha!" || pass "beta NOT in alpha"

TASKS_B=$(curl -s -H "Authorization: Bearer $TOKEN_B" "$BASE/api/tasks?network_id=$NET_B_ID")
printf '%s' "$TASKS_B" | grep -q 'beta only' && pass "beta task in beta network" || fail "beta task missing ($TASKS_B)"
printf '%s' "$TASKS_B" | grep -q 'alpha only' && fail "alpha task leaked to beta!" || pass "alpha NOT in beta"
echo ""

# 5. Stats per network
echo "5. Network-scoped stats..."
STATS_A=$(curl -s -H "Authorization: Bearer $TOKEN_A" "$BASE/api/stats?network_id=$NET_A_ID")
assert_json "$STATS_A" "true" && pass "stats for alpha" || fail "stats failed ($STATS_A)"
printf '%s' "$STATS_A" | python3 -c 'import json,sys
net_id = sys.argv[1]
d = json.load(sys.stdin)
ok = d.get("network_id") == net_id and (d.get("tasks") or {}).get("total", 0) >= 1
sys.exit(0 if ok else 1)' "$NET_A_ID" \
  && pass "stats strictly scoped to alpha network_id with task count" || fail "stats scope mismatch ($STATS_A)"

CROSS_STATS=$(curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $TOKEN_B" "$BASE/api/stats?network_id=$NET_A_ID")
[ "$CROSS_STATS" = "403" ] && pass "cross-user /api/stats denied (403)" || fail "cross stats expected 403 got $CROSS_STATS"
echo ""

# 6. Invites and member role boundaries
echo "6. Invites and member role boundaries..."
CROSS_INV_BODY="$WORK_TMP/cross_inv.json"
CROSS_INV=$(curl -s -o "$CROSS_INV_BODY" -w "%{http_code}" -X POST "$BASE/api/networks/$NET_A_ID/invite" \
  -H "Authorization: Bearer $TOKEN_B" -H "Content-Type: application/json" -d '{"role":"member"}')
if [ "$CROSS_INV" = "403" ] && assert_json "$(cat "$CROSS_INV_BODY")" "false" "owner/admin required"; then
  pass "non-member cannot create invite (403 owner/admin required)"
else
  fail "non-member invite expected 403 got $CROSS_INV ($(cat "$CROSS_INV_BODY"))"
fi

NTOK_INV_BODY="$WORK_TMP/ntok_inv.json"
NTOK_INV=$(curl -s -o "$NTOK_INV_BODY" -w "%{http_code}" -X POST "$BASE/api/networks/$NET_A_ID/invite" \
  -H "Authorization: Bearer $NTOK_AGENT_A" -H "Content-Type: application/json" -d '{"role":"member"}')
if [ "$NTOK_INV" = "403" ] && assert_json "$(cat "$NTOK_INV_BODY")" "false" "user_token_required"; then
  pass "node token cannot create invite (403 user_token_required)"
else
  fail "node token invite expected 403 got $NTOK_INV ($(cat "$NTOK_INV_BODY"))"
fi

INV_RES=$(curl -s -X POST "$BASE/api/networks/$NET_A_ID/invite" \
  -H "Authorization: Bearer $TOKEN_A" -H "Content-Type: application/json" -d '{"role":"member","max_uses":1}')
INV_CODE=$(printf '%s' "$INV_RES" | json_get "invite_code")
[ -n "$INV_CODE" ] && assert_json "$INV_RES" "true" \
  && pass "owner created single-use member invite" || { fail "invite create failed ($INV_RES)"; exit 1; }

JOIN_C=$(curl -s -X POST "$BASE/api/networks/join" \
  -H "Authorization: Bearer $TOKEN_C" -H "Content-Type: application/json" -d "{\"invite_code\":\"$INV_CODE\"}")
JOIN_ROLE=$(printf '%s' "$JOIN_C" | json_get "role")
if assert_json "$JOIN_C" "true" && [ "$JOIN_ROLE" = "member" ]; then
  pass "user C joined alpha via invite as member"
else
  fail "user C join failed ($JOIN_C)"
fi

REUSE_BODY="$WORK_TMP/reuse_inv.json"
REUSE_CODE=$(curl -s -o "$REUSE_BODY" -w "%{http_code}" -X POST "$BASE/api/networks/join" \
  -H "Authorization: Bearer $TOKEN_B" -H "Content-Type: application/json" -d "{\"invite_code\":\"$INV_CODE\"}")
if [ "$REUSE_CODE" = "400" ] && assert_json "$(cat "$REUSE_BODY")" "false"; then
  pass "exhausted single-use invite rejected (400)"
else
  fail "exhausted invite expected 400 got $REUSE_CODE ($(cat "$REUSE_BODY"))"
fi

MEM_DETAIL=$(curl -s -H "Authorization: Bearer $TOKEN_C" "$BASE/api/networks/$NET_A_ID")
assert_json "$MEM_DETAIL" "true" && pass "invited member can view joined network" || fail "member view failed ($MEM_DETAIL)"

MEM_INV_BODY="$WORK_TMP/mem_inv.json"
MEM_INV=$(curl -s -o "$MEM_INV_BODY" -w "%{http_code}" -X POST "$BASE/api/networks/$NET_A_ID/invite" \
  -H "Authorization: Bearer $TOKEN_C" -H "Content-Type: application/json" -d '{"role":"member"}')
if [ "$MEM_INV" = "403" ] && assert_json "$(cat "$MEM_INV_BODY")" "false" "owner/admin required"; then
  pass "regular member cannot create invite (403 owner/admin required)"
else
  fail "member invite expected 403 got $MEM_INV ($(cat "$MEM_INV_BODY"))"
fi

MEM_REN_BODY="$WORK_TMP/mem_ren.json"
MEM_REN=$(curl -s -o "$MEM_REN_BODY" -w "%{http_code}" -X PUT "$BASE/api/networks/$NET_A_ID" \
  -H "Authorization: Bearer $TOKEN_C" -H "Content-Type: application/json" -d '{"name":"member-hijack"}')
if [ "$MEM_REN" = "400" ] && assert_json "$(cat "$MEM_REN_BODY")" "false" "not your network"; then
  pass "regular member cannot rename owner network (400 not your network)"
else
  fail "member rename expected 400 got $MEM_REN ($(cat "$MEM_REN_BODY"))"
fi

MEM_DEL_BODY="$WORK_TMP/mem_del.json"
MEM_DEL=$(curl -s -o "$MEM_DEL_BODY" -w "%{http_code}" -X DELETE "$BASE/api/networks/$NET_A_ID" \
  -H "Authorization: Bearer $TOKEN_C")
if [ "$MEM_DEL" = "400" ] && assert_json "$(cat "$MEM_DEL_BODY")" "false" "not your network"; then
  pass "regular member cannot delete owner network (400 not your network)"
else
  fail "member delete expected 400 got $MEM_DEL ($(cat "$MEM_DEL_BODY"))"
fi
echo ""

# 7. Network rename
echo "7. Network rename..."
REN=$(curl -s -X PUT "$BASE/api/networks/$NET_A_ID" \
  -H "Content-Type: application/json" -H "Authorization: Bearer $TOKEN_A" \
  -d '{"name":"alpha-renamed"}')
assert_json "$REN" "true" && pass "rename network" || fail "rename failed ($REN)"

NETS_R=$(curl -s -H "Authorization: Bearer $TOKEN_A" "$BASE/api/networks")
printf '%s' "$NETS_R" | grep -q 'alpha-renamed' && pass "renamed name in list" || fail "rename not reflected ($NETS_R)"

CROSS_REN_BODY="$WORK_TMP/cross_ren.json"
CROSS_REN=$(curl -s -o "$CROSS_REN_BODY" -w "%{http_code}" -X PUT "$BASE/api/networks/$NET_A_ID" \
  -H "Content-Type: application/json" -H "Authorization: Bearer $TOKEN_B" -d '{"name":"b-hijack"}')
if [ "$CROSS_REN" = "400" ] && assert_json "$(cat "$CROSS_REN_BODY")" "false" "not your network"; then
  pass "cross-user rename rejected (400 not your network)"
else
  fail "cross-user rename expected 400 got $CROSS_REN ($(cat "$CROSS_REN_BODY"))"
fi

DUP_NAME=$(curl -s -H "Authorization: Bearer $TOKEN_A" "$BASE/api/networks" \
  | python3 -c "import json,sys; ns=json.load(sys.stdin).get('networks',[]); print(next((n['network_name'] for n in ns if n['network_id']!='$NET_A_ID'),''))" 2>/dev/null)
[ -n "$DUP_NAME" ] && pass "found an owned network to collide with ($DUP_NAME)" || fail "no second owned network — collision premise absent"
DUP_REN=$(curl -s -X PUT "$BASE/api/networks/$NET_A_ID" \
  -H "Content-Type: application/json" -H "Authorization: Bearer $TOKEN_A" \
  -d "{\"name\":\"$DUP_NAME\"}")
assert_json "$DUP_REN" "false" && pass "rename to existing name rejected" || fail "dup rename accepted ($DUP_REN)"
echo ""

# 8. Network delete
echo "8. Network delete..."
# netuser_c owns 1 auto-created network (free plan cap = 2), so creating & deleting a 2nd owned network stays within quota
DEL_NET=$(curl -s -X POST "$BASE/api/networks" \
  -H "Content-Type: application/json" -H "Authorization: Bearer $TOKEN_C" \
  -d '{"name":"to-delete"}')
DEL_ID=$(printf '%s' "$DEL_NET" | json_get "network_id")
[ -n "$DEL_ID" ] && assert_json "$DEL_NET" "true" || { fail "create to-delete failed ($DEL_NET)"; exit 1; }

DEL_RES=$(curl -s -X DELETE "$BASE/api/networks/$DEL_ID" -H "Authorization: Bearer $TOKEN_C")
assert_json "$DEL_RES" "true" && pass "delete network" || fail "delete failed ($DEL_RES)"

NETS_D=$(curl -s -H "Authorization: Bearer $TOKEN_C" "$BASE/api/networks")
printf '%s' "$NETS_D" | grep -q 'to-delete' && fail "deleted network still in list" || pass "deleted network gone"

CROSS_DEL_BODY="$WORK_TMP/cross_del.json"
CROSS_DEL=$(curl -s -o "$CROSS_DEL_BODY" -w "%{http_code}" -X DELETE "$BASE/api/networks/$NET_A_ID" \
  -H "Authorization: Bearer $TOKEN_B")
STILL_A=$(curl -s -H "Authorization: Bearer $TOKEN_A" "$BASE/api/networks/$NET_A_ID")
if [ "$CROSS_DEL" = "400" ] && assert_json "$(cat "$CROSS_DEL_BODY")" "false" "not your network" && assert_json "$STILL_A" "true"; then
  pass "cross-user delete rejected (400 not your network) and network intact"
else
  fail "cross-user delete check failed: code=$CROSS_DEL body=$(cat "$CROSS_DEL_BODY")"
fi
echo ""

echo "========================================="
echo "  Results: $PASS passed, $FAIL failed"
echo "========================================="
[ "$FAIL" -eq 0 ] && exit 0 || exit 1
