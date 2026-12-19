#!/usr/bin/env bash
# Front-row review extension for PR #309 / issue #301.
# qa-rfc026 A.nvm proves: create → start → register → survive 12s.
# 通信龙 ask: 「create + start + send-task 三连」— third leg verifies
# child can真 receive + process a task (inbox path live, not just
# "process alive idle"). Without real LLM token (M5 territory), we
# verify the wire: inbox row appears, child consumes it, status
# transitions or reply attempted.

set -uo pipefail
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
source "$SCRIPT_DIR/../lib/safe-rm.sh"

HUB_PORT=9236
HUB_BASE="http://127.0.0.1:$HUB_PORT"
HUB_DB=/tmp/qa-309-sendtask.db
WORK=/tmp/309-sendtask-work
ADMIN_USER="t309admin"; ADMIN_PW="t309_Pass_1234!"
DAEMON_NAME="daemon-309"; CHILD_NAME="child-309-nvm"

PASS=0; FAIL=0
ok()  { printf "  ✓ %s\n" "$*"; PASS=$((PASS+1)); }
bad() { printf "  ✗ %s\n" "$*"; FAIL=$((FAIL+1)); }
note(){ printf "\n=== %s ===\n" "$*"; }

cleanup() {
  [[ -n "${NVM_DAEMON_PID:-}" ]] && kill "$NVM_DAEMON_PID" 2>/dev/null || true
  [[ -n "${HUB_PID:-}" ]] && kill "$HUB_PID" 2>/dev/null || true
  # restore node if we moved it
  [[ -f /opt/anet-nvm-sim/bin/node && -n "${SYS_NODE:-}" && ! -f "$SYS_NODE" ]] && \
    cp /opt/anet-nvm-sim/bin/node "$SYS_NODE" 2>/dev/null
  rm -rf /opt/anet-nvm-sim 2>/dev/null
}
trap cleanup EXIT

# Resolve binaries
SYS_NODE=$(realpath -e "$(which node)")
AGENT_NODE_BIN=$(realpath -e "$(which agent-node)")
ANET_BIN=$(realpath -e "$(which anet)")

note "Stage 0 — setup isolated hub + register admin user"
rm -f "$HUB_DB" "${HUB_DB}-wal" "${HUB_DB}-shm" 2>/dev/null
mkdir -p "$WORK"
COMMHUB_DB="$HUB_DB" PORT="$HUB_PORT" bun run /app/server/src/index.ts > /tmp/309-hub.log 2>&1 &
HUB_PID=$!
for _ in $(seq 1 120); do curl -sf -o /dev/null --max-time 2 "$HUB_BASE/health" && break; sleep 0.25; done  # #479: poll /health (≤30 s) instead of a fixed sleep
curl -sf "$HUB_BASE/health" > /dev/null || { bad "hub failed"; exit 1; }
ok "isolated hub :$HUB_PORT up"

R=$(curl -s -X POST "$HUB_BASE/api/auth/register" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$ADMIN_USER\",\"password\":\"$ADMIN_PW\",\"display_name\":\"A\"}")
UTOK=$(echo "$R" | jq -r .token); NTOK=$(echo "$R" | jq -r .network_token); NET_ID=$(echo "$R" | jq -r .network_id)
[[ "$UTOK" == utok_* ]] && ok "admin registered (net=${NET_ID:0:12})" || { bad "register failed: $R"; exit 1; }

# 🔴 The daemon needs its OWN node-scoped token, minted for $DAEMON_NAME.
# It used to reuse $NTOK — the network_token that /api/auth/register returns,
# which is bound to the ADMIN USER's name (t309admin), not to a node. Since
# the #203 identity guard landed, report_status refuses when the token-bound
# alias differs from the reported one:
#   alias_identity_mismatch  token_alias='t309admin'  reported_alias='daemon-309'
# That guard is correct — it is what stops a network token from silently
# rebinding its own name (the #203 symptom was grokB's send arriving as
# from=grokA). The fixture simply predates it. Same mint the main run.sh uses.
DAEMON_NTOK_RESP=$(curl -sS -X POST "$HUB_BASE/api/auth/node-token" \
  -H "Authorization: Bearer $UTOK" -H 'Content-Type: application/json' \
  -d "{\"network_id\":\"$NET_ID\",\"node_name\":\"$DAEMON_NAME\"}")
DAEMON_NTOK=$(echo "$DAEMON_NTOK_RESP" | jq -r .token)
[[ "$DAEMON_NTOK" == ntok_* ]] && ok "daemon ntok minted for $DAEMON_NAME" \
  || { bad "daemon ntok mint failed: $DAEMON_NTOK_RESP"; exit 1; }

