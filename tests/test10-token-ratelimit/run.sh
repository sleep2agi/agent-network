#!/bin/bash
set -euo pipefail
PASS=0
FAIL=0

pass() { echo "  ✅ $1"; PASS=$((PASS+1)); }
fail() { echo "  ❌ $1"; FAIL=$((FAIL+1)); }

echo ""
echo "========================================="
echo "  Test 10: Token Boundaries + Rate Limit"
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
    -d '{"jsonrpc":"2.0","id":"1","method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test10","version":"1.0"}}}' \
    >/dev/null 2>&1 || true
  curl -s -X POST "$BASE/mcp" \
    -H "Authorization: Bearer $token" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":\"2\",\"method\":\"tools/call\",\"params\":{\"name\":\"$tool\",\"arguments\":$args_json}}"
}

echo "1. Setup users and networks..."
REG_A=$(curl -s -X POST "$BASE/api/auth/register" -H "Content-Type: application/json" \
  -d '{"username":"tokenuser","password":"pass123456"}')
assert_json "$REG_A" "true" && pass "register tokenuser" || { fail "register tokenuser ($REG_A)"; exit 1; }
NTOK_DEFAULT=$(printf '%s' "$REG_A" | json_get "network_token")
NET1=$(printf '%s' "$REG_A" | json_get "network_id")

LOGIN_A=$(curl -s -X POST "$BASE/api/auth/login" -H "Content-Type: application/json" \
  -d '{"username":"tokenuser","password":"pass123456"}')
UTOK=$(printf '%s' "$LOGIN_A" | json_get "token")

NODE1=$(curl -s -X POST "$BASE/api/auth/node-token" -H "Authorization: Bearer $UTOK" -H "Content-Type: application/json" \
  -d "{\"network_id\":\"$NET1\",\"node_name\":\"node-a\"}")
NTOK_NODE1=$(printf '%s' "$NODE1" | json_get "token")

NET2_RES=$(curl -s -X POST "$BASE/api/networks" -H "Authorization: Bearer $UTOK" -H "Content-Type: application/json" \
  -d '{"name":"second-net"}')
NET2=$(printf '%s' "$NET2_RES" | json_get "network_id")

NODE2=$(curl -s -X POST "$BASE/api/auth/node-token" -H "Authorization: Bearer $UTOK" -H "Content-Type: application/json" \
  -d "{\"network_id\":\"$NET2\",\"node_name\":\"worker-net2\"}")
NTOK_NET2=$(printf '%s' "$NODE2" | json_get "token")

REG_B=$(curl -s -X POST "$BASE/api/auth/register" -H "Content-Type: application/json" \
  -d '{"username":"otheruser","password":"pass123456"}')
NET_OTHER=$(printf '%s' "$REG_B" | json_get "network_id")

[ -n "$UTOK" ] && [ -n "$NTOK_DEFAULT" ] && [ -n "$NTOK_NODE1" ] && [ -n "$NET1" ] && [ -n "$NET2" ] && [ -n "$NTOK_NET2" ] && [ -n "$NET_OTHER" ] \
  && pass "setup tokens and networks" || { fail "setup tokens and networks"; exit 1; }
echo ""

echo "2. Dual token boundary..."
UNAUTH_CODE=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/api/auth/me")
[ "$UNAUTH_CODE" = "401" ] && pass "unauthenticated /api/auth/me rejected (401)" || fail "unauthenticated /api/auth/me expected 401 got $UNAUTH_CODE"

ME=$(curl -s -H "Authorization: Bearer $UTOK" "$BASE/api/auth/me")
assert_json "$ME" "true" && pass "utok can access /api/auth/me" || fail "utok auth/me ($ME)"

NETS=$(curl -s -H "Authorization: Bearer $UTOK" "$BASE/api/networks")
assert_json "$NETS" "true" && pass "utok can access /api/networks" || fail "utok networks ($NETS)"

UTOK_MCP=$(mcp_call "$UTOK" "report_status" "{\"resume_id\":\"utok-test\",\"alias\":\"utok-agent\",\"status\":\"idle\",\"network_id\":\"$NET1\"}")
assert_mcp_json "$UTOK_MCP" "false" "network_token_required" \
  && pass "utok blocked from MCP tool (network_token_required)" \
  || fail "utok unexpectedly allowed MCP tool ($UTOK_MCP)"

# #203 token->alias guard: default ntok (bound to tokenuser) must not spoof alias "node-a"
NTOK_SPOOF=$(mcp_call "$NTOK_DEFAULT" "report_status" "{\"resume_id\":\"spoof-test\",\"alias\":\"node-a\",\"status\":\"idle\",\"network_id\":\"$NET1\"}")
assert_mcp_json "$NTOK_SPOOF" "false" "alias_identity_mismatch" \
  && pass "ntok blocked from spoofing mismatched alias (alias_identity_mismatch)" \
  || fail "ntok alias spoof not rejected ($NTOK_SPOOF)"

