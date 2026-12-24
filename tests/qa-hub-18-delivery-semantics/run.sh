#!/usr/bin/env bash
set -euo pipefail

PASS=0
FAIL=0

pass() { echo "  ✅ $1"; PASS=$((PASS+1)); }
fail() { echo "  ❌ $1"; FAIL=$((FAIL+1)); }

echo ""
echo "========================================="
echo "  QA Hub 18: Delivery Semantics & Guards"
echo "========================================="
echo ""

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$SCRIPT_DIR/../lib/verify-l1-source.sh" "$SCRIPT_DIR/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}" || exit 1

HUB_PORT="${COMMHUB_PORT:-9218}"
HUB_BASE="http://127.0.0.1:${HUB_PORT}"
SERVER_ENTRY="${COMMHUB_SERVER_ENTRY:-/app/server/src/index.ts}"

WORK_TMP=$(mktemp -d)
export HOME="$WORK_TMP/home"
export COMMHUB_DB="$WORK_TMP/commhub-qa18.db"
HUB_LOG="$WORK_TMP/hub.log"
REPORT="$WORK_TMP/report-qa-hub-18-delivery-semantics.md"
mkdir -p "$HOME"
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

mcp_call() {
  local tok="$1" name="$2" args="$3"
  local body
  body=$(jq -nc --arg n "$name" --argjson a "$args" \
    '{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:$n,arguments:$a}}')
  curl -sS -X POST "$HUB_BASE/mcp" \
    -H "Authorization: Bearer $tok" \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -H 'MCP-Protocol-Version: 2025-03-26' \
    -d "$body" \
    | sed -n 's/^data: //p' | head -1 \
    | jq -r '.result.content[0].text'
}

register_node() {
  local alias="$1" resume="$2"
  local ntok
  ntok=$(curl -fsS -X POST "$HUB_BASE/api/auth/node-token" \
    -H "Authorization: Bearer $UTOK" -H 'Content-Type: application/json' \
    -d "{\"network_id\":\"$NET_ID\",\"node_name\":\"$alias\"}" | jq -r '.token')
  local arg
  arg=$(jq -nc --arg net "$NET_ID" --arg alias "$alias" --arg resume "$resume" \
    '{resume_id:$resume,alias:$alias,status:"idle",network_id:$net}')
  mcp_call "$ntok" "report_status" "$arg" | jq -e '.ok == true' >/dev/null
  echo "$ntok"
}

task_status() {
  local tid="$1"
  curl -fsS "$HUB_BASE/api/tasks?task_id=$tid&network_id=$NET_ID" \
    -H "Authorization: Bearer $UTOK" | jq -r '.tasks[0].status'
}

task_result() {
  local tid="$1"
  curl -fsS "$HUB_BASE/api/tasks?task_id=$tid&network_id=$NET_ID" \
    -H "Authorization: Bearer $UTOK" | jq -r '.tasks[0].result'
}

echo "[0] start local hub"
HOST=127.0.0.1 PORT="$HUB_PORT" HOME="$HOME" COMMHUB_DB="$COMMHUB_DB" \
  COMMHUB_AUTH_TOKEN="${COMMHUB_AUTH_TOKEN:-test-auth-token}" \
  bun run "$SERVER_ENTRY" >"$HUB_LOG" 2>&1 &
HUB_PID=$!
for _ in $(seq 1 40); do
  curl -fsS "$HUB_BASE/health" >/dev/null 2>&1 && break
  sleep 0.25
done
if curl -fsS "$HUB_BASE/health" >/dev/null 2>&1; then
  pass "local hub started in isolated workspace"
else
  fail "hub did not start"
  tail -n 40 "$HUB_LOG" || true
  exit 1
fi

echo "[1] auth boundary + register users and nodes"
UNAUTH_TASK=$(curl -sS -o /dev/null -w "%{http_code}" -X POST "$HUB_BASE/api/task" \
  -H 'Content-Type: application/json' -d '{"alias":"agent-live","task":"unauth"}')
