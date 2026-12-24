#!/usr/bin/env bash
# CommHub Base REST + MCP Lifecycle, CLI Node Management & Auth Boundary E2E Gate (#6482, Refs #1532)
# Upgraded from retired COMMHUB_AUTH_TOKEN=test-auth-token to real utok_ / ntok_ registration,
# isolated mktemp -d HOME/DB/workspace, zero fake-green fallbacks, and 2 live mutation kill-proofs.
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

WORK="$(mktemp -d "${TMPDIR:-/tmp}/test4-base.XXXXXX")"
HOME="$WORK/home"
PROJ="$WORK/project"
mkdir -p "$HOME" "$PROJ"
chmod 700 "$HOME"
export HOME

HUB_PID=""
AGENT_PID=""
MUT1_PID=""
MUT2_PID=""

cleanup() {
  local rc=$?
  for pid in "${AGENT_PID:-}" "${HUB_PID:-}" "${MUT1_PID:-}" "${MUT2_PID:-}"; do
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

anet_cmd() {
  if [[ -n "${ANET_BIN:-}" ]]; then
    bun run "$ANET_BIN" "$@"
  else
    anet "$@"
  fi
}

agent_node_cmd() {
  if [[ -n "${AGENT_NODE_BIN:-}" ]]; then
    bun run "$AGENT_NODE_BIN" "$@"
  else
    agent-node "$@"
  fi
}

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

mint_node() {
  local net_id="$1"
  local node_name="$2"
  curl -fsS -X POST "$BASE/api/auth/node-token" \
    -H "Authorization: Bearer $UTOK" -H "Content-Type: application/json" \
    -d "{\"network_id\":\"${net_id}\",\"node_name\":\"${node_name}\"}" | json_field token
}

api_get() {
  local path="$1"
  local tok="${2:-$UTOK}"
  curl -s -H "Authorization: Bearer ${tok}" "${BASE}${path}"
}

mcp_call_on() {
  local base_url="$1"
  local tok="$2"
  local tool="$3"
  local args="$4"
  timeout 10 curl -s -X POST "${base_url}/mcp" \
    -H "Authorization: Bearer ${tok}" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":\"t\",\"method\":\"tools/call\",\"params\":{\"name\":\"${tool}\",\"arguments\":${args}}}" 2>/dev/null || true
}

mcp_call() {
  mcp_call_on "$BASE" "$UTOK" "$1" "$2"
}

echo ""
echo "========================================="
echo "  Test 4: CommHub Base E2E Gate (V3 Auth)"
echo "========================================="
echo ""

# 1. Start isolated CommHub server + bootstrap real utok_ / ntok_ auth
echo "1. Server startup & V3 auth bootstrap..."
PORT="$PORT" COMMHUB_DB_PATH="$WORK/commhub.db" COMMHUB_AUTH_TOKEN="legacy-deprecated-master" \
  bun run "${APP_ROOT}/server/src/index.ts" >"$WORK/hub.log" 2>&1 &
HUB_PID=$!
if ! wait_hub_ready "$BASE" "$WORK/hub.log"; then
  fail "CommHub server failed to start"
  exit 1
fi

HEALTH="$(curl -sf "$BASE/health")"
[[ "$(printf '%s' "$HEALTH" | json_field ok)" == "true" ]] \
  && pass "CommHub server started (ok=true)" || fail "CommHub server health: $HEALTH"
[[ -n "$(printf '%s' "$HEALTH" | json_field sse_connections)" && "$(printf '%s' "$HEALTH" | json_field v3_auth)" == "true" ]] \
  && pass "health exposes sse_connections and v3_auth=true" || fail "health fields missing: $HEALTH"

# Deprecated master token MUST be rejected on /mcp (HTTP 401)
LEGACY_MCP_CODE="$(http_status -X POST "$BASE/mcp" \
  -H "Authorization: Bearer legacy-deprecated-master" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}')"
[[ "$LEGACY_MCP_CODE" == "401" ]] \
  && pass "deprecated COMMHUB_AUTH_TOKEN rejected on /mcp (HTTP 401)" || fail "legacy master-token on /mcp returned HTTP $LEGACY_MCP_CODE"

REG_ADMIN="$(curl -fsS -X POST "$BASE/api/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"username":"baseadmin","password":"BaseAdmin#2026","email":"baseadmin@test.local"}')"
UTOK="$(printf '%s' "$REG_ADMIN" | json_field token)"
NET_ID="$(printf '%s' "$REG_ADMIN" | json_field network_id)"
[[ "$UTOK" == utok_* && "$NET_ID" == net_* ]] \
  && pass "registered bootstrap admin (utok_ + $NET_ID)" || { fail "admin bootstrap failed: $REG_ADMIN"; exit 1; }

cd "$PROJ"
anet_cmd login --hub "$BASE" --username baseadmin --password 'BaseAdmin#2026' </dev/null >/dev/null
anet_cmd network use "$NET_ID" </dev/null >/dev/null
# Refresh UTOK from saved CLI config (login rotates session token)
UTOK="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["token"])' "$HOME/.anet/config.json")"
[[ "$UTOK" == utok_* ]] \
  && pass "anet login & network use configured utok_" || { fail "anet login did not store utok_"; exit 1; }
echo ""

# 2. CLI version, help & agent-node version (100% offline deterministic)
echo "2. CLI version & agent-node version..."
anet_cmd -v 2>&1 | grep -Fq "anet v" \
  && pass "anet -v prints version" || fail "anet -v failed"
