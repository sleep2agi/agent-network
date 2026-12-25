#!/usr/bin/env bash
set -euo pipefail

WORK="${1:?work dir required}"
MODE="${2:-full}"
ROOT="${TEST22_ROOT:?TEST22_ROOT required}"

PASS=0
FAIL=0
SERVER_PID=""
ANET_PID=""
GOOD_PID=""
NO_TOKEN_PID=""

pass() {
  echo "PASS $1"
  PASS=$((PASS + 1))
}

fail() {
  echo "FAIL: $1"
  FAIL=$((FAIL + 1))
}

alloc_port() {
  python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'
}

json_get() {
  local expr="$1"
  python3 -c "import json,sys; data=json.load(sys.stdin); val=($expr); print('' if val is None else val)" 2>/dev/null
}

cleanup() {
  local rc=$?
  for pid in "${ANET_PID:-}" "${GOOD_PID:-}" "${NO_TOKEN_PID:-}" "${SERVER_PID:-}"; do
    if [[ -n "$pid" ]]; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
  exit "$rc"
}
trap cleanup EXIT

mkdir -p "$WORK/home" "$WORK/tmp" "$WORK/project" "$WORK/uploads"
export HOME="$WORK/home"
export TMPDIR="$WORK/tmp"

# ── Fast targeted mutation probes that do not need a Hub ──
if [[ "$MODE" == "probe_m1" ]]; then
  mkdir -p "$WORK/no-token-home"
  NO_TOKEN_LOG="$WORK/agent-no-token.log"
  HOME="$WORK/no-token-home" timeout 5 agent-node --alias no-token --runtime claude-agent-sdk --url "http://127.0.0.1:1" </dev/null >"$NO_TOKEN_LOG" 2>&1 &
  NO_TOKEN_PID=$!
  matched=0
  for _ in $(seq 1 40); do
    if grep -q "未配置 token" "$NO_TOKEN_LOG" && grep -q "anet login" "$NO_TOKEN_LOG"; then
      matched=1
      break
    fi
    kill -0 "$NO_TOKEN_PID" 2>/dev/null || break
    sleep 0.1
  done
  kill "$NO_TOKEN_PID" 2>/dev/null || true
  wait "$NO_TOKEN_PID" 2>/dev/null || true
  NO_TOKEN_PID=""
  if [[ "$matched" -eq 1 ]]; then
    pass "A4 agent-node without token logs friendly login warning"
    exit 0
  else
    fail "A4 no-token friendly warning missing"
    exit 1
  fi
fi

if [[ "$MODE" == "probe_m2" ]]; then
  FAKE_UTOK="utok_test22_secret_probe_9999"
  mkdir -p "$HOME/.anet" "$WORK/project/.anet/nodes/bad-utok"
  cat >"$HOME/.anet/config.json" <<EOF
{"hub":"http://127.0.0.1:1","token":"${FAKE_UTOK}","user":{"username":"uxuser"},"network_id":"net_probe","network_name":"default"}
EOF
  cat >"$WORK/project/.anet/nodes/bad-utok/config.json" <<EOF
{"alias":"bad-utok","node_name":"bad-utok","node_id":"n_bad_utok","runtime":"claude-agent-sdk","hub":"http://127.0.0.1:1","token":"${FAKE_UTOK}","network_id":"net_probe"}
EOF
  set +e
  BAD_UTOK_OUT=$(cd "$WORK/project" && timeout 4 anet node start bad-utok 2>&1)
  BAD_UTOK_RC=$?
  set -e
  if [[ "$BAD_UTOK_RC" -ne 0 ]] && printf '%s\n' "$BAD_UTOK_OUT" | grep -q "Node config has a utok_ token but SSE needs ntok_"; then
    pass "B6b anet node start refuses utok_ token with SSE ntok_ error"
    exit 0
  else
    fail "B6b utok_ SSE token rejection missing"
    exit 1
  fi
fi

