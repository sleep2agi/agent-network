#!/usr/bin/env bash
# New User Onboarding, First-Network Permission Isolation & Password Rotation E2E Gate (#6482, Refs #1532)
# Verifies:
#   - Isolated Hub startup, v3 auth + multi-network flags, unauth & legacy master-token rejection (401)
#   - First user bootstrap registration (admin role, utok_, duplicate rejection) & auto-created owner network
#   - Strict login (wrong password 401, strict utok_ format — zero fake-green fallback) & /api/auth/me profile
#   - Pure OSS /api/license removal (unauth 401/404, auth 404)
#   - Node token issuance (ntok_) & human-only endpoint boundaries (403 on password & node-token)
#   - MCP report_status / send_task / get_inbox + REST /api/status, /api/tasks, /api/stats
#   - Second user registration (weak password 400, role=user NOT admin, distinct isolated network)
#     & first-network isolation (no visibility, 403 on first-user network tasks, node inbox isolation)
#   - Password change (wrong old_password 400, rotated utok_, immediate old utok_ 401 revocation, re-login)
#   - 2 live mutation kill-proofs against server/src/auth.ts and server/src/server.ts
set -euo pipefail

unset COMMHUB_URL COMMHUB_TOKEN COMMHUB_NODE_ID COMMHUB_NETWORK_ID COMMHUB_ALIAS COMMHUB_AUTH_TOKEN ANET_HUB_URL

PASS=0
FAIL=0
pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1" >&2; FAIL=$((FAIL + 1)); }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_ROOT="${APP_ROOT:-/app}"
PORT="${COMMHUB_PORT:-9200}"
BASE="http://127.0.0.1:${PORT}"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/test1-newuser.XXXXXX")"
HOME="$WORK/home"
mkdir -p "$HOME"
chmod 700 "$HOME"
export HOME

HUB_PID=""
MUT1_PID=""
MUT2_PID=""