note "Stage 1 — daemon node config (host_supervisor role)"
mkdir -p "$WORK/.anet/nodes/$DAEMON_NAME"
DAEMON_NODE_ID="node_d309"
cat > "$WORK/.anet/nodes/$DAEMON_NAME/config.json" <<EOF
{
  "node_id": "$DAEMON_NODE_ID",
  "alias": "$DAEMON_NAME",
  "runtime": "claude-agent-sdk",
  "hub": "$HUB_BASE",
  "token": "$DAEMON_NTOK",
  "network_id": "$NET_ID",
  "role": "host_supervisor",
  "flags": {"dangerouslySkipPermissions": true, "teammateMode": true, "goalTickMs": "5000"}
}
EOF
ok "daemon config written"

note "Stage 2 — nvm-sim: MOVE node out of SAFE_PATH"
mkdir -p /opt/anet-nvm-sim/bin
mv "$SYS_NODE" /opt/anet-nvm-sim/bin/node
# Sanity: node should now be unfindable on SAFE_PATH
for p in /usr/local/sbin /usr/local/bin /usr/sbin /usr/bin /sbin /bin; do
  [[ -x "$p/node" ]] && { bad "node still in SAFE_PATH at $p — nvm-sim not faithful"; exit 1; }
done
ok "node MOVED to /opt/anet-nvm-sim/bin/node (faithful nvm-style — SAFE_PATH lookup fails)"

note "Stage 3 — start daemon under nvm-sim node"
ANET_BIN_ABS="$ANET_BIN" \
ANET_DAEMON_ALLOW_ENV_BIN=1 \
  nohup /opt/anet-nvm-sim/bin/node "$AGENT_NODE_BIN" \
    --config "$WORK/.anet/nodes/$DAEMON_NAME/config.json" \
    --alias "$DAEMON_NAME" --runtime claude-agent-sdk \
    > /tmp/309-daemon.log 2>&1 &
NVM_DAEMON_PID=$!
sleep 6
if ! kill -0 "$NVM_DAEMON_PID" 2>/dev/null; then
  bad "nvm-sim daemon failed to start"; tail -30 /tmp/309-daemon.log; exit 1
fi
ok "nvm-sim daemon alive pid=$NVM_DAEMON_PID (process.execPath=/opt/anet-nvm-sim/bin/node)"
grep -q "registered\|已注册到 CommHub" /tmp/309-daemon.log && ok "daemon registered with hub" || bad "daemon never registered"

note "Stage 3.5 — pre-dispatch daemon topology snapshot (race audit)"
# Critical proof for 通信龙: at dispatch time, ONLY the nvm-sim daemon
# is an active host_supervisor (no leftover from prior runs, no two-
# daemon race). The earlier qa-rfc026 run.sh踩 this race because it
# kept the original daemon running while starting nvm-sim daemon.
# Compare only matching PIDs. grep -v "$$" also discarded unrelated digits
# anywhere in the path, the alias or the actual daemon PID.
mapfile -t daemon_pids < <(pgrep -f -- "agent-node.*--alias $DAEMON_NAME([[:space:]]|$)")
if [[ ${#daemon_pids[@]} -ne 1 || ${daemon_pids[0]:-} != "$NVM_DAEMON_PID" ]]; then
  bad "expected exactly the started daemon pid=$NVM_DAEMON_PID, found [${daemon_pids[*]}]"
  exit 1
fi
ok "single-daemon topology confirmed pid=$NVM_DAEMON_PID"

note "Stage 4 — dispatch create_node via MCP (admin)"
# Init MCP session
curl -sS -X POST "$HUB_BASE/mcp" -H "Authorization: Bearer $UTOK" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2025-03-26' \
  -d '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"309","version":"0"}}}' > /dev/null 2>&1

REQ_BODY=$(jq -nc --arg dnid "$DAEMON_NODE_ID" --arg cn "$CHILD_NAME" --arg nid "$NET_ID" \
  '{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"create_node",arguments:{daemon_node_id:$dnid,node_spec:{name:$cn,runtime:"claude-agent-sdk",model:"claude-opus-309-bogus"},network_id:$nid,env_blob:{ANTHROPIC_API_KEY:"bogus-309"}}}}')