[ "$UNAUTH_TASK" = "401" ] && pass "unauthenticated POST /api/task rejected (401)" || fail "unauthenticated POST /api/task expected 401 got $UNAUTH_TASK"

RESP=$(curl -fsS -X POST "$HUB_BASE/api/auth/register" \
  -H 'Content-Type: application/json' \
  -d '{"username":"qa18","password":"StrongPassw0rd!"}')
UTOK=$(printf '%s' "$RESP" | jq -r '.token')
NET_ID=$(printf '%s' "$RESP" | jq -r '.network_id')
[[ "$UTOK" == utok_* && -n "$NET_ID" && "$NET_ID" != "null" ]] \
  && pass "registered owner qa18 with network" || { fail "registration ($RESP)"; exit 1; }

OUT_RESP=$(curl -fsS -X POST "$HUB_BASE/api/auth/register" \
  -H 'Content-Type: application/json' \
  -d '{"username":"qa18_outsider","password":"StrongPassw0rd!"}')
UTOK_OUT=$(printf '%s' "$OUT_RESP" | jq -r '.token')
NTOK_OUT=$(printf '%s' "$OUT_RESP" | jq -r '.network_token')
OUT_ROLE=$(printf '%s' "$OUT_RESP" | jq -r '.user.role')
[[ "$UTOK_OUT" == utok_* && "$NTOK_OUT" == ntok_* && "$OUT_ROLE" == "user" ]] \
  && pass "registered non-admin outsider user" || { fail "outsider registration ($OUT_RESP)"; exit 1; }

LIVE_NTOK=$(register_node "agent-live" "qa18-live")
OFF_NTOK=$(register_node "agent-offline" "qa18-offline")
OFF_ARG=$(jq -nc --arg net "$NET_ID" '{resume_id:"qa18-offline",alias:"agent-offline",status:"offline",network_id:$net}')
mcp_call "$OFF_NTOK" "report_status" "$OFF_ARG" | jq -e '.ok == true' >/dev/null \
  && pass "registered live and offline nodes" || { fail "offline status report failed"; exit 1; }

echo "[2] REST /api/task missing alias returns 404 and no queue"
HTTP_CODE=$(jq -n --arg net "$NET_ID" '{alias:"ghost-rest",task:"missing rest",network_id:$net}' \
  | curl -sS -o "$WORK_TMP/rest-missing.json" -w "%{http_code}" -X POST "$HUB_BASE/api/task" \
      -H "Authorization: Bearer $UTOK" -H 'Content-Type: application/json' --data-binary @-)
if [ "$HTTP_CODE" = "404" ] && jq -e '.ok == false and .error == "alias_not_found" and .queued == false' "$WORK_TMP/rest-missing.json" >/dev/null; then
  pass "REST /api/task missing alias returns 404 alias_not_found (queued=false)"
else
  fail "missing REST code=$HTTP_CODE body=$(cat "$WORK_TMP/rest-missing.json")"
fi

echo "[3] MCP send_task missing alias returns alias_not_found"
ARG=$(jq -nc --arg net "$NET_ID" '{alias:"ghost-mcp",task:"missing mcp",network_id:$net,from_session:"agent-live"}')
MISSING_TASK=$(mcp_call "$LIVE_NTOK" "send_task" "$ARG")
if printf '%s' "$MISSING_TASK" | jq -e '.ok == false and .error == "alias_not_found" and .queued == false' >/dev/null; then
  pass "MCP send_task missing alias returns alias_not_found (queued=false)"
else
  fail "missing MCP task ($MISSING_TASK)"
fi

echo "[4] REST /api/task offline alias queues but reports alias_offline"
HTTP_CODE=$(jq -n --arg net "$NET_ID" '{alias:"agent-offline",task:"offline rest",network_id:$net}' \
  | curl -sS -o "$WORK_TMP/rest-offline.json" -w "%{http_code}" -X POST "$HUB_BASE/api/task" \
      -H "Authorization: Bearer $UTOK" -H 'Content-Type: application/json' --data-binary @-)