cleanup() {
  local rc=$?
  for pid in "${HUB_PID:-}" "${MUT1_PID:-}" "${MUT2_PID:-}"; do
    if [[ -n "$pid" ]]; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT

sh "$SCRIPT_DIR/../lib/verify-l1-source.sh" \
  "$SCRIPT_DIR/run.sh" \
  "${SOURCE_COMMIT:-}" \
  "${RUNSH_BLOB:-}" || exit 1

json_field() {
  local expr="$1"
  python3 -c '
import json, sys
raw = sys.stdin.read().strip()
# Handle SSE responses from /mcp (lines prefixed with "data: ")
if not raw.startswith("{") and "data:" in raw:
    for line in raw.splitlines():
        if line.startswith("data:"):
            candidate = line[5:].strip()
            if candidate.startswith("{"):
                raw = candidate
                break
data = json.loads(raw)
cur = data
for part in sys.argv[1].split("."):
    if part == "":
        continue
    if isinstance(cur, list):
        cur = cur[int(part)]
    elif isinstance(cur, dict):
        cur = cur.get(part)
    else:
        cur = None
        break
if cur is None:
    print("")
elif isinstance(cur, bool):
    print("true" if cur else "false")
elif isinstance(cur, (dict, list)):
    print(json.dumps(cur))
else:
    print(cur)
' "$expr" 2>/dev/null || true
}

mcp_text_field() {
  local expr="$1"
  python3 -c '
import json, sys
raw = sys.stdin.read().strip()
if not raw.startswith("{") and "data:" in raw:
    for line in raw.splitlines():
        if line.startswith("data:"):
            candidate = line[5:].strip()
            if candidate.startswith("{"):
                raw = candidate
                break
outer = json.loads(raw)
text = outer["result"]["content"][0]["text"]
cur = json.loads(text)
for part in sys.argv[1].split("."):
    if part == "":
        continue
    if isinstance(cur, list):
        cur = cur[int(part)]
    elif isinstance(cur, dict):
        cur = cur.get(part)
    else:
        cur = None
        break
if cur is None:
    print("")
elif isinstance(cur, bool):
    print("true" if cur else "false")
elif isinstance(cur, (dict, list)):
    print(json.dumps(cur))
else:
    print(cur)
' "$expr" 2>/dev/null || true
}

http_status() {
  curl -s -o /dev/null -w "%{http_code}" "$@"
}

mcp_call() {
  local base_url="$1"
  local tok="$2"
  local payload="$3"
  timeout 5 curl -s -X POST "${base_url}/mcp" \
    -H "Authorization: Bearer ${tok}" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d "$payload" 2>/dev/null || true
}

wait_hub_ready() {
  local base_url="$1"
  local log_file="$2"
  for _ in $(seq 1 120); do
    if curl -sf -o /dev/null --max-time 2 "${base_url}/health"; then
      return 0
    fi
    sleep 0.25
  done
  tail -n 40 "$log_file" >&2 || true
  return 1
}

free_port() {
  python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'
}

echo ""
echo "========================================="
echo "  Test 1: New User & First-Network Gate"
echo "========================================="
echo ""

# 1. Server startup & unauthenticated/legacy-token rejection
echo "1. Server startup & auth boundary..."
PORT="$PORT" COMMHUB_DB_PATH="$WORK/commhub.db" COMMHUB_AUTH_TOKEN="legacy-master-token" \
  bun run "${APP_ROOT}/server/src/index.ts" >"$WORK/hub.log" 2>&1 &
HUB_PID=$!
if ! wait_hub_ready "$BASE" "$WORK/hub.log"; then
  fail "server failed to start"
  exit 1
fi

HEALTH="$(curl -sf "$BASE/health")"
[[ "$(printf '%s' "$HEALTH" | json_field ok)" == "true" ]] \
  && pass "server started (ok=true)" || fail "server start: $HEALTH"
[[ "$(printf '%s' "$HEALTH" | json_field v3_auth)" == "true" ]] \
  && pass "v3 auth enabled" || fail "v3_auth: $HEALTH"
[[ "$(printf '%s' "$HEALTH" | json_field multi_network)" == "true" ]] \
  && pass "multi network enabled" || fail "multi_network: $HEALTH"

UNAUTH_CODE="$(http_status "$BASE/api/networks")"
[[ "$UNAUTH_CODE" == "401" ]] \
  && pass "unauthenticated /api/networks rejected with 401" || fail "unauth /api/networks returned HTTP $UNAUTH_CODE"

LEGACY_CODE="$(http_status "$BASE/api/networks" -H "Authorization: Bearer legacy-master-token")"
[[ "$LEGACY_CODE" == "401" ]] \
  && pass "legacy master-token rejected on /api/networks with 401" || fail "legacy master-token returned HTTP $LEGACY_CODE"
echo ""

# 2. Register first user (bootstrap admin)
echo "2. First-user registration..."
REG="$(curl -s -X POST "$BASE/api/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"username":"newuser","password":"pass123456"}')"
[[ "$(printf '%s' "$REG" | json_field ok)" == "true" ]] \
  && pass "register first user succeeded" || fail "register: $REG"
ROLE="$(printf '%s' "$REG" | json_field user.role)"
[[ "$ROLE" == "admin" ]] \
  && pass "first user is admin" || fail "first user role: $ROLE"
TOKEN="$(printf '%s' "$REG" | json_field token)"
[[ "$TOKEN" == utok_* ]] \
  && pass "first user received utok_" || fail "token format invalid"
REST_AUTH="Authorization: Bearer $TOKEN"

DUP_CODE="$(http_status -X POST "$BASE/api/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"username":"newuser","password":"AnotherStrongPass1"}')"
[[ "$DUP_CODE" == "400" ]] \
  && pass "duplicate username rejected with 400" || fail "duplicate username returned HTTP $DUP_CODE"
echo ""

# 3. Auto-created first network
echo "3. Auto-created first network..."
NETS="$(curl -s "$BASE/api/networks" -H "$REST_AUTH")"
NET_NAME="$(printf '%s' "$NETS" | json_field networks.0.network_name)"
NET_ROLE="$(printf '%s' "$NETS" | json_field networks.0.member_role)"
NET_ID="$(printf '%s' "$NETS" | json_field networks.0.network_id)"
[[ "$NET_NAME" == "newuser" && "$NET_ROLE" == "owner" ]] \
  && pass "auto-created network named after owner (member_role=owner)" || fail "auto-created network: $NETS"
[[ "$NET_ID" == net_* ]] \
  && pass "network_id present ($NET_ID)" || fail "network_id invalid: $NET_ID"
echo ""

# 4. Login (strict utok_ — zero fake-green fallback)
echo "4. Login & strict utok_ validation..."
BAD_LOGIN_CODE="$(http_status -X POST "$BASE/api/auth/login" \
  -H "Content-Type: application/json" \
  -d '{"username":"newuser","password":"wrong-password"}')"