NTOK_MCP=$(mcp_call "$NTOK_NODE1" "report_status" "{\"resume_id\":\"ntok-test\",\"alias\":\"node-a\",\"status\":\"idle\",\"network_id\":\"$NET1\"}")
assert_mcp_json "$NTOK_MCP" "true" || fail "ntok report_status returned non-ok ($NTOK_MCP)"
STATUS_NODE_A=$(curl -s -H "Authorization: Bearer $UTOK" "$BASE/api/status?network_id=$NET1")
printf '%s' "$STATUS_NODE_A" | python3 -c 'import json,sys
d = json.load(sys.stdin)
sessions = d.get("sessions") or []
ok = any(s.get("alias") == "node-a" and s.get("status") == "idle" for s in sessions)
sys.exit(0 if ok else 1)' \
  && pass "ntok can operate MCP in bound network" || fail "ntok MCP failed ($STATUS_NODE_A)"

# Cross-network isolation: node-a token bound to NET1 passing network_id=NET2 must never write into NET2
NTOK_CROSS=$(mcp_call "$NTOK_NODE1" "report_status" "{\"resume_id\":\"ntok-cross\",\"alias\":\"node-a\",\"status\":\"working\",\"network_id\":\"$NET2\"}")
STATUS_NET2=$(curl -s -H "Authorization: Bearer $UTOK" "$BASE/api/status?network_id=$NET2")
printf '%s' "$STATUS_NET2" | python3 -c 'import json,sys
d = json.load(sys.stdin)
sessions = d.get("sessions") or []
leaked = any(s.get("alias") == "node-a" or s.get("resume_id") == "ntok-cross" for s in sessions)
sys.exit(1 if leaked else 0)' \
  && pass "ntok cannot affect other network" || fail "ntok wrote into other network ($STATUS_NET2)"

STATUS_NET1=$(curl -s -H "Authorization: Bearer $UTOK" "$BASE/api/status?network_id=$NET1")
printf '%s' "$STATUS_NET1" | python3 -c 'import json,sys
d = json.load(sys.stdin)
sessions = d.get("sessions") or []
pinned = any(s.get("alias") == "node-a" and s.get("status") == "working" for s in sessions)
sys.exit(0 if pinned else 1)' \
  && pass "ntok stays bound to original network" || fail "ntok did not land in bound network ($STATUS_NET1)"

OTHER_NET=$(curl -s -H "Authorization: Bearer $NTOK_DEFAULT" "$BASE/api/networks")
printf '%s' "$OTHER_NET" | python3 -c 'import json,sys
net1, net2, net_other = sys.argv[1], sys.argv[2], sys.argv[3]
d = json.load(sys.stdin)
ids = [n.get("network_id") for n in (d.get("networks") or [])]
ok = (ids == [net1]) and (net2 not in ids) and (net_other not in ids)
sys.exit(0 if ok else 1)' "$NET1" "$NET2" "$NET_OTHER" \
  && pass "ntok only sees bound network" || fail "ntok network visibility leaked ($OTHER_NET)"

NTOK_MINT_BODY="$WORK_TMP/ntok_mint.json"
NTOK_MINT_CODE=$(curl -s -o "$NTOK_MINT_BODY" -w "%{http_code}" -X POST "$BASE/api/auth/tokens" \
  -H "Authorization: Bearer $NTOK_DEFAULT" -H "Content-Type: application/json" \
  -d '{"name":"forbidden-from-ntok"}')
if [ "$NTOK_MINT_CODE" = "403" ] && assert_json "$(cat "$NTOK_MINT_BODY")" "false" "user_token_required"; then
  pass "ntok blocked from human-only POST /api/auth/tokens (403 user_token_required)"
else
  fail "ntok POST /api/auth/tokens expected 403 user_token_required got $NTOK_MINT_CODE ($(cat "$NTOK_MINT_BODY"))"
fi
echo ""

echo "3. Revoked and expired tokens..."
FULL_CREATE=$(curl -s -X POST "$BASE/api/auth/tokens" -H "Authorization: Bearer $UTOK" -H "Content-Type: application/json" \
  -d '{"name":"revoked-soon"}')
FULL_TOKEN=$(printf '%s' "$FULL_CREATE" | json_get "token")
FULL_ID=$(printf '%s' "$FULL_CREATE" | json_get "token_id")
[ -n "$FULL_TOKEN" ] && [ -n "$FULL_ID" ] && pass "create full token" || fail "create full token ($FULL_CREATE)"

REVOKE=$(curl -s -X DELETE "$BASE/api/auth/tokens/$FULL_ID" -H "Authorization: Bearer $UTOK")
assert_json "$REVOKE" "true" && pass "revoke token API" || fail "revoke token API ($REVOKE)"