anet_cmd --help 2>&1 | grep -Fq "upgrade" \
  && pass "anet --help lists core commands" || fail "anet --help failed"
agent_node_cmd --version 2>&1 | grep -Fq "agent-node" \
  && pass "agent-node --version prints version" || fail "agent-node --version failed"
echo ""

# 3. Node CRUD, validation, rename, channel add, ls, stop, delete
echo "3. Node CRUD, rename, channel, ls, stop & delete..."
anet_cmd node create test-node --runtime codex-sdk --model gpt-5.4 </dev/null >/dev/null
CFG_TEST="$PROJ/.anet/nodes/test-node/config.json"
[[ -f "$CFG_TEST" && "$(stat -c %a "$CFG_TEST")" == "600" ]] \
  && pass "anet node create wrote config.json (0600)" || fail "config.json missing or wrong mode"
[[ "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("runtime"), d.get("model"), d.get("node_name"), str(d.get("node_id","")).startswith("n_"), str(d.get("token","")).startswith("ntok_"), "name" in d)' "$CFG_TEST")" == "codex-sdk gpt-5.4 test-node True True False" ]] \
  && pass "node config fields exact (codex-sdk, gpt-5.4, n_*, ntok_, no legacy name)" || fail "node config mismatch: $(cat "$CFG_TEST")"

set +e
BAD_NAME_OUT="$(anet_cmd node create "bad/name" --runtime codex-sdk </dev/null 2>&1)"
BAD_NAME_RC=$?
DUP_OUT="$(anet_cmd node create test-node --runtime codex-sdk </dev/null 2>&1)"
DUP_RC=$?
set -e
[[ "$BAD_NAME_RC" -ne 0 ]] && printf '%s\n' "$BAD_NAME_OUT" | grep -qi "invalid" \
  && pass "invalid node name rejected" || fail "invalid name not rejected (rc=$BAD_NAME_RC): $BAD_NAME_OUT"
[[ "$DUP_RC" -ne 0 ]] && printf '%s\n' "$DUP_OUT" | grep -qi "already exists" \
  && pass "duplicate node create rejected" || fail "duplicate create not rejected (rc=$DUP_RC): $DUP_OUT"

NODE_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["node_id"])' "$CFG_TEST")"
anet_cmd node rename "$NODE_ID" renamed-node </dev/null >"$WORK/rename.out" 2>&1 \
  && pass "anet node rename by node_id succeeded" || { cat "$WORK/rename.out" >&2; fail "rename by node_id failed"; }
CFG_RENAMED="$PROJ/.anet/nodes/renamed-node/config.json"
[[ -f "$CFG_RENAMED" && "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("node_name",""))' "$CFG_RENAMED")" == "renamed-node" ]] \
  && pass "renamed config path & node_name updated" || fail "renamed config mismatch"
anet_cmd channel ls "$NODE_ID" </dev/null >/dev/null 2>&1 \
  && pass "dual lookup by node_id works" || fail "lookup by node_id failed"

anet_cmd channel add telegram renamed-node --bot-token test123 --allow 999 </dev/null >/dev/null
TG_ENV="$PROJ/.anet/nodes/renamed-node/channels/telegram/.env"
[[ -f "$TG_ENV" && "$(stat -c %a "$TG_ENV")" == "600" ]] && grep -Fq "telegram" "$CFG_RENAMED" \
  && pass "channel add telegram wrote 0600 .env and updated config" || fail "telegram channel add failed"

LS_OUT="$(anet_cmd ls </dev/null 2>&1)"
printf '%s\n' "$LS_OUT" | grep -Fq "renamed-node" && printf '%s\n' "$LS_OUT" | grep -Fq "STATUS" \
  && pass "anet ls shows renamed-node and STATUS header" || fail "anet ls unexpected: $LS_OUT"

anet_cmd node create stop-test --runtime codex-sdk --model gpt-5.4 </dev/null >/dev/null
STOP_OUT="$(anet_cmd node stop stop-test </dev/null 2>&1)"
printf '%s\n' "$STOP_OUT" | grep -qiE "not running|server notified" \
  && pass "anet node stop handles non-running node cleanly" || fail "anet node stop unexpected: $STOP_OUT"

anet_cmd node create del-test --runtime codex-sdk </dev/null >/dev/null
DEL_NOFORCE="$(anet_cmd node delete del-test </dev/null 2>&1 || true)"
[[ -d "$PROJ/.anet/nodes/del-test" ]] && printf '%s\n' "$DEL_NOFORCE" | grep -Fq "Run again with --force" \
  && pass "anet node delete refuses deletion without --force (directory preserved)" || fail "delete without --force unexpected: $DEL_NOFORCE"
anet_cmd node delete del-test --force </dev/null >/dev/null
[[ ! -d "$PROJ/.anet/nodes/del-test" ]] \
  && pass "anet node delete --force removed node directory" || fail "del-test directory still exists"
echo ""

# 4. Real agent-node registration via minted ntok_ + #203 alias impersonation guard
echo "4. Real agent-node registration & #203 alias guard..."
anet_cmd node create e2e-agent --runtime codex-sdk --model gpt-5.4 </dev/null >/dev/null
E2E_CFG="$PROJ/.anet/nodes/e2e-agent/config.json"
E2E_NTOK="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["token"])' "$E2E_CFG")"
E2E_NODE_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["node_id"])' "$E2E_CFG")"

if [[ -n "${AGENT_NODE_BIN:-}" ]]; then
  bun run "$AGENT_NODE_BIN" --config "$E2E_CFG" --alias e2e-agent --runtime codex-sdk >"$WORK/e2e-agent.log" 2>&1 &
