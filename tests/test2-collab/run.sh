#!/usr/bin/env bash
# Multi-User Collaboration, Invite/Role Boundaries & Cross-Network Isolation Gate (#6482, Refs #1532)
# Upgraded from deprecated COMMHUB_AUTH_TOKEN + fixed sleep 3 to real V3 utok_/ntok_ auth,
# deterministic /health polling, strict 401/403 assertions (zero fake-green fallbacks),
# #488 member-removal token revocation, and 2 live mutation kill-proofs against server/src/auth.ts.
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

WORK="$(mktemp -d "${TMPDIR:-/tmp}/test2-collab.XXXXXX")"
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

free_port() {
  python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'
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

json_field() {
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
  local tok="$1"
  local tool="$2"
  local args="$3"
  timeout 10 curl -s -X POST "${BASE}/mcp" \
    -H "Authorization: Bearer ${tok}" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":\"t\",\"method\":\"tools/call\",\"params\":{\"name\":\"${tool}\",\"arguments\":${args}}}" 2>/dev/null || true
}

echo ""
echo "========================================="
echo "  Test 2: Multi-User Collaboration Gate"
echo "========================================="
echo ""

# Start isolated Hub with deterministic /health poll (replaces fixed sleep 3)
PORT="$PORT" COMMHUB_DB_PATH="$WORK/commhub.db" COMMHUB_AUTH_TOKEN="legacy-deprecated-master" \
  bun run "${APP_ROOT}/server/src/index.ts" >"$WORK/hub.log" 2>&1 &
HUB_PID=$!
if ! wait_hub_ready "$BASE" "$WORK/hub.log"; then
  fail "CommHub server failed to start"
  exit 1
fi
pass "Hub started cleanly via deterministic /health poll"

LEGACY_MCP_CODE="$(http_status -X POST "$BASE/mcp" \
  -H "Authorization: Bearer legacy-deprecated-master" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}')"
[[ "$LEGACY_MCP_CODE" == "401" ]] \
  && pass "deprecated master-token rejected on /mcp (HTTP 401)" || fail "legacy master-token returned HTTP $LEGACY_MCP_CODE"

# 1. Register user A (admin) and user B (regular)
echo "1. Register two users..."
RA="$(curl -s -X POST "$BASE/api/auth/register" -H "Content-Type: application/json" \
  -d '{"username":"alice","password":"AlicePass#2026"}')"
TA="$(printf '%s' "$RA" | json_field token)"
ROLE_A="$(printf '%s' "$RA" | json_field user.role)"
ALICE_UID="$(printf '%s' "$RA" | json_field user.user_id)"
NET_A="$(printf '%s' "$RA" | json_field network_id)"
[[ "$(printf '%s' "$RA" | json_field ok)" == "true" && "$TA" == utok_* && "$ROLE_A" == "admin" ]] \
  && pass "alice registered as first user (role=admin, utok_)" || fail "register alice: $RA"

RB="$(curl -s -X POST "$BASE/api/auth/register" -H "Content-Type: application/json" \
  -d '{"username":"bob","password":"BobPass#2026"}')"
TB="$(printf '%s' "$RB" | json_field token)"
ROLE_B="$(printf '%s' "$RB" | json_field user.role)"
NET_B="$(printf '%s' "$RB" | json_field network_id)"
[[ "$(printf '%s' "$RB" | json_field ok)" == "true" && "$TB" == utok_* && "$ROLE_B" == "user" ]] \
  && pass "bob registered as regular user (role=user, utok_)" || fail "register bob: $RB"

[[ "$NET_A" == net_* && "$NET_B" == net_* && "$NET_A" != "$NET_B" ]] \
  && pass "alice and bob received distinct private networks ($NET_A vs $NET_B)" || fail "network ids invalid: $NET_A / $NET_B"
HA="Authorization: Bearer $TA"
HB="Authorization: Bearer $TB"
echo ""

# 2. Pre-invite network isolation (strict HTTP 403)
echo "2. Pre-invite network isolation..."
[[ "$(http_status "$BASE/api/networks/$NET_A" -H "$HB")" == "403" ]] \
  && pass "bob blocked from alice network details (HTTP 403)" || fail "bob not blocked from alice network"
[[ "$(http_status "$BASE/api/networks/$NET_A/members" -H "$HB")" == "403" ]] \
  && pass "bob blocked from alice members list (HTTP 403)" || fail "bob not blocked from alice members"
[[ "$(http_status "$BASE/api/tasks?network_id=$NET_A" -H "$HB")" == "403" ]] \
  && pass "bob blocked from alice tasks (HTTP 403)" || fail "bob not blocked from alice tasks"
[[ "$(http_status -X POST "$BASE/api/networks/$NET_A/invite" -H "$HB" -H "Content-Type: application/json" -d '{"role":"member","max_uses":1}')" == "403" ]] \
  && pass "non-member bob blocked from creating invite in alice network (HTTP 403)" || fail "bob created invite in alice network"
echo ""

# 3. Invite + join + member role boundary
echo "3. Invite + join + member role boundaries..."
INV="$(curl -s -X POST "$BASE/api/networks/$NET_A/invite" -H "$HA" -H "Content-Type: application/json" \
  -d '{"role":"member","max_uses":1}')"
CODE="$(printf '%s' "$INV" | json_field invite_code)"
[[ "$(printf '%s' "$INV" | json_field ok)" == "true" && "$CODE" == inv_* ]] \
  && pass "alice created single-use member invite ($CODE)" || fail "create invite: $INV"

JOIN="$(curl -s -X POST "$BASE/api/networks/join" -H "$HB" -H "Content-Type: application/json" \
  -d "{\"invite_code\":\"$CODE\"}")"
[[ "$(printf '%s' "$JOIN" | json_field ok)" == "true" && "$(printf '%s' "$JOIN" | json_field network_id)" == "$NET_A" && "$(printf '%s' "$JOIN" | json_field role)" == "member" ]] \
  && pass "bob joined alice network as member" || fail "bob join: $JOIN"

R_AFTER_JOIN="$(curl -s "$BASE/api/networks/$NET_A" -H "$HB")"
[[ "$(http_status "$BASE/api/networks/$NET_A" -H "$HB")" == "200" && "$(printf '%s' "$R_AFTER_JOIN" | json_field network.network_name)" == "alice" ]] \
  && pass "bob can now read alice network details (HTTP 200)" || fail "bob network read after join: $R_AFTER_JOIN"

[[ "$(http_status -X POST "$BASE/api/networks/$NET_A/invite" -H "$HB" -H "Content-Type: application/json" -d '{"role":"admin","max_uses":1}')" == "403" ]] \
  && pass "member bob cannot mint invites in alice network (HTTP 403)" || fail "member bob minted invite!"

[[ "$(http_status -X DELETE "$BASE/api/networks/$NET_A/members/$ALICE_UID" -H "$HB")" == "403" ]] \
  && pass "member bob cannot remove owner alice (HTTP 403)" || fail "member bob removed owner alice!"
echo ""

# 4. Members listing
echo "4. Member listing & roles..."
MEMBERS="$(curl -s "$BASE/api/networks/$NET_A/members" -H "$HA")"
ALICE_NET_ROLE="$(printf '%s' "$MEMBERS" | python3 -c 'import json,sys; ms=json.load(sys.stdin).get("members",[]); print(next((m["role"] for m in ms if m["username"]=="alice"),""))')"
BOB_NET_ROLE="$(printf '%s' "$MEMBERS" | python3 -c 'import json,sys; ms=json.load(sys.stdin).get("members",[]); print(next((m["role"] for m in ms if m["username"]=="bob"),""))')"
BOB_UID="$(printf '%s' "$MEMBERS" | python3 -c 'import json,sys; ms=json.load(sys.stdin).get("members",[]); print(next((m["user_id"] for m in ms if m["username"]=="bob"),""))')"
[[ "$ALICE_NET_ROLE" == "owner" && "$BOB_NET_ROLE" == "member" && -n "$BOB_UID" ]] \
  && pass "members list accurately shows alice=owner and bob=member" || fail "members list mismatch: $MEMBERS"
echo ""

# 5. Real V3 node-token & cross-network task isolation
echo "5. Cross-network task isolation..."
ALICE_BOT_NTOK="$(curl -fsS -X POST "$BASE/api/auth/node-token" -H "$HA" -H "Content-Type: application/json" \
  -d "{\"network_id\":\"${NET_A}\",\"node_name\":\"alice-bot\"}" | json_field token)"
[[ "$ALICE_BOT_NTOK" == ntok_* ]] \
  && pass "alice minted node token (ntok_) for alice-bot" || fail "alice-bot node-token mint failed"

RS_RESP="$(mcp_call "$ALICE_BOT_NTOK" "report_status" '{"resume_id":"alice-bot-1","alias":"alice-bot","status":"idle"}')"
[[ "$(printf '%s' "$RS_RESP" | mcp_text_field ok)" == "true" ]] \
  && pass "alice-bot registered idle via ntok_" || fail "alice-bot report_status: $RS_RESP"

ST_RESP="$(mcp_call "$TA" "send_task" "{\"alias\":\"alice-bot\",\"task\":\"alice secret task\",\"from_session\":\"alice\",\"network_id\":\"${NET_A}\"}")"
[[ "$(printf '%s' "$ST_RESP" | mcp_text_field ok)" == "true" ]] \
  && pass "alice sent task in NET_A (strict ok=true)" || fail "alice send_task: $ST_RESP"

BOB_OWN_TASKS="$(curl -s "$BASE/api/tasks?network_id=${NET_B}" -H "$HB")"
if printf '%s' "$BOB_OWN_TASKS" | grep -Fq "alice secret task"; then
  fail "alice secret task leaked into bob's private network NET_B!"
else
  pass "alice secret task isolated from bob's private network NET_B"
fi
echo ""

# 6. Invite code exhaustion (max_uses=1)
echo "6. Invite code exhaustion..."
JOIN2="$(curl -s -X POST "$BASE/api/networks/join" -H "$HB" -H "Content-Type: application/json" \
  -d "{\"invite_code\":\"$CODE\"}")"
[[ "$(printf '%s' "$JOIN2" | json_field ok)" == "false" ]] && printf '%s' "$JOIN2" | grep -qE 'already a member|fully used' \
  && pass "bob cannot reuse exhausted invite code" || fail "invite code reuse: $JOIN2"

RC="$(curl -s -X POST "$BASE/api/auth/register" -H "Content-Type: application/json" \
  -d '{"username":"charlie","password":"CharliePass#2026"}')"
TC="$(printf '%s' "$RC" | json_field token)"
HC="Authorization: Bearer $TC"

JOIN3="$(curl -s -X POST "$BASE/api/networks/join" -H "$HC" -H "Content-Type: application/json" \
  -d "{\"invite_code\":\"$CODE\"}")"
[[ "$(printf '%s' "$JOIN3" | json_field ok)" == "false" && "$(printf '%s' "$JOIN3" | json_field error)" == "invite code fully used" ]] \
  && pass "exhausted invite code strictly rejected for charlie (invite code fully used)" || fail "exhausted invite: $JOIN3"

[[ "$(http_status "$BASE/api/tasks?network_id=$NET_A" -H "$HC")" == "403" ]] \
  && pass "non-member charlie blocked from NET_A tasks (HTTP 403)" || fail "charlie accessed NET_A tasks!"
echo ""

# 7. Token creation isolation (POST /api/auth/tokens) & restricted-member default guard
echo "7. Network token creation isolation & restricted-member guard..."
BTOK_RESTRICTED="$(curl -s -X POST "$BASE/api/auth/tokens" -H "$HB" -H "Content-Type: application/json" \
  -d "{\"name\":\"bob-tok-early\",\"network_id\":\"$NET_A\"}")"
[[ "$(printf '%s' "$BTOK_RESTRICTED" | json_field ok)" == "false" && "$(printf '%s' "$BTOK_RESTRICTED" | json_field error)" == "restricted members cannot create network tokens" ]] \
  && pass "newly joined restricted member bob blocked from minting NET_A token by default" || fail "restricted member guard: $BTOK_RESTRICTED"

[[ "$(http_status -X PUT "$BASE/api/networks/$NET_A/members/$BOB_UID/agent-grants" -H "$HB" -H "Content-Type: application/json" -d '{"agent_access":"all"}')" == "403" ]] \
  && pass "member bob cannot self-escalate agent_access=all (HTTP 403)" || fail "bob self-escalated agent_access!"

GRANT_ALL="$(curl -s -X PUT "$BASE/api/networks/$NET_A/members/$BOB_UID/agent-grants" -H "$HA" -H "Content-Type: application/json" \
  -d '{"agent_access":"all"}')"
[[ "$(printf '%s' "$GRANT_ALL" | json_field ok)" == "true" && "$(printf '%s' "$GRANT_ALL" | json_field agent_access)" == "all" ]] \
  && pass "owner alice granted bob agent_access=all" || fail "alice grant agent_access=all: $GRANT_ALL"

BTOK_RES="$(curl -s -X POST "$BASE/api/auth/tokens" -H "$HB" -H "Content-Type: application/json" \
  -d "{\"name\":\"bob-tok\",\"network_id\":\"$NET_A\"}")"
BOB_NET_TOK="$(printf '%s' "$BTOK_RES" | json_field token)"
[[ "$(printf '%s' "$BTOK_RES" | json_field ok)" == "true" && "$BOB_NET_TOK" == atok_* ]] \
  && pass "unrestricted member bob created network API token for joined NET_A (atok_)" || fail "bob token create: $BTOK_RES"

[[ "$(http_status "$BASE/api/status?network_id=$NET_A" -H "Authorization: Bearer $BOB_NET_TOK")" == "200" ]] \
  && pass "bob's NET_A network token works while bob is a member (HTTP 200)" || fail "bob network token rejected while member"

CTOK_RES="$(curl -s -X POST "$BASE/api/auth/tokens" -H "$HC" -H "Content-Type: application/json" \
  -d "{\"name\":\"hack\",\"network_id\":\"$NET_A\"}")"
[[ "$(printf '%s' "$CTOK_RES" | json_field ok)" == "false" && "$(printf '%s' "$CTOK_RES" | json_field error)" == "not a member of this network" ]] \
  && pass "non-member charlie blocked from minting NET_A token (not a member of this network)" || fail "charlie token create: $CTOK_RES"
echo ""

# 8. Member removal + #488 immediate token revocation + owner self-removal guard
echo "8. Member removal & #488 immediate token revocation..."
DEL="$(curl -s -X DELETE "$BASE/api/networks/$NET_A/members/$BOB_UID" -H "$HA")"
[[ "$(printf '%s' "$DEL" | json_field ok)" == "true" ]] \
  && pass "alice removed bob from NET_A" || fail "remove bob: $DEL"

[[ "$(http_status "$BASE/api/networks/$NET_A" -H "$HB")" == "403" \
  && "$(http_status "$BASE/api/tasks?network_id=$NET_A" -H "$HB")" == "403" ]] \
  && pass "removed bob immediately blocked from NET_A REST endpoints (HTTP 403)" || fail "bob still has NET_A access after removal"

[[ "$(http_status "$BASE/api/status?network_id=$NET_A" -H "Authorization: Bearer $BOB_NET_TOK")" == "401" ]] \
  && pass "#488: bob's previously minted NET_A token immediately revoked on removal (HTTP 401)" || fail "bob's NET_A token still valid after removal!"

SELF_DEL="$(curl -s -X DELETE "$BASE/api/networks/$NET_A/members/$ALICE_UID" -H "$HA")"
[[ "$(printf '%s' "$SELF_DEL" | json_field ok)" == "false" && "$(printf '%s' "$SELF_DEL" | json_field error)" == "cannot remove owner" ]] \
  && pass "owner cannot be removed from network (cannot remove owner)" || fail "owner removal guard: $SELF_DEL"
echo ""

# 9. Live Mutation 1: disabling max_uses exhaustion check in server/src/auth.ts turns Section 6 red
echo "9. Live mutation 1: disabling invite max_uses exhaustion guard in server/src/auth.ts..."
MUT1_ROOT="$WORK/mut1"
mkdir -p "$MUT1_ROOT"
cp -a "${APP_ROOT}/contracts" "$MUT1_ROOT/contracts"
cp -a "${APP_ROOT}/server" "$MUT1_ROOT/server"
sed -i 's#if (invite\.max_uses > 0 && invite\.used_count >= invite\.max_uses) return { ok: false, error: "invite code fully used" };#if (false \&\& invite.max_uses > 0 \&\& invite.used_count >= invite.max_uses) return { ok: false, error: "invite code fully used" };#' "$MUT1_ROOT/server/src/auth.ts"
if cmp -s "${APP_ROOT}/server/src/auth.ts" "$MUT1_ROOT/server/src/auth.ts"; then
  fail "mutation 1: invite exhaustion anchor did not match"
else
  MUT1_PORT="$(free_port)"
  MUT1_BASE="http://127.0.0.1:${MUT1_PORT}"
  PORT="$MUT1_PORT" COMMHUB_DB_PATH="$WORK/mut1.db" \
    bun run "$MUT1_ROOT/server/src/index.ts" >"$WORK/mut1.log" 2>&1 &
  MUT1_PID=$!
  if ! wait_hub_ready "$MUT1_BASE" "$WORK/mut1.log"; then
    fail "mutation 1: mutated Hub did not start"
  else
    M1_A="$(curl -fsS -X POST "$MUT1_BASE/api/auth/register" -H "Content-Type: application/json" -d '{"username":"m1a","password":"M1Alice#2026"}')"
    M1_TA="$(printf '%s' "$M1_A" | json_field token)"
    M1_NET="$(printf '%s' "$M1_A" | json_field network_id)"
    M1_TB="$(curl -fsS -X POST "$MUT1_BASE/api/auth/register" -H "Content-Type: application/json" -d '{"username":"m1b","password":"M1Bob#2026"}' | json_field token)"
    M1_TC="$(curl -fsS -X POST "$MUT1_BASE/api/auth/register" -H "Content-Type: application/json" -d '{"username":"m1c","password":"M1Charlie#2026"}' | json_field token)"
    M1_CODE="$(curl -fsS -X POST "$MUT1_BASE/api/networks/$M1_NET/invite" -H "Authorization: Bearer $M1_TA" -H "Content-Type: application/json" -d '{"role":"member","max_uses":1}' | json_field invite_code)"
    curl -fsS -X POST "$MUT1_BASE/api/networks/join" -H "Authorization: Bearer $M1_TB" -H "Content-Type: application/json" -d "{\"invite_code\":\"$M1_CODE\"}" >/dev/null
    M1_J3="$(curl -s -X POST "$MUT1_BASE/api/networks/join" -H "Authorization: Bearer $M1_TC" -H "Content-Type: application/json" -d "{\"invite_code\":\"$M1_CODE\"}")"
    kill "$MUT1_PID" 2>/dev/null || true
    wait "$MUT1_PID" 2>/dev/null || true
    MUT1_PID=""
    if [[ "$(printf '%s' "$M1_J3" | json_field ok)" == "true" ]]; then
      pass "mutation 1: disabling max_uses guard let charlie join on exhausted invite (turns Section 6 assertion red)"
    else
      fail "mutation 1: expected exhausted invite to succeed under mutation, got: $M1_J3"
    fi
  fi
fi
echo ""

# 10. Live Mutation 2: disabling non-member token creation guard in server/src/auth.ts turns Section 7 red
echo "10. Live mutation 2: disabling non-member createToken guard in server/src/auth.ts..."
MUT2_ROOT="$WORK/mut2"
mkdir -p "$MUT2_ROOT"
cp -a "${APP_ROOT}/contracts" "$MUT2_ROOT/contracts"
cp -a "${APP_ROOT}/server" "$MUT2_ROOT/server"
sed -i 's#if (!role) return { ok: false, error: "not a member of this network" };#if (false \&\& !role) return { ok: false, error: "not a member of this network" };#' "$MUT2_ROOT/server/src/auth.ts"
if cmp -s "${APP_ROOT}/server/src/auth.ts" "$MUT2_ROOT/server/src/auth.ts"; then
  fail "mutation 2: non-member createToken anchor did not match"
else
  MUT2_PORT="$(free_port)"
  MUT2_BASE="http://127.0.0.1:${MUT2_PORT}"
  PORT="$MUT2_PORT" COMMHUB_DB_PATH="$WORK/mut2.db" \
    bun run "$MUT2_ROOT/server/src/index.ts" >"$WORK/mut2.log" 2>&1 &
  MUT2_PID=$!
  if ! wait_hub_ready "$MUT2_BASE" "$WORK/mut2.log"; then
    fail "mutation 2: mutated Hub did not start"
  else
    M2_NET="$(curl -fsS -X POST "$MUT2_BASE/api/auth/register" -H "Content-Type: application/json" -d '{"username":"m2a","password":"M2Alice#2026"}' | json_field network_id)"
    M2_TC="$(curl -fsS -X POST "$MUT2_BASE/api/auth/register" -H "Content-Type: application/json" -d '{"username":"m2c","password":"M2Charlie#2026"}' | json_field token)"
    M2_TOK="$(curl -s -X POST "$MUT2_BASE/api/auth/tokens" -H "Authorization: Bearer $M2_TC" -H "Content-Type: application/json" -d "{\"name\":\"hack\",\"network_id\":\"$M2_NET\"}")"
    kill "$MUT2_PID" 2>/dev/null || true
    wait "$MUT2_PID" 2>/dev/null || true
    MUT2_PID=""
    if [[ "$(printf '%s' "$M2_TOK" | json_field ok)" == "true" ]]; then
      pass "mutation 2: disabling non-member guard let charlie mint NET_A token (turns Section 7 assertion red)"
    else
      fail "mutation 2: expected non-member token mint to succeed under mutation, got: $M2_TOK"
    fi
  fi
fi
echo ""

echo "========================================="
echo "  Test 2 Collab Result: $PASS passed, $FAIL failed"
echo "========================================="
echo ""
[[ "$FAIL" -eq 0 ]]