REST_OFF_ID=$(jq -r '.task_id' "$WORK_TMP/rest-offline.json")
if [ "$HTTP_CODE" = "202" ] \
  && jq -e '.ok == false and .error == "alias_offline" and .queued == true and (.task_id == .message_id)' "$WORK_TMP/rest-offline.json" >/dev/null \
  && [ "$(task_status "$REST_OFF_ID")" = "delivered" ]; then
  pass "REST /api/task offline alias returns 202 alias_offline (queued=true, status=delivered)"
else
  fail "offline REST code=$HTTP_CODE body=$(cat "$WORK_TMP/rest-offline.json")"
fi

echo "[5] MCP send_task offline alias queues but reports alias_offline"
ARG=$(jq -nc --arg net "$NET_ID" '{alias:"agent-offline",task:"offline mcp",network_id:$net,from_session:"agent-live"}')
OFF_TASK=$(mcp_call "$LIVE_NTOK" "send_task" "$ARG")
OFF_TASK_ID=$(printf '%s' "$OFF_TASK" | jq -r '.message_id')
if printf '%s' "$OFF_TASK" | jq -e '.ok == false and .error == "alias_offline" and .queued == true and (.message_id | type == "string" and length > 0)' >/dev/null \
  && [ "$(task_status "$OFF_TASK_ID")" = "delivered" ]; then
  pass "MCP send_task offline alias returns alias_offline (queued=true, status=delivered)"
else
  fail "offline MCP task ($OFF_TASK)"
fi

echo "[6] MCP send_message missing/offline semantics"
ARG=$(jq -nc '{alias:"ghost-msg",message:"hello",from_session:"agent-live"}')
MSG_MISS=$(mcp_call "$LIVE_NTOK" "send_message" "$ARG")
if printf '%s' "$MSG_MISS" | jq -e '.ok == false and .error == "alias_not_found" and .queued == false' >/dev/null; then
  pass "MCP send_message missing alias returns alias_not_found (queued=false)"
else
  fail "missing send_message ($MSG_MISS)"
fi

ARG=$(jq -nc '{alias:"agent-offline",message:"queued hello",from_session:"agent-live"}')
OFF_MSG=$(mcp_call "$LIVE_NTOK" "send_message" "$ARG")
INBOX_ARG=$(jq -nc '{alias:"agent-offline",limit:20}')
OFF_INBOX=$(mcp_call "$OFF_NTOK" "get_inbox" "$INBOX_ARG")
if printf '%s' "$OFF_MSG" | jq -e '.ok == false and .error == "alias_offline" and .queued == true and (.message_id | type == "string" and length > 0)' >/dev/null \
  && printf '%s' "$OFF_INBOX" | jq -e '[.messages[] | select(.content=="queued hello")] | length == 1' >/dev/null; then
  pass "MCP send_message offline alias returns alias_offline and queues into inbox"
else
  fail "offline send_message ($OFF_MSG / $OFF_INBOX)"
fi

echo "[7] send_reply missing task is structured error"
ARG=$(jq -nc '{alias:"agent-live",text:"ghost reply",in_reply_to:"missing-task-id",status:"replied",from_session:"agent-live"}')
REP_MISS=$(mcp_call "$LIVE_NTOK" "send_reply" "$ARG")
if printf '%s' "$REP_MISS" | jq -e '.ok == false and .error == "reply_task_not_found" and .reply_queued == false' >/dev/null; then
  pass "send_reply missing task returns reply_task_not_found (reply_queued=false)"
else
  fail "missing send_reply ($REP_MISS)"
fi

echo "[8] send_reply ownership, cross-network, and terminal task guards"
CROSS_TASK_CODE=$(jq -n --arg net "$NET_ID" '{alias:"agent-live",task:"cross-net",network_id:$net}' \
  | curl -sS -o "$WORK_TMP/cross-task.json" -w "%{http_code}" -X POST "$HUB_BASE/api/task" \
      -H "Authorization: Bearer $UTOK_OUT" -H 'Content-Type: application/json' --data-binary @-)