[[ "$BAD_LOGIN_CODE" == "401" ]] \
  && pass "wrong password login rejected with 401" || fail "wrong password returned HTTP $BAD_LOGIN_CODE"

LOGIN="$(curl -s -X POST "$BASE/api/auth/login" \
  -H "Content-Type: application/json" \
  -d '{"username":"newuser","password":"pass123456"}')"
[[ "$(printf '%s' "$LOGIN" | json_field ok)" == "true" ]] \
  && pass "login succeeded" || fail "login: $LOGIN"
LOGIN_TOK="$(printf '%s' "$LOGIN" | json_field token)"
[[ "$LOGIN_TOK" == utok_* ]] \
  && pass "login strictly returns utok_" || fail "login did not return utok_"
TOKEN="$LOGIN_TOK"
REST_AUTH="Authorization: Bearer $TOKEN"
echo ""

# 5. Auth/me profile
echo "5. Profile (/api/auth/me)..."
ME="$(curl -s "$BASE/api/auth/me" -H "$REST_AUTH")"
[[ "$(printf '%s' "$ME" | json_field user.username)" == "newuser" && "$(printf '%s' "$ME" | json_field credential.kind)" == "user" ]] \
  && pass "auth/me returned newuser profile (credential.kind=user)" || fail "auth/me: $ME"
[[ "$(printf '%s' "$ME" | json_field networks.0.network_id)" == "$NET_ID" ]] \
  && pass "networks list in profile includes first network" || fail "auth/me networks: $ME"
echo ""

# 6. License removed (pure OSS, #3200)
echo "6. License removed (pure OSS)..."
LIC_UNAUTH="$(http_status "$BASE/api/license")"
case "$LIC_UNAUTH" in
  401|404) pass "unauthenticated /api/license rejected (HTTP $LIC_UNAUTH)" ;;
  *) fail "unauthenticated /api/license unexpectedly returned HTTP $LIC_UNAUTH" ;;
esac
LIC_AUTH="$(http_status "$BASE/api/license" -H "$REST_AUTH")"
[[ "$LIC_AUTH" == "404" ]] \
  && pass "authenticated /api/license returns 404 (no license concept)" || fail "authenticated /api/license returned HTTP $LIC_AUTH"
echo ""

# 7. Node token creation & human-only REST boundaries
echo "7. Node token & human-only boundaries..."
NTOK_RES="$(curl -s -X POST "$BASE/api/auth/node-token" \
  -H "$REST_AUTH" -H "Content-Type: application/json" \
  -d "{\"network_id\":\"${NET_ID}\",\"node_name\":\"test-bot\"}")"
NTOK="$(printf '%s' "$NTOK_RES" | json_field token)"
[[ "$(printf '%s' "$NTOK_RES" | json_field ok)" == "true" && "$NTOK" == ntok_* ]] \
  && pass "node token created for test-bot (ntok_)" || fail "node token creation: $NTOK_RES"

NTOK_MINT_CODE="$(http_status -X POST "$BASE/api/auth/node-token" \
  -H "Authorization: Bearer $NTOK" -H "Content-Type: application/json" \
  -d "{\"network_id\":\"${NET_ID}\",\"node_name\":\"sub-bot\"}")"
[[ "$NTOK_MINT_CODE" == "403" ]] \
  && pass "ntok_ rejected on human-only POST /api/auth/node-token (HTTP 403)" || fail "ntok_ on /api/auth/node-token returned HTTP $NTOK_MINT_CODE"

NTOK_PW_CODE="$(http_status -X POST "$BASE/api/auth/password" \
  -H "Authorization: Bearer $NTOK" -H "Content-Type: application/json" \
  -d '{"old_password":"pass123456","new_password":"NewStrongPass#2026"}')"
[[ "$NTOK_PW_CODE" == "403" ]] \
  && pass "ntok_ rejected on human-only POST /api/auth/password (HTTP 403)" || fail "ntok_ on /api/auth/password returned HTTP $NTOK_PW_CODE"
echo ""