RESP=$(curl -sS -X POST "$HUB_BASE/mcp" -H "Authorization: Bearer $UTOK" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2025-03-26' -d "$REQ_BODY")
INNER=$(echo "$RESP" | grep -oP '(?<=data: ).+' | head -1 | jq -r '.result.content[0].text' 2>/dev/null)
[[ -z "$INNER" || "$INNER" == "null" ]] && INNER=$(echo "$RESP" | jq -r '.result.content[0].text' 2>/dev/null)
REQ_ID=$(echo "$INNER" | jq -r .request_id 2>/dev/null)
[[ "$REQ_ID" == cr_* ]] && ok "create_node dispatched request_id=$REQ_ID" || { bad "dispatch failed: $RESP"; exit 1; }

note "Stage 5 — wait for child真 register (this is what #301 fix enables)"
REG_ITER=""
for i in $(seq 1 30); do
  sleep 1
  R=$(curl -sS "$HUB_BASE/api/nodes?alias=$CHILD_NAME" -H "Authorization: Bearer $UTOK")
  if echo "$R" | jq -e ".nodes[0].alias == \"$CHILD_NAME\"" >/dev/null 2>&1; then
    REG_ITER=$i; break
  fi
done
[[ -n "$REG_ITER" ]] && ok "child registered in ${REG_ITER}s (#301 fix真生效 — env node resolved under nvm-style)" \
  || { bad "child NEVER registered — fix didn't take"; tail -30 /tmp/309-daemon.log; exit 1; }

note "Stage 6 — survive (12s post-register, full loop bar)"
sleep 12
CHILD_PID=$(grep -oE "spawned child .$CHILD_NAME. pid=[0-9]+" /tmp/309-daemon.log | tail -1 | grep -oE "[0-9]+$")
if [[ -n "$CHILD_PID" ]] && kill -0 "$CHILD_PID" 2>/dev/null; then
  ok "child pid=$CHILD_PID alive after 12s (FULL LOOP — register + survive)"
else
  bad "child died within 12s"; exit 1
fi
# Find the grandchild agent-node process (the real worker, child of the starter)
GRANDCHILDREN=$(pgrep -P "$CHILD_PID" 2>/dev/null || echo "")
if [[ -n "$GRANDCHILDREN" ]]; then
  ok "child has live grandchild agent-node process(es): $GRANDCHILDREN (full process tree intact)"
else
  bad "child has NO grandchild — starter alive but agent-node process missing (the 「提交存在不等于功能可用」这条判据 pattern: 'alive' != 'wired')"
fi

note "Stage 7 — send-task三连 third leg:真 dispatch + verify child processes"
# Human senders are bound to the authenticated username. Keep the old
# mismatched request as a negative case before using the real sender.
send_task() {
  curl -sS -X POST "$HUB_BASE/api/task" \
    -H "Authorization: Bearer $UTOK" -H 'Content-Type: application/json' \
    -d "{\"alias\":\"$CHILD_NAME\",\"task\":\"ping from 309 review smoke\",\"priority\":\"normal\",\"from\":\"$1\",\"network_id\":\"$NET_ID\"}"
}
rejected=$(send_task "309-smoke")
if ! jq -e '.ok == false and .error == "from_session_identity_mismatch"' <<< "$rejected" >/dev/null; then
  bad "Hub did not reject the wrong task sender"
  exit 1
fi
ok "wrong sender rejected with from_session_identity_mismatch"
T_RESP=$(send_task "$ADMIN_USER")
TASK_OK=$(echo "$T_RESP" | jq -r .ok 2>/dev/null)
TASK_ID=$(echo "$T_RESP" | jq -r .task_id 2>/dev/null)
[[ "$TASK_OK" == "true" && -n "$TASK_ID" && "$TASK_ID" != "null" ]] && ok "send_task accepted by hub: task_id=$TASK_ID" || { bad "send_task failed"; exit 1; }

# Wait for child's inbox to consume + status change in DB
INBOX_CONSUMED=""
DB_STATUS=""
for i in $(seq 1 25); do
  sleep 1
  # A newly enqueued row is already delivered. Require node-side evidence.
  DB_STATUS=$(sqlite3 -cmd '.timeout 1000' "$HUB_DB" \
    "SELECT status FROM tasks WHERE task_id='$TASK_ID' AND network_id='$NET_ID'
       AND to_name='$CHILD_NAME' AND from_name='$ADMIN_USER'
       AND (consumed_at IS NOT NULL OR runtime_submitted_at IS NOT NULL) LIMIT 1;") || exit 1
  if [[ -n "$DB_STATUS" ]]; then
    INBOX_CONSUMED=$i
    break
  fi
done
if [[ -n "$INBOX_CONSUMED" ]]; then
  ok "child consumed inbox in ${INBOX_CONSUMED}s — DB row: [$DB_STATUS] (true 'wire is live', child真接到任务)"
else
  bad "child NEVER consumed task in 25s — process alive but not wired to inbox (pattern: 'register' != 'functional')"
  sqlite3 "$HUB_DB" "SELECT status, delivered_at, consumed_at, runtime_submitted_at FROM tasks WHERE task_id='$TASK_ID';"
fi

note "Stage 8 — get_status to see if child has been reporting in"
SS=$(sqlite3 "$HUB_DB" \
  "SELECT alias, status FROM sessions WHERE alias='$CHILD_NAME' ORDER BY last_seen_at DESC LIMIT 1;" 2>/dev/null)
[[ -n "$SS" ]] && ok "child reported status row in DB: [$SS] (heartbeat path真 wired)" \
  || bad "child has NO status row in DB (report_status path broken — wire incomplete)"

printf "\n────────────────────────────────────────────\n"
printf "Front-row review extension: PASS=%d FAIL=%d\n" "$PASS" "$FAIL"
printf "────────────────────────────────────────────\n"
[[ "$FAIL" -eq 0 ]] && exit 0 || exit 1