else
  agent-node --config "$E2E_CFG" --alias e2e-agent --runtime codex-sdk >"$WORK/e2e-agent.log" 2>&1 &
fi
AGENT_PID=$!
E2E_ONLINE=0
for _ in $(seq 1 60); do
  if api_get "/api/status?network_id=${NET_ID}" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if any(s.get("alias")=="e2e-agent" and s.get("status")=="idle" for s in d.get("sessions",[])) else 1)' 2>/dev/null; then
    E2E_ONLINE=1
    break
  fi
  sleep 0.25
done
[[ "$E2E_ONLINE" -eq 1 ]] \
  && pass "real agent-node registered as idle in /api/status" || { cat "$WORK/e2e-agent.log" >&2 || true; fail "agent-node did not register"; }

kill -TERM "$AGENT_PID" 2>/dev/null || true
wait "$AGENT_PID" 2>/dev/null || true
AGENT_PID=""
for _ in $(seq 1 40); do
  if api_get "/api/status?network_id=${NET_ID}" | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if any(s.get("alias")=="e2e-agent" and s.get("status")=="offline" for s in d.get("sessions",[])) else 1)' 2>/dev/null; then
    break
  fi
  sleep 0.25
done

IMP_RESP="$(mcp_call_on "$BASE" "$E2E_NTOK" "report_status" "{\"resume_id\":\"imp-1\",\"alias\":\"impersonated-node\",\"node_id\":\"${E2E_NODE_ID}\",\"status\":\"idle\"}")"
[[ "$(printf '%s' "$IMP_RESP" | mcp_text_field error)" == "alias_identity_mismatch" ]] \
  && pass "ntok_ alias impersonation rejected (alias_identity_mismatch)" || fail "alias impersonation not rejected: $IMP_RESP"
echo ""

# 5. Core MCP task lifecycle (send_task -> send_ack -> send_reply -> REST + task_events)
echo "5. Core MCP & REST task lifecycle..."
SPOOF_SEND="$(mcp_call "send_task" "{\"alias\":\"e2e-agent\",\"network_id\":\"${NET_ID}\",\"task\":\"spoofed sender\",\"from_session\":\"v2-tester\"}")"
[[ "$(printf '%s' "$SPOOF_SEND" | mcp_text_field ok)" == "false" && "$(printf '%s' "$SPOOF_SEND" | mcp_text_field error)" == "from_session_identity_mismatch" ]] \
  && pass "utok_ send_task rejects spoofed from_session (from_session_identity_mismatch)" || fail "utok_ spoof not rejected: $SPOOF_SEND"

V2_SEND="$(mcp_call "send_task" "{\"alias\":\"e2e-agent\",\"network_id\":\"${NET_ID}\",\"task\":\"v2 lifecycle test\",\"from_session\":\"baseadmin\",\"priority\":\"high\"}")"
TASK_ID="$(printf '%s' "$V2_SEND" | mcp_text_field message_id)"
[[ "$(printf '%s' "$V2_SEND" | mcp_text_field ok)" == "true" && -n "$TASK_ID" ]] \
  && pass "send_task accepted and returned message_id" || fail "send_task failed: $V2_SEND"

MSG_ONLY="$(mcp_call "send_message" "{\"alias\":\"e2e-agent\",\"network_id\":\"${NET_ID}\",\"message\":\"non-task note\",\"from_session\":\"baseadmin\"}")"
[[ "$(printf '%s' "$MSG_ONLY" | mcp_text_field ok)" == "true" ]] \
  && pass "send_message accepted" || fail "send_message failed: $MSG_ONLY"

ACK_RESP="$(mcp_call_on "$BASE" "$E2E_NTOK" "send_ack" "{\"task_id\":\"${TASK_ID}\",\"from_session\":\"e2e-agent\"}")"
[[ "$(printf '%s' "$ACK_RESP" | mcp_text_field ok)" == "true" ]] \
  && pass "send_ack accepted via node ntok_" || fail "send_ack failed: $ACK_RESP"

REPLY_RESP="$(mcp_call_on "$BASE" "$E2E_NTOK" "send_reply" "{\"alias\":\"baseadmin\",\"text\":\"task done\",\"in_reply_to\":\"${TASK_ID}\",\"status\":\"replied\",\"from_session\":\"e2e-agent\"}")"
[[ "$(printf '%s' "$REPLY_RESP" | mcp_text_field ok)" == "true" ]] \
  && pass "send_reply(replied) accepted via node ntok_" || fail "send_reply failed: $REPLY_RESP"

TASKS_CHECK="$(api_get "/api/tasks?network_id=${NET_ID}&task_id=${TASK_ID}")"
[[ "$(printf '%s' "$TASKS_CHECK" | json_field ok)" == "true" && "$(printf '%s' "$TASKS_CHECK" | json_field tasks.0.status)" == "replied" ]] \
  && pass "REST /api/tasks strictly shows status=replied" || fail "REST task status wrong: $TASKS_CHECK"

[[ "$(api_get "/api/tasks?network_id=${NET_ID}&status=replied" | json_field ok)" == "true" \
  && "$(api_get "/api/tasks?network_id=${NET_ID}&from_name=baseadmin" | json_field ok)" == "true" \
  && "$(api_get "/api/tasks?network_id=${NET_ID}&to_name=e2e-agent&limit=3" | json_field ok)" == "true" ]] \
  && pass "REST /api/tasks filters (status, from_name, to_name+limit) work" || fail "REST task filters failed"