# 8. MCP operations via node & user contexts
echo "8. MCP operations..."
R1="$(mcp_call "$BASE" "$NTOK" '{"jsonrpc":"2.0","id":"1","method":"tools/call","params":{"name":"report_status","arguments":{"resume_id":"test-1","alias":"test-bot","status":"idle"}}}')"
[[ "$(printf '%s' "$R1" | mcp_text_field ok)" == "true" ]] \
  && pass "MCP report_status succeeded" || fail "MCP report_status: $R1"

R_SPOOF="$(mcp_call "$BASE" "$NTOK" '{"jsonrpc":"2.0","id":"2a","method":"tools/call","params":{"name":"send_task","arguments":{"alias":"test-bot","task":"spoofed","from_session":"user"}}}')"
[[ "$(printf '%s' "$R_SPOOF" | mcp_text_field ok)" == "false" && "$(printf '%s' "$R_SPOOF" | mcp_text_field error)" == "from_session_identity_mismatch" ]] \
  && pass "MCP send_task rejects ntok_ spoofing from_session=user (from_session_identity_mismatch)" || fail "MCP send_task spoof guard: $R_SPOOF"

R2="$(mcp_call "$BASE" "$TOKEN" "{\"jsonrpc\":\"2.0\",\"id\":\"2\",\"method\":\"tools/call\",\"params\":{\"name\":\"send_task\",\"arguments\":{\"alias\":\"test-bot\",\"network_id\":\"${NET_ID}\",\"task\":\"hello world\"}}}")"
[[ "$(printf '%s' "$R2" | mcp_text_field ok)" == "true" ]] \
  && pass "MCP send_task via user utok_ succeeded" || fail "MCP send_task: $R2"

R3="$(mcp_call "$BASE" "$NTOK" '{"jsonrpc":"2.0","id":"3","method":"tools/call","params":{"name":"get_inbox","arguments":{"alias":"test-bot"}}}')"
[[ "$(printf '%s' "$R3" | mcp_text_field ok)" == "true" ]] && printf '%s' "$R3" | grep -Fq 'hello world' \
  && pass "MCP get_inbox returned delivered task" || fail "MCP get_inbox: $R3"
echo ""

# 9. REST APIs
echo "9. REST APIs..."
STATUS_RES="$(curl -s "$BASE/api/status?network_id=${NET_ID}" -H "$REST_AUTH")"
printf '%s' "$STATUS_RES" | grep -Fq 'test-bot' \
  && pass "GET /api/status lists test-bot" || fail "GET /api/status: $STATUS_RES"

TASKS_RES="$(curl -s "$BASE/api/tasks?network_id=${NET_ID}" -H "$REST_AUTH")"
printf '%s' "$TASKS_RES" | grep -Fq 'hello world' \
  && pass "GET /api/tasks lists delivered task" || fail "GET /api/tasks: $TASKS_RES"

STATS_RES="$(curl -s "$BASE/api/stats?network_id=${NET_ID}" -H "$REST_AUTH")"
[[ "$(printf '%s' "$STATS_RES" | json_field ok)" == "true" ]] \
  && pass "GET /api/stats succeeded" || fail "GET /api/stats: $STATS_RES"
echo ""

# 10. Second user registration & first-network permission isolation
echo "10. Second-user role boundary & first-network isolation..."
WEAK_CODE="$(http_status -X POST "$BASE/api/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"username":"seconduser","password":"123456"}')"
[[ "$WEAK_CODE" == "400" ]] \
  && pass "second user rejects weak password (HTTP 400)" || fail "weak password returned HTTP $WEAK_CODE"

REG2="$(curl -s -X POST "$BASE/api/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"username":"seconduser","password":"SecondUser#2026"}')"
ROLE2="$(printf '%s' "$REG2" | json_field user.role)"
UTOK2="$(printf '%s' "$REG2" | json_field token)"
NET2_ID="$(printf '%s' "$REG2" | json_field network_id)"
NTOK2="$(printf '%s' "$REG2" | json_field network_token)"
[[ "$(printf '%s' "$REG2" | json_field ok)" == "true" && "$ROLE2" == "user" ]] \
  && pass "second user registered with role=user (NOT admin)" || fail "second user role=$ROLE2 body=$REG2"
[[ "$NET2_ID" == net_* && "$NET2_ID" != "$NET_ID" ]] \
  && pass "second user received distinct isolated network ($NET2_ID)" || fail "second user network_id=$NET2_ID"

NETS2="$(curl -s "$BASE/api/networks" -H "Authorization: Bearer $UTOK2")"
if printf '%s' "$NETS2" | grep -Fq "$NET_ID"; then
  fail "second user leaked first user network_id in /api/networks"
