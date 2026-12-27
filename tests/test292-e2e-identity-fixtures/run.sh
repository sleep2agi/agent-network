#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
LIB_DIR="$SCRIPT_DIR/../lib"
TEST_SH="$SCRIPT_DIR/../docker-e2e.sh"
SERVER_ENTRY="${COMMHUB_SERVER_ENTRY:-/app/server/src/index.ts}"

sh "$LIB_DIR/verify-l1-source.sh" "$SCRIPT_DIR/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}" || exit 1

PASS=0
FAIL=0
PORT="${COMMHUB_PORT:-9200}"
BASE="http://127.0.0.1:${PORT}"
WORK=$(mktemp -d)
SERVER_LOG="$WORK/server.log"

pass() { PASS=$((PASS + 1)); echo "PASS: $*"; }
fail() { FAIL=$((FAIL + 1)); echo "FAIL: $*" >&2; }

cleanup() {
  if [[ -n "${SERVER_PID:-}" ]]; then
    kill "${SERVER_PID}" 2>/dev/null || true
    wait "${SERVER_PID}" 2>/dev/null || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

source "$LIB_DIR/response-json.sh"
source "$LIB_DIR/e2e-agent-bootstrap.sh"

mkdir -p "$WORK/home" "$WORK/project"
export HOME="$WORK/home"
cd "$WORK/project"

PORT="$PORT" COMMHUB_DB_PATH="$WORK/commhub.db" bun run "$SERVER_ENTRY" >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 30); do
  curl -fsS "$BASE/health" >/dev/null 2>&1 && break
  sleep 0.2
done
curl -fsS "$BASE/health" >/dev/null
pass "environment: real Hub is healthy"

UNAUTH_NODES_HTTP=$(curl -sS -o /dev/null -w '%{http_code}' "$BASE/api/nodes")
if [[ "$UNAUTH_NODES_HTTP" == "401" ]]; then
  pass "security: unauthenticated /api/nodes rejected with HTTP 401"
else
  fail "security: unauthenticated /api/nodes returned HTTP $UNAUTH_NODES_HTTP (expected 401)"
fi

REGISTER=$(curl -fsS -X POST "$BASE/api/auth/register" \
  -H 'Content-Type: application/json' \
  -d '{"username":"identity-owner","password":"identity-pass-123"}')
OWNER_TOKEN=$(printf '%s' "$REGISTER" | jq -r '.token // empty')
[[ $OWNER_TOKEN == utok_* ]]
NETWORK=$(curl -fsS -X POST "$BASE/api/networks" \
  -H "Authorization: Bearer $OWNER_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"identity-network"}')
NETWORK_ID=$(printf '%s' "$NETWORK" | jq -r '.network_id // empty')
[[ -n $NETWORK_ID ]]
anet login --hub "$BASE" --username identity-owner --password identity-pass-123 </dev/null >/dev/null
e2e_select_network "$NETWORK_ID"
pass "auth: owner selected one explicit network"

e2e_create_agent sim-a codex-sdk gpt-5.4 "$NETWORK_ID" </dev/null
CONFIG=$(e2e_agent_config_path sim-a)
NODE_ID=$(jq -r '.node_id' "$CONFIG")
if e2e_config_token_bound_to_network "$CONFIG" "$NETWORK_ID"; then
  pass "fixture: public CLI created stable node_id + Hub-bound ntok"
else
  fail "fixture: generated identity is not authoritative"
fi

REPORT=$(e2e_agent_mcp_call sim-a report_status \
  '{"resume_id":"identity-sim-a","alias":"forged-alias","status":"idle","server":"test"}')
if response_json_ok "$REPORT"; then
  pass "identity: helper reports only its config-bound alias"
else
  printf '%s\n' "$REPORT" >&2
  fail "identity: token-bound report_status failed"
fi

STATUS=$(curl -fsS "$BASE/api/status" -H "Authorization: Bearer $OWNER_TOKEN")
printf '%s' "$STATUS" | e2e_status_has_alias sim-a \
  && pass "identity: exact session alias registered" \
  || fail "identity: exact session alias missing"
if printf '%s' "$STATUS" | e2e_status_has_alias forged-alias; then
  fail "identity: caller-supplied forged alias escaped helper"
else
  pass "identity: forged alias cannot escape config binding"
fi
if printf '%s' "$STATUS" | jq -e --arg node_id "$NODE_ID" --arg alias sim-a \
  '.sessions | any(.alias == $alias and .node_id == $node_id)' >/dev/null; then
  pass "identity: live session stores the exact stable node_id"
else
  fail "identity: live session omitted or changed stable node_id"
fi

NODES=$(curl -fsS "$BASE/api/nodes" -H "Authorization: Bearer $OWNER_TOKEN")
if printf '%s' "$NODES" | jq -e --arg node_id "$NODE_ID" --arg alias sim-a \
  '.nodes | any(.node_id == $node_id and .alias == $alias)' >/dev/null; then
  pass "identity: inventory stores the exact stable node_id"
else
  fail "identity: inventory omitted or changed stable node_id"
fi

FORGED_USER=$(timeout 5 curl -fsS -X POST "$BASE/mcp" \
  -H "Authorization: Bearer $OWNER_TOKEN" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"report_status","arguments":{"resume_id":"forged-user","alias":"user-forged","status":"idle"}}}')