EVENTS_RES="$(api_get "/api/task_events?network_id=${NET_ID}&task_id=${TASK_ID}")"
EV_OK="$(printf '%s' "$EVENTS_RES" | python3 -c 'import json,sys; d=json.load(sys.stdin); evs=[e.get("event_type") or e.get("event") or e.get("to_status") for e in d.get("events",[])]; print("OK" if d.get("ok") and len(evs)>=2 and "replied" in str(evs) else str(d))')"
[[ "$EV_OK" == "OK" ]] \
  && pass "REST /api/task_events recorded lifecycle audit trail" || fail "task_events missing trail: $EV_OK"

GET_T="$(mcp_call "get_task" "{\"task_id\":\"${TASK_ID}\",\"network_id\":\"${NET_ID}\"}")"
[[ "$(printf '%s' "$GET_T" | mcp_text_field ok)" == "true" && "$(printf '%s' "$GET_T" | mcp_text_field task.status)" == "replied" ]] \
  && pass "MCP get_task returned task with status=replied" || fail "get_task failed: $GET_T"

GET_MISS="$(mcp_call "get_task" "{\"task_id\":\"nonexistent\",\"network_id\":\"${NET_ID}\"}")"
[[ "$(printf '%s' "$GET_MISS" | mcp_text_field ok)" == "false" ]] \
  && pass "MCP get_task returns structured error for missing task" || fail "get_task missing should fail: $GET_MISS"

LT_RESP="$(mcp_call "list_tasks" "{\"alias\":\"e2e-agent\",\"network_id\":\"${NET_ID}\",\"limit\":5}")"
[[ "$(printf '%s' "$LT_RESP" | mcp_text_field ok)" == "true" && -n "$(printf '%s' "$LT_RESP" | mcp_text_field stats)" ]] \
  && pass "MCP list_tasks returned tasks and stats" || fail "list_tasks failed: $LT_RESP"

BC_RESP="$(mcp_call "broadcast" "{\"message\":\"broadcast test\",\"network_id\":\"${NET_ID}\",\"filter_server\":\"none\"}")"
[[ "$(printf '%s' "$BC_RESP" | mcp_text_field ok)" == "true" ]] \
  && pass "MCP broadcast accepted" || fail "broadcast failed: $BC_RESP"
echo ""

# 6. Reply to non-existent task, failed + retry, cancel + terminal guard, reassign, TTL
echo "6. Ghost reply guard, fail/retry, cancel/terminal, reassign & TTL..."
GHOST_REPLY="$(mcp_call_on "$BASE" "$E2E_NTOK" "send_reply" "{\"alias\":\"baseadmin\",\"text\":\"ghost reply\",\"in_reply_to\":\"non-existent-id\",\"from_session\":\"e2e-agent\"}")"
[[ "$(printf '%s' "$GHOST_REPLY" | mcp_text_field ok)" == "false" && "$(printf '%s' "$GHOST_REPLY" | mcp_text_field error)" == "reply_task_not_found" ]] \
  && pass "reply to non-existent task strictly returns reply_task_not_found" || fail "ghost reply contract broken: $GHOST_REPLY"

FAIL_TID="$(mcp_call "send_task" "{\"alias\":\"e2e-agent\",\"network_id\":\"${NET_ID}\",\"task\":\"will fail then retry\",\"from_session\":\"baseadmin\"}" | mcp_text_field message_id)"
mcp_call_on "$BASE" "$E2E_NTOK" "send_reply" "{\"alias\":\"baseadmin\",\"text\":\"error occurred\",\"in_reply_to\":\"${FAIL_TID}\",\"status\":\"failed\",\"from_session\":\"e2e-agent\"}" >/dev/null
[[ "$(api_get "/api/tasks?network_id=${NET_ID}&task_id=${FAIL_TID}" | json_field tasks.0.status)" == "failed" ]] \
  && pass "send_reply(failed) transitioned task to failed" || fail "task not marked failed"
RETRY_RESP="$(mcp_call "retry_task" "{\"task_id\":\"${FAIL_TID}\",\"network_id\":\"${NET_ID}\",\"from_session\":\"baseadmin\"}")"
[[ "$(printf '%s' "$RETRY_RESP" | mcp_text_field ok)" == "true" && "$(api_get "/api/tasks?network_id=${NET_ID}&task_id=${FAIL_TID}" | json_field tasks.0.status)" == "delivered" ]] \
  && pass "retry_task re-delivered failed task" || fail "retry_task failed: $RETRY_RESP"

CANCEL_TID="$(mcp_call "send_task" "{\"alias\":\"e2e-agent\",\"network_id\":\"${NET_ID}\",\"task\":\"cancel me\",\"from_session\":\"baseadmin\"}" | mcp_text_field message_id)"
CANCEL_RESP="$(mcp_call "cancel_task" "{\"task_id\":\"${CANCEL_TID}\",\"network_id\":\"${NET_ID}\",\"reason\":\"no longer needed\",\"from_session\":\"baseadmin\"}")"
[[ "$(printf '%s' "$CANCEL_RESP" | mcp_text_field ok)" == "true" && "$(api_get "/api/tasks?network_id=${NET_ID}&task_id=${CANCEL_TID}" | json_field tasks.0.status)" == "cancelled" ]] \
  && pass "cancel_task marked task cancelled" || fail "cancel_task failed: $CANCEL_RESP"