else
  pass "second user cannot see first user network in /api/networks"
fi

CROSS_TASKS_CODE="$(http_status "$BASE/api/tasks?network_id=${NET_ID}" -H "Authorization: Bearer $UTOK2")"
[[ "$CROSS_TASKS_CODE" == "403" ]] \
  && pass "second user rejected on first user network GET /api/tasks (HTTP 403)" || fail "cross-network GET /api/tasks returned HTTP $CROSS_TASKS_CODE"

CROSS_INBOX="$(mcp_call "$BASE" "$NTOK2" '{"jsonrpc":"2.0","id":"4","method":"tools/call","params":{"name":"get_inbox","arguments":{"alias":"test-bot"}}}')"
if printf '%s' "$CROSS_INBOX" | grep -Fq "hello world"; then
  fail "second user node token read first user test-bot inbox!"
else
  pass "second user node token isolated from first user test-bot inbox"
fi
echo ""

# 11. Password change, immediate old-token revocation & re-login
echo "11. Password management & old-token revocation..."
BAD_PW_CODE="$(http_status -X POST "$BASE/api/auth/password" \
  -H "$REST_AUTH" -H "Content-Type: application/json" \
  -d '{"old_password":"wrong-old-pass","new_password":"NewStrongPass#2026"}')"
[[ "$BAD_PW_CODE" == "400" ]] \
  && pass "change password rejects wrong old_password (HTTP 400)" || fail "wrong old_password returned HTTP $BAD_PW_CODE"

OLD_TOKEN="$TOKEN"
PW="$(curl -s -X POST "$BASE/api/auth/password" \
  -H "$REST_AUTH" -H "Content-Type: application/json" \
  -d '{"old_password":"pass123456","new_password":"NewStrongPass#2026"}')"
NEW_TOK="$(printf '%s' "$PW" | json_field token)"
[[ "$(printf '%s' "$PW" | json_field ok)" == "true" && "$NEW_TOK" == utok_* && "$NEW_TOK" != "$OLD_TOKEN" ]] \
  && pass "change password succeeded and issued rotated utok_" || fail "change password: $PW"

OLD_ME_CODE="$(http_status "$BASE/api/auth/me" -H "Authorization: Bearer $OLD_TOKEN")"
[[ "$OLD_ME_CODE" == "401" ]] \
  && pass "old utok_ revoked immediately after password change (HTTP 401)" || fail "old utok_ still returned HTTP $OLD_ME_CODE"

OLD_PW_LOGIN_CODE="$(http_status -X POST "$BASE/api/auth/login" \
  -H "Content-Type: application/json" \
  -d '{"username":"newuser","password":"pass123456"}')"
[[ "$OLD_PW_LOGIN_CODE" == "401" ]] \
  && pass "login with old password rejected (HTTP 401)" || fail "old password login returned HTTP $OLD_PW_LOGIN_CODE"

RELOGIN="$(curl -s -X POST "$BASE/api/auth/login" \
  -H "Content-Type: application/json" \
  -d '{"username":"newuser","password":"NewStrongPass#2026"}')"
RELOGIN_TOK="$(printf '%s' "$RELOGIN" | json_field token)"
[[ "$(printf '%s' "$RELOGIN" | json_field ok)" == "true" && "$RELOGIN_TOK" == utok_* ]] \
  && pass "login with new password succeeded and returned utok_" || fail "new password login: $RELOGIN"
echo ""

# 12. Live Mutation 1: breaking first-user-only admin check in server/src/auth.ts turns Section 10 red
echo "12. Live mutation 1: breaking isFirstUser guard in server/src/auth.ts..."
MUT1_ROOT="$WORK/mut1"
mkdir -p "$MUT1_ROOT"
cp -a "${APP_ROOT}/contracts" "$MUT1_ROOT/contracts"
cp -a "${APP_ROOT}/server" "$MUT1_ROOT/server"
sed -i 's#const isFirstUser = !userCount || userCount\.cnt === 0;#const isFirstUser = true;#' "$MUT1_ROOT/server/src/auth.ts"
if cmp -s "${APP_ROOT}/server/src/auth.ts" "$MUT1_ROOT/server/src/auth.ts"; then
  fail "mutation 1: isFirstUser anchor did not match"