if [ "$CROSS_TASK_CODE" = "403" ] && jq -e '.ok == false and .error == "access denied to requested network"' "$WORK_TMP/cross-task.json" >/dev/null; then
  pass "cross-network POST /api/task rejected (403)"
else
  fail "cross-network POST /api/task expected 403 got $CROSS_TASK_CODE ($(cat "$WORK_TMP/cross-task.json"))"
fi

LIVE_SEND=$(jq -n --arg net "$NET_ID" '{alias:"agent-live",task:"reply once",network_id:$net}' \
  | curl -fsS -X POST "$HUB_BASE/api/task" \
      -H "Authorization: Bearer $UTOK" -H 'Content-Type: application/json' --data-binary @-)
LIVE_TASK_ID=$(printf '%s' "$LIVE_SEND" | jq -r '.task_id')

WRONG_OWN_ARG=$(jq -nc --arg tid "$LIVE_TASK_ID" '{alias:"qa18",text:"wrong-node",in_reply_to:$tid,status:"replied",from_session:"agent-offline"}')
WRONG_OWN=$(mcp_call "$OFF_NTOK" "send_reply" "$WRONG_OWN_ARG")
if printf '%s' "$WRONG_OWN" | jq -e '.ok == false and .error == "reply_task_not_owned" and .reply_queued == false' >/dev/null; then
  pass "wrong-recipient node send_reply rejected (reply_task_not_owned)"
else
  fail "wrong-recipient send_reply not rejected ($WRONG_OWN)"
fi

CROSS_REP_ARG=$(jq -nc --arg tid "$LIVE_TASK_ID" '{alias:"qa18",text:"cross-node",in_reply_to:$tid,status:"replied"}')
CROSS_REP=$(mcp_call "$NTOK_OUT" "send_reply" "$CROSS_REP_ARG")
if printf '%s' "$CROSS_REP" | jq -e '.ok == false and .error == "reply_task_not_found" and .reply_queued == false' >/dev/null; then
  pass "cross-network node send_reply rejected (reply_task_not_found)"
else
  fail "cross-network send_reply not rejected ($CROSS_REP)"
fi

ARG=$(jq -nc --arg tid "$LIVE_TASK_ID" '{alias:"qa18",text:"first",in_reply_to:$tid,status:"replied",from_session:"agent-live"}')
FIRST_REP=$(mcp_call "$LIVE_NTOK" "send_reply" "$ARG")
if printf '%s' "$FIRST_REP" | jq -e '.ok == true' >/dev/null && [ "$(task_result "$LIVE_TASK_ID")" = "first" ]; then
  pass "owner recipient first send_reply applied (result=first)"
else
  fail "first reply not applied ($FIRST_REP)"
fi

ARG=$(jq -nc --arg tid "$LIVE_TASK_ID" '{alias:"qa18",text:"second",in_reply_to:$tid,status:"replied",from_session:"agent-live"}')
TERM_REPLY=$(mcp_call "$LIVE_NTOK" "send_reply" "$ARG")
if printf '%s' "$TERM_REPLY" | jq -e '.ok == false and .error == "reply_task_terminal" and .reply_queued == false and .task_status == "replied"' >/dev/null \
  && [ "$(task_result "$LIVE_TASK_ID")" = "first" ]; then
  pass "terminal send_reply rejected (reply_task_terminal) and original result preserved"
else
  fail "terminal reply guard failed ($TERM_REPLY)"
fi

cat > "$REPORT" <<EOF
# qa-hub-18-delivery-semantics
Status: $([ "$FAIL" -eq 0 ] && echo PASS || echo FAIL)
Passed: $PASS
Failed: $FAIL
EOF

echo ""
echo "========================================="
echo "  Results: $PASS passed, $FAIL failed"
echo "========================================="
[ "$FAIL" -eq 0 ] && exit 0 || exit 1