CANCEL_AGAIN="$(mcp_call "cancel_task" "{\"task_id\":\"${CANCEL_TID}\",\"network_id\":\"${NET_ID}\",\"from_session\":\"baseadmin\"}")"
[[ "$(printf '%s' "$CANCEL_AGAIN" | mcp_text_field cancelled)" == "false" || "$(printf '%s' "$CANCEL_AGAIN" | mcp_text_field ok)" == "false" ]] \
  && pass "second cancel_task strictly rejected on terminal task" || fail "re-cancel was not rejected: $CANCEL_AGAIN"

AGENT_A_NTOK="$(mint_node "$NET_ID" "agent-a")"
AGENT_B_NTOK="$(mint_node "$NET_ID" "agent-b")"
mcp_call_on "$BASE" "$AGENT_A_NTOK" "report_status" '{"resume_id":"reassign-src","alias":"agent-a","status":"idle","server":"test"}' >/dev/null
mcp_call_on "$BASE" "$AGENT_B_NTOK" "report_status" '{"resume_id":"reassign-dst","alias":"agent-b","status":"idle","server":"test"}' >/dev/null
RA_TID="$(mcp_call "send_task" "{\"alias\":\"agent-a\",\"network_id\":\"${NET_ID}\",\"task\":\"reassign me\",\"from_session\":\"baseadmin\"}" | mcp_text_field message_id)"
RA_RESP="$(mcp_call "reassign_task" "{\"task_id\":\"${RA_TID}\",\"network_id\":\"${NET_ID}\",\"new_alias\":\"agent-b\",\"from_session\":\"baseadmin\"}")"
RA_CHECK="$(api_get "/api/tasks?network_id=${NET_ID}&task_id=${RA_TID}")"
[[ "$(printf '%s' "$RA_RESP" | mcp_text_field ok)" == "true" && "$(printf '%s' "$RA_CHECK" | json_field tasks.0.to_name)" == "agent-b" && "$(printf '%s' "$RA_CHECK" | json_field tasks.0.status)" == "delivered" ]] \
  && pass "reassign_task moved task to agent-b (status=delivered)" || fail "reassign failed: $RA_RESP / $RA_CHECK"

EXP_TID="$(mcp_call "send_task" "{\"alias\":\"agent-a\",\"network_id\":\"${NET_ID}\",\"task\":\"will expire\",\"from_session\":\"baseadmin\",\"ttl_seconds\":2}" | mcp_text_field message_id)"
[[ -n "$(api_get "/api/tasks?network_id=${NET_ID}&task_id=${EXP_TID}" | json_field tasks.0.expires_at)" ]] \
  && pass "ttl_seconds persisted expires_at timestamp" || fail "expires_at missing"
echo ""

# 7. Priority ordering, special chars, 5KB round-trip, concurrent registrations & tasks
echo "7. Priority ordering, payloads & concurrency..."
PRIO_NTOK="$(mint_node "$NET_ID" "prio-agent")"
mcp_call_on "$BASE" "$PRIO_NTOK" "report_status" '{"resume_id":"prio-1","alias":"prio-agent","status":"idle","server":"test"}' >/dev/null
mcp_call "send_task" "{\"alias\":\"prio-agent\",\"network_id\":\"${NET_ID}\",\"task\":\"low prio\",\"from_session\":\"baseadmin\",\"priority\":\"low\"}" >/dev/null
mcp_call "send_task" "{\"alias\":\"prio-agent\",\"network_id\":\"${NET_ID}\",\"task\":\"high prio\",\"from_session\":\"baseadmin\",\"priority\":\"high\"}" >/dev/null
FIRST_PRIO="$(mcp_call_on "$BASE" "$PRIO_NTOK" "get_inbox" '{"alias":"prio-agent","limit":5}' | mcp_text_field messages.0.priority)"
[[ "$FIRST_PRIO" == "high" ]] \
  && pass "inbox strictly orders high priority before low" || fail "priority ordering failed (first=$FIRST_PRIO)"

SPECIAL_RESP="$(mcp_call "send_task" "{\"alias\":\"e2e-agent\",\"network_id\":\"${NET_ID}\",\"task\":\"test <script>alert(1)<\\/script> & \\\"quotes\\\" 中文测试\",\"from_session\":\"baseadmin\"}")"
[[ "$(printf '%s' "$SPECIAL_RESP" | mcp_text_field ok)" == "true" ]] \
  && pass "special characters & CJK accepted" || fail "special chars rejected: $SPECIAL_RESP"

LARGE_CONTENT="$(python3 -c "print('X' * 5000)")"
LARGE_TID="$(mcp_call "send_task" "{\"alias\":\"agent-b\",\"network_id\":\"${NET_ID}\",\"task\":\"${LARGE_CONTENT}\",\"from_session\":\"baseadmin\"}" | mcp_text_field message_id)"
LARGE_LEN="$(api_get "/api/tasks?network_id=${NET_ID}&task_id=${LARGE_TID}" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(len(d["tasks"][0]["content"]))')"
[[ "$LARGE_LEN" == "5000" ]] \
  && pass "5KB content round-trip intact (exact 5000 chars)" || fail "5KB round-trip len=$LARGE_LEN"

CONC_TOKS=()
for i in 1 2 3 4 5; do
  CONC_TOKS+=("$(mint_node "$NET_ID" "conc-${i}")")
done
PIDS=()
for i in 1 2 3 4 5; do
  tok="${CONC_TOKS[$((i-1))]}"
  mcp_call_on "$BASE" "$tok" "report_status" "{\"resume_id\":\"conc-${i}\",\"alias\":\"conc-${i}\",\"status\":\"idle\",\"server\":\"test\"}" >/dev/null &
  PIDS+=("$!")