if response_json_error_is "$FORGED_USER" network_token_required; then
  pass "security: user token cannot impersonate a fixture agent"
else
  printf '%s\n' "$FORGED_USER" >&2
  fail "security: user-token report_status did not fail closed"
fi

FORGED_INBOX=$(e2e_agent_mcp_call sim-a get_inbox '{"alias":"forged-other","limit":5}')
if response_json_error_is "$FORGED_INBOX" inbox_identity_mismatch; then
  pass "security: ntok fixture cannot read another alias inbox"
else
  printf '%s\n' "$FORGED_INBOX" >&2
  fail "security: cross-alias get_inbox did not fail closed with inbox_identity_mismatch"
fi

SEND=$(timeout 5 curl -fsS -X POST "$BASE/mcp" \
  -H "Authorization: Bearer $OWNER_TOKEN" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"send_task\",\"arguments\":{\"alias\":\"sim-a\",\"task\":\"identity lifecycle\",\"network_id\":\"$NETWORK_ID\"}}}")
TASK_ID=$(printf '%s' "$SEND" | python3 -c '
import json,sys
raw=sys.stdin.read()
for line in raw.splitlines():
    if line.startswith("data: "): raw=line[6:]
outer=json.loads(raw)
inner=json.loads(outer["result"]["content"][0]["text"])
print(inner.get("message_id", ""))
')
[[ -n $TASK_ID ]]
INBOX=$(e2e_agent_mcp_call sim-a get_inbox '{"alias":"sim-a","limit":5}')
printf '%s' "$INBOX" | grep -Fq 'identity lifecycle' \
  && pass "lifecycle: ntok fixture reads its inbox" \
  || fail "lifecycle: fixture inbox is empty"
ACK=$(e2e_agent_mcp_call sim-a ack_inbox "{\"alias\":\"sim-a\",\"message_id\":\"$TASK_ID\"}")
response_json_ok "$ACK" \
  && pass "lifecycle: ntok fixture acknowledges its task" \
  || fail "lifecycle: fixture ack failed"
REPLY=$(e2e_agent_mcp_call sim-a send_reply \
  "{\"alias\":\"identity-owner\",\"text\":\"done\",\"in_reply_to\":\"$TASK_ID\",\"status\":\"replied\",\"from_session\":\"sim-a\"}")
response_json_ok "$REPLY" \
  && pass "lifecycle: ntok fixture terminates its task" \
  || fail "lifecycle: fixture reply failed"
TASK=$(curl -fsS "$BASE/api/tasks?task_id=$TASK_ID" -H "Authorization: Bearer $OWNER_TOKEN")
printf '%s' "$TASK" | jq -e '.tasks[0] | .status == "replied" and .result == "done"' >/dev/null \
  && pass "lifecycle: terminal result persisted" \
  || fail "lifecycle: terminal result mismatch"

QUOTA_REGISTER=$(curl -fsS -X POST "$BASE/api/auth/register" \
  -H 'Content-Type: application/json' \
  -d '{"username":"quota-user","password":"quota-pass-123"}')
QUOTA_TOKEN=$(printf '%s' "$QUOTA_REGISTER" | jq -r '.token // empty')
QUOTA_DEFAULT=$(printf '%s' "$QUOTA_REGISTER" | jq -r '.network_id // empty')
QUOTA_SECOND=$(curl -fsS -X POST "$BASE/api/networks" \
  -H "Authorization: Bearer $QUOTA_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"quota-second"}')
QUOTA_SECOND_ID=$(printf '%s' "$QUOTA_SECOND" | jq -r '.network_id // empty')
QUOTA_THIRD=$(curl -sS -X POST "$BASE/api/networks" \
  -H "Authorization: Bearer $QUOTA_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"quota-third"}')
if [[ -n $QUOTA_DEFAULT && -n $QUOTA_SECOND_ID ]] && \
   printf '%s' "$QUOTA_THIRD" | jq -e '.ok == false and (.error | contains("quota exceeded"))' >/dev/null; then
  pass "contract: free-user isolation fixture uses default plus one created network"
else
  fail "contract: free-network quota fixture is not authoritative"
fi

set +e
QUICKSTART_OUT=$(cd "$WORK/project" && anet quickstart --username removed-user \
  --password removed-pass-123 --agent removed-agent --runtime codex-sdk </dev/null 2>&1)
QUICKSTART_RC=$?
set -e
if [[ $QUICKSTART_RC -ne 0 ]] && \
   printf '%s' "$QUICKSTART_OUT" | grep -q 'quickstart.*已删除\|quickstart.*removed' && \
   [[ ! -e $WORK/project/.anet/nodes/removed-agent/config.json ]]; then
  pass "contract: removed quickstart fails with guidance and no agent state"
else
  fail "contract: removed quickstart behavior drifted"
fi

grep -Fq 'NET_A_ID=$(echo "$REG_A"' "$TEST_SH" \
  && ! grep -Fq '"name":"net-alpha"' "$TEST_SH" \
  && grep -Fq 'e2e_create_agent alpha-agent' "$TEST_SH" \
  && grep -Fq 'e2e_create_agent beta-agent' "$TEST_SH" \
  && grep -Fq 'response_json_ok "$SEND_A" && response_json_ok "$SEND_B"' "$TEST_SH" \
  && grep -Fq 'removed quickstart fails with migration guidance' "$TEST_SH" \
  && pass "aggregate: V3 quota, target identity, and removed-command contracts are wired" \
  || fail "aggregate: stale V3 isolation or quickstart contract remains"

MUT_ALIAS=$WORK/helper-no-alias-pin.sh
cp "$LIB_DIR/e2e-agent-bootstrap.sh" "$MUT_ALIAS"
sed -i 's/\. + {node_id: \$node_id, alias: \$alias}/. + {node_id: $node_id}/' "$MUT_ALIAS"
if cmp -s "$LIB_DIR/e2e-agent-bootstrap.sh" "$MUT_ALIAS"; then
  fail "mutation: alias-pin anchor did not match"
else
  e2e_create_agent mut-alias codex-sdk gpt-5.4 "$NETWORK_ID" </dev/null
  set +e
  MUT_ALIAS_RESULT=$(bash -c '
    source "$1"
    cd "$2"
    e2e_agent_mcp_call mut-alias report_status \
      "{\"resume_id\":\"mut-alias\",\"alias\":\"escaped-alias\",\"status\":\"idle\"}"
  ' _ "$MUT_ALIAS" "$WORK/project")
  MUT_ALIAS_RC=$?
  set -e
  if [[ $MUT_ALIAS_RC -eq 0 ]] && response_json_error_is "$MUT_ALIAS_RESULT" alias_identity_mismatch; then
    pass "mutation: deleting config-bound alias pin turns red"
  else
    fail "mutation: missing alias pin did not expose identity mismatch"
  fi
fi

MUT_NODE=$WORK/helper-no-node-id.sh
cp "$LIB_DIR/e2e-agent-bootstrap.sh" "$MUT_NODE"
sed -i 's/\. + {node_id: \$node_id, alias: \$alias}/. + {alias: $alias}/' "$MUT_NODE"
if cmp -s "$LIB_DIR/e2e-agent-bootstrap.sh" "$MUT_NODE"; then
  fail "mutation: node-id anchor did not match"
else
  e2e_create_agent mut-node codex-sdk gpt-5.4 "$NETWORK_ID" </dev/null
  MUT_NODE_ID=$(jq -r '.node_id' "$(e2e_agent_config_path mut-node)")
  if ! MUT_NODE_RESULT=$(bash -c '
    source "$1"
    cd "$2"
    e2e_agent_mcp_call mut-node report_status \
      "{\"resume_id\":\"mut-node\",\"status\":\"idle\"}"
  ' _ "$MUT_NODE" "$WORK/project"); then
    fail "mutation: report_status call failed without node_id"
  elif ! response_json_ok "$MUT_NODE_RESULT"; then
    fail "mutation: report_status did not return ok without node_id"
  elif ! MUT_STATUS=$(curl -fsS "$BASE/api/status" -H "Authorization: Bearer $OWNER_TOKEN"); then
    fail "mutation: could not read session inventory after report_status"
  elif ! MUT_BINDING=$(jq -ser --arg alias mut-node --arg id "$MUT_NODE_ID" '
    select(length == 1) | .[0].sessions | arrays
    | map(select(.alias == $alias) | .node_id)
    | if any(. == $id) then "bound"
      elif any(. == null) then "unbound"
      else "missing" end
  ' <<<"$MUT_STATUS" 2>/dev/null); then
    fail "mutation: invalid session inventory after report_status"
  elif [[ $MUT_BINDING == bound ]]; then
    fail "mutation: session retained original node_id binding after report_status"
  elif [[ $MUT_BINDING == unbound ]]; then
    pass "mutation: deleting stable node_id injection loses session node_id binding"
  else
    fail "mutation: no unbound mut-node session after report_status"
  fi
fi

grep -Fq 'e2e_agent_mcp_call "conc-$i" "report_status"' "$TEST_SH" \
  && grep -Fq 'e2e_agent_mcp_call mock-agent ack_inbox' "$TEST_SH" \
  && grep -Fq 'e2e_agent_mcp_call stop-verify report_status' "$TEST_SH" \
  && pass "aggregate: simulated identity paths use token-bound fixtures" \
  || fail "aggregate: one or more identity paths still use the owner token"

MUT_AGGREGATE=$WORK/docker-e2e-owner-ack.sh
cp "$TEST_SH" "$MUT_AGGREGATE"
sed -i 's/e2e_agent_mcp_call mock-agent ack_inbox/mcp_call "ack_inbox"/' "$MUT_AGGREGATE"
if cmp -s "$TEST_SH" "$MUT_AGGREGATE"; then
  fail "mutation: aggregate ack anchor did not match"
elif grep -Fq 'e2e_agent_mcp_call mock-agent ack_inbox' "$MUT_AGGREGATE"; then
  fail "mutation: owner-token ack bypass escaped aggregate gate"
else
  pass "mutation: restoring owner-token identity write turns red"
fi

echo "RESULT: $PASS passed, $FAIL failed"
echo "source_commit=${SOURCE_COMMIT:-unknown} runsh_blob=${RUNSH_BLOB:-unknown}"
[[ $FAIL -eq 0 ]]