REVOKED_CODE=$(curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $FULL_TOKEN" "$BASE/api/auth/me")
[ "$REVOKED_CODE" = "401" ] && pass "revoked token rejected immediately (401)" || fail "revoked token still works ($REVOKED_CODE)"

EXP_CREATE=$(curl -s -X POST "$BASE/api/auth/tokens" -H "Authorization: Bearer $UTOK" -H "Content-Type: application/json" \
  -d '{"name":"expire-soon"}')
EXP_TOKEN=$(printf '%s' "$EXP_CREATE" | json_get "token")
EXP_ID=$(printf '%s' "$EXP_CREATE" | json_get "token_id")
python3 - "$DB_PATH" "$EXP_ID" <<'PY'
import sqlite3, sys
db_path, token_id = sys.argv[1], sys.argv[2]
conn = sqlite3.connect(db_path)
conn.execute("UPDATE api_tokens SET expires_at = datetime('now', '-1 minute') WHERE token_id = ?", (token_id,))
conn.commit()
conn.close()
PY
EXP_CODE=$(curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $EXP_TOKEN" "$BASE/api/networks")
[ "$EXP_CODE" = "401" ] && pass "expired token rejected (401)" || fail "expired token still works ($EXP_CODE)"
echo ""

echo "4. Rate limit and account lockout..."
LOCK_PRE_OK=1
for i in $(seq 1 5); do
  code=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/auth/login" \
    -H "Content-Type: application/json" -H "X-Forwarded-For: 9.9.9.9" \
    -d '{"username":"tokenuser","password":"wrongpass"}')
  if [ "$code" != "401" ]; then
    fail "same-account login attempt $i expected 401 got $code"
    LOCK_PRE_OK=0
    break
  fi
done
if [ "$LOCK_PRE_OK" = "1" ]; then
  LOCK_HDR="$WORK_TMP/lock_hdr.txt"
  LOCK_BODY="$WORK_TMP/lock_body.json"
  LOCK_CODE=$(curl -s -D "$LOCK_HDR" -o "$LOCK_BODY" -w "%{http_code}" -X POST "$BASE/api/auth/login" \
    -H "Content-Type: application/json" -H "X-Forwarded-For: 9.9.9.9" \
    -d '{"username":"tokenuser","password":"wrongpass"}')
  if [ "$LOCK_CODE" = "429" ] \
    && assert_json "$(cat "$LOCK_BODY")" "false" "login_locked" \
    && grep -iq '^retry-after:' "$LOCK_HDR"; then
    pass "6th same-account failed login hits 429 login_locked with Retry-After"
  else
    fail "6th same-account login expected 429 login_locked got $LOCK_CODE ($(cat "$LOCK_BODY"))"
  fi
fi

IP_PRE_OK=1
for i in $(seq 1 10); do
  code=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/auth/login" \
    -H "Content-Type: application/json" -H "X-Forwarded-For: 9.9.9.10" \
    -d "{\"username\":\"flood_user_$i\",\"password\":\"wrongpass\"}")
  if [ "$code" != "401" ]; then
    fail "per-IP login attempt $i expected 401 got $code"
    IP_PRE_OK=0
    break
  fi
done
if [ "$IP_PRE_OK" = "1" ]; then
  RL_HDR="$WORK_TMP/rl_hdr.txt"
  RL_BODY="$WORK_TMP/rl_body.json"
  LOGIN_11=$(curl -s -D "$RL_HDR" -o "$RL_BODY" -w "%{http_code}" -X POST "$BASE/api/auth/login" \
    -H "Content-Type: application/json" -H "X-Forwarded-For: 9.9.9.10" \
    -d '{"username":"flood_user_11","password":"wrongpass"}')
  if [ "$LOGIN_11" = "429" ] \
    && assert_json "$(cat "$RL_BODY")" "false" "rate_limited" \
    && grep -iq '^retry-after:' "$RL_HDR"; then
    pass "11th per-IP login attempt hits 429 rate_limited with Retry-After"
  else
    fail "11th per-IP login attempt expected 429 rate_limited got $LOGIN_11 ($(cat "$RL_BODY"))"
  fi
fi

REG_PRE_OK=1
for i in $(seq 1 30); do
  code=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/api/auth/register" \
    -H "Content-Type: application/json" -H "X-Forwarded-For: 8.8.8.8" \
    -d "{\"username\":\"rlreg$i\",\"password\":\"pass123456\"}")
  if [ "$code" != "200" ]; then
    fail "register attempt $i expected 200 got $code"
    REG_PRE_OK=0
    break
  fi
done
if [ "$REG_PRE_OK" = "1" ]; then
  REG_BODY="$WORK_TMP/reg31.json"
  REG_31=$(curl -s -o "$REG_BODY" -w "%{http_code}" -X POST "$BASE/api/auth/register" \
    -H "Content-Type: application/json" -H "X-Forwarded-For: 8.8.8.8" \
    -d '{"username":"rlreg31","password":"pass123456"}')
  if [ "$REG_31" = "429" ] \
    && assert_json "$(cat "$REG_BODY")" "false" "too many requests, try again later"; then
    pass "31st register attempt hits 429"
  else
    fail "31st register attempt expected 429 got $REG_31 ($(cat "$REG_BODY"))"
  fi
fi
echo ""

echo "========================================="
echo "  Results: $PASS passed, $FAIL failed"
echo "========================================="
[ "$FAIL" -eq 0 ] && exit 0 || exit 1