done
for p in "${PIDS[@]}"; do wait "$p"; done
CONC_COUNT="$(api_get "/api/status?network_id=${NET_ID}" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(sum(1 for s in d.get("sessions",[]) if s.get("alias","").startswith("conc-")))')"
[[ "$CONC_COUNT" == "5" ]] \
  && pass "5 concurrent report_status registrations persisted" || fail "concurrent registrations=$CONC_COUNT/5"

PIDS=()
for i in 1 2 3; do
  mcp_call "send_task" "{\"alias\":\"conc-1\",\"network_id\":\"${NET_ID}\",\"task\":\"concurrent task ${i}\",\"from_session\":\"baseadmin\"}" >/dev/null &
  PIDS+=("$!")
done
for p in "${PIDS[@]}"; do wait "$p"; done
CONC_MSGS="$(mcp_call_on "$BASE" "${CONC_TOKS[0]}" "get_inbox" '{"alias":"conc-1","limit":10}' | python3 -c 'import json,sys; raw=sys.stdin.read(); line=[l[5:].strip() for l in raw.splitlines() if l.startswith("data:")][-1]; inner=json.loads(json.loads(line)["result"]["content"][0]["text"]); print(len(inner.get("messages",[])))')"
[[ "$CONC_MSGS" -ge 3 ]] \
  && pass "3 concurrent tasks delivered to inbox ($CONC_MSGS)" || fail "concurrent inbox count=$CONC_MSGS"
echo ""

# 8. Full mock-agent lifecycle (delivered -> acked -> running -> replied, result & timestamps)
echo "8. Full mock-agent lifecycle..."
MOCK_NTOK="$(curl -fsS -X POST "$BASE/api/auth/node-token" -H "Authorization: Bearer $UTOK" -H "Content-Type: application/json" -d "{\"network_id\":\"${NET_ID}\",\"node_name\":\"mock-agent\"}" | json_field token)"
mcp_call_on "$BASE" "$MOCK_NTOK" "report_status" "{\"resume_id\":\"sim-mock-agent\",\"alias\":\"mock-agent\",\"status\":\"idle\",\"server\":\"test\",\"agent\":\"mock\"}" >/dev/null
SIM_TID="$(mcp_call "send_task" "{\"alias\":\"mock-agent\",\"network_id\":\"${NET_ID}\",\"task\":\"compute 2+2\",\"from_session\":\"baseadmin\"}" | mcp_text_field message_id)"
[[ "$(api_get "/api/tasks?network_id=${NET_ID}&task_id=${SIM_TID}" | json_field tasks.0.status)" == "delivered" ]] \
  && pass "mock task initially delivered" || fail "mock task not delivered"
mcp_call_on "$BASE" "$MOCK_NTOK" "ack_inbox" "{\"alias\":\"mock-agent\",\"message_id\":\"${SIM_TID}\"}" >/dev/null
[[ "$(api_get "/api/tasks?network_id=${NET_ID}&task_id=${SIM_TID}" | json_field tasks.0.status)" == "acked" ]] \
  && pass "mock task transitioned to acked" || fail "mock task not acked"
mcp_call_on "$BASE" "$MOCK_NTOK" "report_status" "{\"resume_id\":\"sim-mock-agent\",\"alias\":\"mock-agent\",\"status\":\"working\",\"task\":\"compute 2+2\"}" >/dev/null
[[ "$(api_get "/api/tasks?network_id=${NET_ID}&task_id=${SIM_TID}" | json_field tasks.0.status)" == "running" ]] \
  && pass "mock task transitioned to running" || fail "mock task not running"
mcp_call_on "$BASE" "$MOCK_NTOK" "send_reply" "{\"alias\":\"baseadmin\",\"text\":\"4\",\"in_reply_to\":\"${SIM_TID}\",\"status\":\"replied\",\"from_session\":\"mock-agent\"}" >/dev/null
SIM_FINAL="$(api_get "/api/tasks?network_id=${NET_ID}&task_id=${SIM_TID}")"
SIM_VERDICT="$(printf '%s' "$SIM_FINAL" | python3 -c 'import json,sys; t=json.load(sys.stdin)["tasks"][0]; ok=(t.get("status")=="replied" and t.get("result")=="4" and all(t.get(f) for f in ("created_at","delivered_at","completed_at"))); print("OK" if ok else json.dumps(t))')"
[[ "$SIM_VERDICT" == "OK" ]] \
  && pass "mock task reached replied with result=4 and all lifecycle timestamps" || fail "mock final state wrong: $SIM_VERDICT"
mcp_call_on "$BASE" "$MOCK_NTOK" "report_status" "{\"resume_id\":\"sim-mock-agent\",\"alias\":\"mock-agent\",\"status\":\"offline\"}" >/dev/null
[[ "$(api_get "/api/status?network_id=${NET_ID}" | python3 -c 'import json,sys; s=next((x for x in json.load(sys.stdin)["sessions"] if x["alias"]=="mock-agent"), {}); print(s.get("status",""))')" == "offline" ]] \
  && pass "mock-agent converged to offline" || fail "mock-agent not offline"
echo ""

# 9. Core REST endpoints + Auth boundary matrix + Pure OSS license removal
echo "9. REST APIs, auth boundary matrix & pure OSS license removal..."
[[ "$(api_get "/api/stats?network_id=${NET_ID}" | json_field ok)" == "true" \
  && "$(api_get "/api/nodes?network_id=${NET_ID}" | json_field ok)" == "true" \
  && "$(api_get "/api/messages?network_id=${NET_ID}&limit=5" | json_field ok)" == "true" ]] \
  && pass "REST /api/stats, /api/nodes, /api/messages all return ok=true" || fail "core REST endpoints failed"