if [[ "$MODE" == "probe_m3" ]]; then
  FAKE_UTOK="utok_test22_secret_mask_8888"
  mkdir -p "$HOME/.anet"
  cat >"$HOME/.anet/config.json" <<EOF
{"hub":"http://127.0.0.1:1","token":"${FAKE_UTOK}","user":{"username":"uxuser"},"network_id":"net_probe","network_name":"default"}
EOF
  CFG_OUT=$(cd "$WORK/project" && anet config 2>&1 || true)
  if printf '%s\n' "$CFG_OUT" | grep -q "hub:" && \
     printf '%s\n' "$CFG_OUT" | grep -q "token:" && \
     printf '%s\n' "$CFG_OUT" | grep -q "network_id:" && \
     ! printf '%s\n' "$CFG_OUT" | grep -Fq "$FAKE_UTOK"; then
    pass "C12 anet config shows summary and masks plaintext utok_"
    exit 0
  else
    fail "C12 anet config leaked plaintext utok_ or missed fields"
    exit 1
  fi
fi

# ── Full offline E2E suite against real isolated Hub ──
PORT=$(alloc_port)
CLOSED_PORT=$(alloc_port)
BASE="http://127.0.0.1:${PORT}"
SERVER_LOG="$WORK/server.log"

(
  cd "$ROOT/server"
  HOST="127.0.0.1" \
  PORT="$PORT" \
  COMMHUB_DB="$WORK/hub.db" \
  COMMHUB_UPLOADS_DIR="$WORK/uploads" \
  COMMHUB_SERVER=1 \
  bun run src/index.ts >"$SERVER_LOG" 2>&1
) &
SERVER_PID=$!

HEALTH_OK=0
for _ in $(seq 1 120); do
  if curl -sf --max-time 2 "$BASE/health" | grep -q '"ok":true'; then
    HEALTH_OK=1
    break
  fi
  kill -0 "$SERVER_PID" 2>/dev/null || break
  sleep 0.2
done
if [[ "$HEALTH_OK" -eq 1 ]]; then
  pass "setup real Hub healthy"
else
  cat "$SERVER_LOG" >&2 || true
  fail "setup real Hub failed to become healthy"
  exit 1
fi