else
  MUT1_PORT="$(free_port)"
  MUT1_BASE="http://127.0.0.1:${MUT1_PORT}"
  PORT="$MUT1_PORT" COMMHUB_DB_PATH="$WORK/mut1.db" \
    bun run "$MUT1_ROOT/server/src/index.ts" >"$WORK/mut1.log" 2>&1 &
  MUT1_PID=$!
  if ! wait_hub_ready "$MUT1_BASE" "$WORK/mut1.log"; then
    fail "mutation 1: mutated Hub did not start"
  else
    curl -fsS -X POST "$MUT1_BASE/api/auth/register" -H "Content-Type: application/json" \
      -d '{"username":"mutfirst","password":"MutFirst#2026"}' >/dev/null
    MUT1_REG2="$(curl -s -X POST "$MUT1_BASE/api/auth/register" -H "Content-Type: application/json" \
      -d '{"username":"mutsecond","password":"MutSecond#2026"}')"
    MUT1_ROLE2="$(printf '%s' "$MUT1_REG2" | json_field user.role)"
    kill "$MUT1_PID" 2>/dev/null || true
    wait "$MUT1_PID" 2>/dev/null || true
    MUT1_PID=""
    if [[ "$MUT1_ROLE2" == "admin" ]]; then
      pass "mutation 1: breaking isFirstUser promoted second user to admin (turns role=user assertion red)"
    else
      fail "mutation 1: expected second user role=admin under mutation, got role=$MUT1_ROLE2"
    fi
  fi
fi
echo ""

# 13. Live Mutation 2: skipping old-token revocation in server/src/server.ts turns Section 11 red
echo "13. Live mutation 2: skipping old-token revocation on password change in server/src/server.ts..."
MUT2_ROOT="$WORK/mut2"
mkdir -p "$MUT2_ROOT"
cp -a "${APP_ROOT}/contracts" "$MUT2_ROOT/contracts"
cp -a "${APP_ROOT}/server" "$MUT2_ROOT/server"
sed -i 's#if (resolved\.tokenId) revokeToken(resolved\.user\.user_id, resolved\.tokenId);#/* mutated: skip old-token revocation */#' "$MUT2_ROOT/server/src/server.ts"
if cmp -s "${APP_ROOT}/server/src/server.ts" "$MUT2_ROOT/server/src/server.ts"; then
  fail "mutation 2: revokeToken anchor did not match"
else
  MUT2_PORT="$(free_port)"
  MUT2_BASE="http://127.0.0.1:${MUT2_PORT}"
  PORT="$MUT2_PORT" COMMHUB_DB_PATH="$WORK/mut2.db" \
    bun run "$MUT2_ROOT/server/src/index.ts" >"$WORK/mut2.log" 2>&1 &
  MUT2_PID=$!
  if ! wait_hub_ready "$MUT2_BASE" "$WORK/mut2.log"; then
    fail "mutation 2: mutated Hub did not start"
  else
    MUT2_REG="$(curl -fsS -X POST "$MUT2_BASE/api/auth/register" -H "Content-Type: application/json" \
      -d '{"username":"mutpw","password":"MutPwOld#2026"}')"
    MUT2_OLD_TOK="$(printf '%s' "$MUT2_REG" | json_field token)"
    curl -fsS -X POST "$MUT2_BASE/api/auth/password" \
      -H "Authorization: Bearer $MUT2_OLD_TOK" -H "Content-Type: application/json" \
      -d '{"old_password":"MutPwOld#2026","new_password":"MutPwNew#2026"}' >/dev/null
    MUT2_OLD_CODE="$(http_status "$MUT2_BASE/api/auth/me" -H "Authorization: Bearer $MUT2_OLD_TOK")"
    kill "$MUT2_PID" 2>/dev/null || true
    wait "$MUT2_PID" 2>/dev/null || true
    MUT2_PID=""
    if [[ "$MUT2_OLD_CODE" == "200" ]]; then
      pass "mutation 2: skipping revokeToken left old utok_ valid with HTTP 200 (turns 401 revocation assertion red)"
    else
      fail "mutation 2: expected HTTP 200 for unrevoked old utok_, got HTTP $MUT2_OLD_CODE"
    fi
  fi
fi
echo ""

echo "========================================="
echo "  Test 1 Result: $PASS passed, $FAIL failed"
echo "========================================="
echo ""
[[ "$FAIL" -eq 0 ]]