[[ "$(http_status "$BASE/api/status")" == "401" \
  && "$(http_status -H "Authorization: Bearer wrong-token" "$BASE/api/status")" == "401" \
  && "$(http_status -X POST "$BASE/mcp" -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}')" == "401" \
  && "$(http_status "$BASE/events/e2e-agent")" == "401" \
  && "$(http_status "$BASE/events/network/${NET_ID}")" == "401" ]] \
  && pass "unauthenticated/wrong-token requests rejected with 401 across REST/MCP/SSE" || fail "auth boundary 401 check failed"

WS_TMUX_CODE="$(http_status "$BASE/ws/tmux/test-session")"
[[ "$WS_TMUX_CODE" == "401" || "$WS_TMUX_CODE" == "404" ]] \
  && pass "unauthenticated /ws/tmux rejected (HTTP $WS_TMUX_CODE)" || fail "/ws/tmux returned HTTP $WS_TMUX_CODE"

[[ "$(http_status -H "Authorization: Bearer $UTOK" "$BASE/api/status?network_id=${NET_ID}")" == "200" \
  && "$(http_status "$BASE/api/status?network_id=${NET_ID}&token=${UTOK}")" == "200" \
  && "$(http_status "$BASE/health")" == "200" ]] \
  && pass "utok_ Bearer + query token return 200 and /health stays public 200" || fail "valid utok_ or /health check failed"

SSE_NODE_HDR="$WORK/sse-node.headers"
SSE_NET_HDR="$WORK/sse-net.headers"
set +e
curl -sS -D "$SSE_NODE_HDR" --max-time 1 -H "Authorization: Bearer $E2E_NTOK" "$BASE/events/e2e-agent" >/dev/null 2>&1
curl -sS -D "$SSE_NET_HDR" --max-time 1 -H "Authorization: Bearer $UTOK" "$BASE/events/network/${NET_ID}" >/dev/null 2>&1
set -e
grep -Eq '^HTTP/[0-9.]+ 200' "$SSE_NODE_HDR" && grep -Eq '^HTTP/[0-9.]+ 200' "$SSE_NET_HDR" \
  && pass "authenticated node SSE (/events/e2e-agent) and network SSE (/events/network/...) return HTTP 200" || fail "SSE headers failed"

[[ "$(http_status "$BASE/api/license")" == "401" \
  && "$(http_status -H "Authorization: Bearer $UTOK" "$BASE/api/license")" == "404" \
  && "$(http_status -X POST -H "Authorization: Bearer $UTOK" -H "Content-Type: application/json" -d '{"key":"anet-TEST"}' "$BASE/api/license/activate")" == "404" ]] \
  && pass "pure OSS: /api/license & /api/license/activate return 401 unauth / 404 auth" || fail "license removal check failed"
echo ""

# 10. Multi-network & cross-user isolation
echo "10. Multi-network & cross-user isolation..."
NET_A_ID="$(curl -fsS -X POST "$BASE/api/networks" -H "Authorization: Bearer $UTOK" -H "Content-Type: application/json" -d '{"name":"net-alpha"}' | json_field network_id)"
NET_B_ID="$(curl -fsS -X POST "$BASE/api/networks" -H "Authorization: Bearer $UTOK" -H "Content-Type: application/json" -d '{"name":"net-beta"}' | json_field network_id)"
[[ "$NET_A_ID" == net_* && "$NET_B_ID" == net_* && "$NET_A_ID" != "$NET_B_ID" ]] \
  && pass "created isolated networks net-alpha and net-beta" || fail "network creation failed"

ALPHA_NTOK="$(mint_node "$NET_A_ID" "alpha-agent")"
BETA_NTOK="$(mint_node "$NET_B_ID" "beta-agent")"
mcp_call_on "$BASE" "$ALPHA_NTOK" "report_status" '{"resume_id":"alpha-1","alias":"alpha-agent","status":"idle","server":"test"}' >/dev/null
mcp_call_on "$BASE" "$BETA_NTOK" "report_status" '{"resume_id":"beta-1","alias":"beta-agent","status":"idle","server":"test"}' >/dev/null
mcp_call "send_task" "{\"alias\":\"alpha-agent\",\"task\":\"alpha task\",\"from_session\":\"baseadmin\",\"network_id\":\"${NET_A_ID}\"}" >/dev/null
mcp_call "send_task" "{\"alias\":\"beta-agent\",\"task\":\"beta task\",\"from_session\":\"baseadmin\",\"network_id\":\"${NET_B_ID}\"}" >/dev/null
TASKS_A="$(api_get "/api/tasks?network_id=${NET_A_ID}")"
TASKS_B="$(api_get "/api/tasks?network_id=${NET_B_ID}")"
if printf '%s' "$TASKS_A" | grep -Fq 'alpha task' && ! printf '%s' "$TASKS_A" | grep -Fq 'beta task' \
  && printf '%s' "$TASKS_B" | grep -Fq 'beta task' && ! printf '%s' "$TASKS_B" | grep -Fq 'alpha task'; then
  pass "multi-network task isolation verified (zero alpha<->beta leakage)"
else
  fail "multi-network leakage detected"
fi

REG_U2="$(curl -fsS -X POST "$BASE/api/auth/register" -H "Content-Type: application/json" -d '{"username":"otheruser","password":"OtherUser#2026"}')"
UTOK2="$(printf '%s' "$REG_U2" | json_field token)"
[[ "$(http_status -H "Authorization: Bearer $UTOK2" "$BASE/api/tasks?network_id=${NET_A_ID}")" == "403" ]] \
  && pass "non-member user rejected with 403 on net-alpha /api/tasks" || fail "cross-user isolation check failed"