# Real V3 registration (zero COMMHUB_AUTH_TOKEN)
REG=$(curl -sS -X POST "$BASE/api/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"username":"uxuser","password":"UxPass22!Strong","email":"ux@example.com"}')
UTOK=$(printf '%s' "$REG" | json_get "data.get('token','')")
NET_ID=$(printf '%s' "$REG" | json_get "data.get('network_id','')")
if [[ "$UTOK" == utok_* && "$NET_ID" == net_* ]]; then
  pass "setup V3 user registered with utok_ and net_"
else
  echo "REG=$REG" >&2
  fail "setup V3 registration did not return utok_ and net_"
  exit 1
fi

# Mint dedicated node token for ux-bot
NTOK_RES=$(curl -sS -X POST "$BASE/api/auth/node-token" \
  -H "Authorization: Bearer ${UTOK}" \
  -H "Content-Type: application/json" \
  -d "{\"network_id\":\"${NET_ID}\",\"node_name\":\"ux-bot\",\"node_id\":\"n_test22ux\"}")
UX_NTOK=$(printf '%s' "$NTOK_RES" | json_get "data.get('token','')")
if [[ "$UX_NTOK" == ntok_* ]]; then
  pass "setup node token minted with ntok_"
else
  echo "NTOK_RES=$NTOK_RES" >&2
  fail "setup node token minting failed"
  exit 1
fi

mkdir -p "$HOME/.anet" "$HOME/.anet/nodes/ux-bot"
cat >"$HOME/.anet/config.json" <<EOF
{
  "hub": "${BASE}",
  "token": "${UTOK}",
  "user": { "username": "uxuser" },
  "network_id": "${NET_ID}",
  "network_name": "default"
}
EOF
chmod 600 "$HOME/.anet/config.json"

cat >"$HOME/.anet/nodes/ux-bot/config.json" <<EOF
{
  "alias": "ux-bot",
  "node_name": "ux-bot",
  "node_id": "n_test22ux",
  "runtime": "claude-agent-sdk",
  "model": "claude-sonnet-4-6",
  "hub": "${BASE}",
  "token": "${UX_NTOK}",
  "network_id": "${NET_ID}"
}
EOF
chmod 600 "$HOME/.anet/nodes/ux-bot/config.json"

# Create bot-a via real anet node create in isolated project (non-TTY stdin)
(cd "$WORK/project" && anet node create bot-a --runtime claude-agent-sdk </dev/null >"$WORK/anet-create.log" 2>&1)
BOT_A_CFG="$WORK/project/.anet/nodes/bot-a/config.json"
BOT_A_NTOK=""
if [[ -f "$BOT_A_CFG" ]]; then
  BOT_A_NTOK=$(json_get "data.get('token','')" <"$BOT_A_CFG")
fi
if [[ -f "$BOT_A_CFG" && "$BOT_A_NTOK" == ntok_* ]]; then
  pass "setup anet node create bot-a minted ntok_ config"
else
  cat "$WORK/anet-create.log" >&2 || true
  fail "setup anet node create bot-a did not mint ntok_ config"
  exit 1
fi

# A1. agent-node --help
HELP_OUT=$(agent-node --help 2>&1 || true)
if printf '%s\n' "$HELP_OUT" | grep -q "用法:" && printf '%s\n' "$HELP_OUT" | grep -q -- "--alias"; then
  pass "A1 agent-node --help prints usage and --alias"
else
  fail "A1 agent-node --help missing usage or --alias"
fi

# A2. agent-node -v
PKG_VER=$(json_get "data.get('version','')" <"$ROOT/agent-node/package.json")
VERSION_OUT=$(agent-node -v 2>&1 || true)
if printf '%s\n' "$VERSION_OUT" | grep -qE '^agent-node v2\.[0-9]+\.[0-9]+(-preview\.[0-9]+)?$' && \
   [[ "$VERSION_OUT" == "agent-node v${PKG_VER}" ]]; then
  pass "A2 agent-node -v matches semver and package.json"
else
  fail "A2 agent-node -v mismatch (got: ${VERSION_OUT}, expected: agent-node v${PKG_VER})"
fi

# A3. agent-node startup output with user/network
GOOD_NODE_LOG="$WORK/agent-good.log"
timeout 10 agent-node --config "$HOME/.anet/nodes/ux-bot/config.json" --alias ux-bot --runtime claude-agent-sdk </dev/null >"$GOOD_NODE_LOG" 2>&1 &
GOOD_PID=$!
A3_OK=0
for _ in $(seq 1 60); do
  if grep -q "user:    uxuser" "$GOOD_NODE_LOG" && grep -q "network:" "$GOOD_NODE_LOG"; then
    A3_OK=1
    break
  fi
  kill -0 "$GOOD_PID" 2>/dev/null || break
  sleep 0.1
done
kill "$GOOD_PID" 2>/dev/null || true
wait "$GOOD_PID" 2>/dev/null || true
GOOD_PID=""
if [[ "$A3_OK" -eq 1 ]]; then
  pass "A3 agent-node startup logs user uxuser and network"
else
  cat "$GOOD_NODE_LOG" >&2 || true
  fail "A3 agent-node startup missing user/network info"
fi

# A4. startup without token
mkdir -p "$WORK/no-token-home"
NO_TOKEN_LOG="$WORK/agent-no-token.log"
HOME="$WORK/no-token-home" timeout 6 agent-node --alias no-token --runtime claude-agent-sdk --url "$BASE" </dev/null >"$NO_TOKEN_LOG" 2>&1 &
NO_TOKEN_PID=$!
A4_OK=0
for _ in $(seq 1 40); do
  if grep -q "未配置 token" "$NO_TOKEN_LOG" && grep -q "anet login" "$NO_TOKEN_LOG"; then
    A4_OK=1
    break
  fi
  kill -0 "$NO_TOKEN_PID" 2>/dev/null || break
  sleep 0.1
done
kill "$NO_TOKEN_PID" 2>/dev/null || true
wait "$NO_TOKEN_PID" 2>/dev/null || true
NO_TOKEN_PID=""
if [[ "$A4_OK" -eq 1 ]]; then
  pass "A4 agent-node without token logs friendly login warning"
else
  cat "$NO_TOKEN_LOG" >&2 || true
  fail "A4 no-token friendly warning missing"
fi

# A5. hub unreachable startup
BAD_HUB_LOG="$WORK/agent-bad-hub.log"
COMMHUB_TOKEN="$UX_NTOK" timeout 8 agent-node --alias bad-hub --runtime claude-agent-sdk --url "http://127.0.0.1:${CLOSED_PORT}" </dev/null >"$BAD_HUB_LOG" 2>&1 || true
if grep -qE "token 验证失败|fetch failed|callCommHub\(report_status\) failed after|Unable to connect" "$BAD_HUB_LOG"; then
  pass "A5 agent-node unreachable hub logs visible error"
else
  cat "$BAD_HUB_LOG" >&2 || true
  fail "A5 hub unreachable error missing"
fi

# B6. anet node start bot-a
ANET_START_LOG="$WORK/anet-start.log"
(cd "$WORK/project" && exec anet node start bot-a </dev/null >"$ANET_START_LOG" 2>&1) &
ANET_PID=$!
disown "$ANET_PID" 2>/dev/null || true
B6_OK=0
for _ in $(seq 1 120); do
  if grep -q 'Starting new session for "bot-a"' "$ANET_START_LOG" && \
     grep -q 'Token:' "$ANET_START_LOG" && \
     [[ -f "$WORK/project/.anet/nodes/bot-a/.pid" ]] && \
     [[ -d "$WORK/project/.anet/nodes/bot-a/logs" ]]; then
    B6_OK=1
    break
  fi
  kill -0 "$ANET_PID" 2>/dev/null || break
  sleep 0.15
done
if [[ "$B6_OK" -eq 1 ]] && kill -0 "$ANET_PID" 2>/dev/null; then
  pass "B6 anet node start bot-a prints session, masked token, and writes live pid"
else
  cat "$ANET_START_LOG" >&2 || true
  fail "B6 anet node start output or pidfile missing"
fi

if ! grep -Fq "$BOT_A_NTOK" "$ANET_START_LOG"; then
  pass "B6 anet node start masks plaintext ntok_ in stdout"
else
  fail "B6 anet node start leaked plaintext ntok_ in stdout"
fi

# B6b. SSE token gate refuses utok_ in node config
mkdir -p "$WORK/project/.anet/nodes/bad-utok"
cat >"$WORK/project/.anet/nodes/bad-utok/config.json" <<EOF
{
  "alias": "bad-utok",
  "node_name": "bad-utok",
  "node_id": "n_bad_utok",
  "runtime": "claude-agent-sdk",
  "hub": "${BASE}",
  "token": "${UTOK}",
  "network_id": "${NET_ID}"
}
EOF
set +e
BAD_UTOK_OUT=$(cd "$WORK/project" && timeout 4 anet node start bad-utok 2>&1)
BAD_UTOK_RC=$?
set -e
if [[ "$BAD_UTOK_RC" -ne 0 ]] && printf '%s\n' "$BAD_UTOK_OUT" | grep -q "Node config has a utok_ token but SSE needs ntok_"; then
  pass "B6b anet node start refuses utok_ token with SSE ntok_ error"
else
  printf '%s\n' "$BAD_UTOK_OUT" >&2
  fail "B6b utok_ SSE token rejection missing"
fi

# B7. anet node start missing node
set +e
MISSING_OUT=$(cd "$WORK/project" && anet node start missing-bot 2>&1)
MISSING_RC=$?
set -e
if [[ "$MISSING_RC" -ne 0 ]] && printf '%s\n' "$MISSING_OUT" | grep -q 'Node "missing-bot" not found'; then
  pass "B7 anet node start missing-bot fails with clear not-found error"
else
  printf '%s\n' "$MISSING_OUT" >&2
  fail "B7 missing node error unclear"
fi

# B8. anet node stop bot-a
STOP_OUT=$(cd "$WORK/project" && anet node stop bot-a 2>&1 || true)
STOPPED=0
for _ in $(seq 1 60); do
  if ! kill -0 "$ANET_PID" 2>/dev/null; then
    STOPPED=1
    break
  fi
  sleep 0.15
done
if [[ "$STOPPED" -eq 1 ]] && printf '%s\n' "$STOP_OUT" | grep -qE 'Stopped "bot-a"'; then
  wait "$ANET_PID" 2>/dev/null || true
  ANET_PID=""
  pass "B8 anet node stop bot-a terminates live process cleanly"
else
  printf '%s\n' "$STOP_OUT" >&2
  kill "$ANET_PID" 2>/dev/null || true
  wait "$ANET_PID" 2>/dev/null || true
  ANET_PID=""
  fail "B8 anet node stop did not terminate bot-a cleanly"
fi

# B9. anet logs bot-a
LOGS_OUT=$(cd "$WORK/project" && anet logs bot-a 2>&1 || true)
if printf '%s\n' "$LOGS_OUT" | grep -qE 'last [0-9]+ lines|启动|runtime:'; then
  pass "B9 anet logs bot-a displays real startup log content"
else
  printf '%s\n' "$LOGS_OUT" >&2
  fail "B9 anet logs missing content"
fi

# C10. anet demo
DEMO_OUT=$(cd "$WORK/project" && anet demo 2>&1 || true)
if printf '%s\n' "$DEMO_OUT" | grep -q "Available demos:" && \
   printf '%s\n' "$DEMO_OUT" | grep -q "debate" && \
   printf '%s\n' "$DEMO_OUT" | grep -q "pr-review"; then
  pass "C10 anet demo lists available demos including debate and pr-review"
else
  printf '%s\n' "$DEMO_OUT" >&2
  fail "C10 anet demo list output unclear"
fi

# C11. anet demo unknown-name fails cleanly with guidance
set +e
DEMO_BAD_OUT=$(cd "$WORK/project" && anet demo nonexistent-demo 2>&1)
DEMO_BAD_RC=$?
set -e
if [[ "$DEMO_BAD_RC" -ne 0 ]] && \
   printf '%s\n' "$DEMO_BAD_OUT" | grep -q 'Unknown demo "nonexistent-demo"' && \
   printf '%s\n' "$DEMO_BAD_OUT" | grep -q "anet demo ls"; then
  pass "C11 anet demo unknown fails cleanly with guidance"
else
  printf '%s\n' "$DEMO_BAD_OUT" >&2
  fail "C11 anet demo unknown error unclear"
fi

# C12. anet config summary + secret masking + json redaction
CONFIG_OUT=$(cd "$WORK/project" && anet config 2>&1 || true)
if printf '%s\n' "$CONFIG_OUT" | grep -q "hub:" && \
   printf '%s\n' "$CONFIG_OUT" | grep -q "token:" && \
   printf '%s\n' "$CONFIG_OUT" | grep -q "user:" && \
   printf '%s\n' "$CONFIG_OUT" | grep -q "network_id:" && \
   ! printf '%s\n' "$CONFIG_OUT" | grep -Fq "$UTOK"; then
  pass "C12 anet config shows summary and masks plaintext utok_"
else
  printf '%s\n' "$CONFIG_OUT" >&2
  fail "C12 anet config incomplete or leaked plaintext utok_"
fi

CONFIG_JSON_OUT=$(cd "$WORK/project" && anet config json 2>&1 || true)
if printf '%s\n' "$CONFIG_JSON_OUT" | grep -q '"network_id"' && \
   ! printf '%s\n' "$CONFIG_JSON_OUT" | grep -Fq "$UTOK"; then
  pass "C12 anet config json redacts plaintext utok_"
else
  printf '%s\n' "$CONFIG_JSON_OUT" >&2
  fail "C12 anet config json leaked plaintext utok_"
fi

if [[ "$FAIL" -ne 0 ]]; then
  echo "ERROR: ${FAIL} check(s) failed (${PASS} passed)"
  exit 1
fi