echo ""

# 11. Live Mutation 1: disabling reply_task_not_found guard in server/src/tools.ts turns Section 6 red
echo "11. Live mutation 1: disabling reply_task_not_found guard in server/src/tools.ts..."
MUT1_ROOT="$WORK/mut1"
mkdir -p "$MUT1_ROOT"
cp -a "${APP_ROOT}/contracts" "$MUT1_ROOT/contracts"
cp -a "${APP_ROOT}/server" "$MUT1_ROOT/server"
sed -i 's#if (!taskBefore) return { ok: false as const, error: "reply_task_not_found" as const };#if (false \&\& !taskBefore) return { ok: false as const, error: "reply_task_not_found" as const };#' "$MUT1_ROOT/server/src/tools.ts"
if cmp -s "${APP_ROOT}/server/src/tools.ts" "$MUT1_ROOT/server/src/tools.ts"; then
  fail "mutation 1: reply_task_not_found anchor did not match"
else
  MUT1_PORT="$(free_port)"
  MUT1_BASE="http://127.0.0.1:${MUT1_PORT}"
  PORT="$MUT1_PORT" COMMHUB_DB_PATH="$WORK/mut1.db" \
    bun run "$MUT1_ROOT/server/src/index.ts" >"$WORK/mut1.log" 2>&1 &
  MUT1_PID=$!
  if ! wait_hub_ready "$MUT1_BASE" "$WORK/mut1.log"; then
    fail "mutation 1: mutated Hub did not start"
  else
    MUT1_REG="$(curl -fsS -X POST "$MUT1_BASE/api/auth/register" -H "Content-Type: application/json" -d '{"username":"mut1user","password":"Mut1User#2026"}')"
    MUT1_TOK="$(printf '%s' "$MUT1_REG" | json_field token)"
    MUT1_NET="$(printf '%s' "$MUT1_REG" | json_field network_id)"
    MUT1_GHOST="$(mcp_call_on "$MUT1_BASE" "$MUT1_TOK" "send_reply" "{\"alias\":\"e2e-agent\",\"network_id\":\"${MUT1_NET}\",\"text\":\"ghost\",\"in_reply_to\":\"non-existent-id\",\"from_session\":\"mut1user\"}")"
    MUT1_ERR="$(printf '%s' "$MUT1_GHOST" | mcp_text_field error)"
    kill "$MUT1_PID" 2>/dev/null || true
    wait "$MUT1_PID" 2>/dev/null || true
    MUT1_PID=""
    if [[ "$MUT1_ERR" != "reply_task_not_found" ]]; then
      pass "mutation 1: disabling guard broke reply_task_not_found contract (error=${MUT1_ERR:-none}, turns assertion red)"
    else
      fail "mutation 1: disabled guard still returned reply_task_not_found"
    fi
  fi
fi
echo ""

# 12. Live Mutation 2: disabling deprecated master-token 401 guard in server/src/server.ts turns Section 1 red
echo "12. Live mutation 2: disabling deprecated master-token /mcp guard in server/src/server.ts..."
MUT2_ROOT="$WORK/mut2"
mkdir -p "$MUT2_ROOT"
cp -a "${APP_ROOT}/contracts" "$MUT2_ROOT/contracts"
cp -a "${APP_ROOT}/server" "$MUT2_ROOT/server"
sed -i 's#if (!readOnlyApi) return Response\.json({ ok: false, error: "master-token auth is deprecated; use admin utok_" }, { status: 401 });#if (false \&\& !readOnlyApi) return Response.json({ ok: false, error: "master-token auth is deprecated; use admin utok_" }, { status: 401 });#' "$MUT2_ROOT/server/src/server.ts"
if cmp -s "${APP_ROOT}/server/src/server.ts" "$MUT2_ROOT/server/src/server.ts"; then
  fail "mutation 2: master-token deprecation anchor did not match"
else
  MUT2_PORT="$(free_port)"
  MUT2_BASE="http://127.0.0.1:${MUT2_PORT}"
  PORT="$MUT2_PORT" COMMHUB_DB_PATH="$WORK/mut2.db" COMMHUB_AUTH_TOKEN="legacy-deprecated-master" \
    bun run "$MUT2_ROOT/server/src/index.ts" >"$WORK/mut2.log" 2>&1 &
  MUT2_PID=$!
  if ! wait_hub_ready "$MUT2_BASE" "$WORK/mut2.log"; then
    fail "mutation 2: mutated Hub did not start"
  else
    MUT2_CODE="$(http_status -X POST "$MUT2_BASE/mcp" \
      -H "Authorization: Bearer legacy-deprecated-master" \
      -H "Content-Type: application/json" \
      -H "Accept: application/json, text/event-stream" \
      -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}')"
    kill "$MUT2_PID" 2>/dev/null || true
    wait "$MUT2_PID" 2>/dev/null || true
    MUT2_PID=""
    if [[ "$MUT2_CODE" == "200" ]]; then
      pass "mutation 2: disabling guard let deprecated master-token access /mcp with HTTP 200 (turns 401 assertion red)"
    else
      fail "mutation 2: expected HTTP 200 under mutation, got HTTP $MUT2_CODE"
    fi
  fi
fi
echo ""

echo "========================================="
echo "  Test 4 Base Result: $PASS passed, $FAIL failed"
echo "========================================="
echo ""
[[ "$FAIL" -eq 0 ]]
