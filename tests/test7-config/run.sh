#!/usr/bin/env bash
# Config & Token Priority E2E Test (#6482, Refs #1532)
# Verifies:
#   - Hub / Runtime / Model / Alias: CLI args > env vars > project config > global config > defaults
#   - Token security priority: node config (ntok_) > global config > COMMHUB_TOKEN env (wire-verified)
#   - #203 alias mismatch fail-closed guard
#   - anet node create token isolation (refuses unauthenticated/fake global token; mints distinct ntok_)
#   - 2 live mutation kill-proofs against agent-node/src/cli.ts
set -euo pipefail

unset COMMHUB_URL COMMHUB_TOKEN COMMHUB_NODE_ID COMMHUB_NETWORK_ID COMMHUB_ALIAS COMMHUB_AUTH_TOKEN ANET_HUB_URL RUNTIME MODEL ALIAS ANET_ALLOW_ALIAS_MISMATCH

PASS=0
FAIL=0
PORT="${COMMHUB_PORT:-9200}"
BASE="http://127.0.0.1:${PORT}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/test7-config.XXXXXX")"
HOME="$WORK/home"
mkdir -p "$HOME/.anet" "$WORK/project/.anet/nodes/cfg-test" "$WORK/def/.anet/nodes/def-test"
chmod 700 "$HOME" "$HOME/.anet"
export HOME

pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1" >&2; FAIL=$((FAIL + 1)); }

cleanup() {
  local rc=$?
  for pid in "${SERVER_PID:-}" "${PROBE_PID:-}"; do
    if [[ -n "$pid" ]]; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT

sh /app/tests/lib/verify-l1-source.sh \
  /app/tests/test7-config/run.sh \
  "${SOURCE_COMMIT:-}" \
  "${RUNSH_BLOB:-}" || exit 1

write_private_json() {
  local path="$1"
  local content="$2"
  printf '%s\n' "$content" > "$path"
  chmod 600 "$path"
}

# Start a real isolated Hub for Section 8 (anet node create token isolation).
PORT="$PORT" COMMHUB_DB_PATH="$WORK/commhub.db" \
  bun run /app/server/src/index.ts >"$WORK/server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 120); do
  curl -sf -o /dev/null --max-time 2 "$BASE/health" && break
  sleep 0.25
done
if ! curl -sf "$BASE/health" | jq -e '.ok == true' >/dev/null 2>&1; then
  cat "$WORK/server.log" >&2 || true
  fail "real Hub did not become healthy"
  exit 1
fi

# Start a loopback HTTP Authorization-header recorder so Section 5 & Mutation 2
# verify the EXACT Bearer token sent on the wire (not just "(auth)").
PROBE_PORT_FILE="$WORK/probe.port"
PROBE_AUTH_LOG="$WORK/probe-auth.log"
: > "$PROBE_AUTH_LOG"
python3 - "$PROBE_PORT_FILE" "$PROBE_AUTH_LOG" <<'PY' >"$WORK/probe.log" 2>&1 &
import http.server, socketserver, sys

port_file, log_file = sys.argv[1], sys.argv[2]

class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def _reply(self):
        length = int(self.headers.get("Content-Length", "0") or 0)
        if length > 0:
            self.rfile.read(length)
        auth = self.headers.get("Authorization", "")
        with open(log_file, "a", encoding="utf-8") as fh:
            fh.write(f"{self.command} {self.path} AUTH={auth}\n")
        body = b'{"ok":false,"error":"probe"}'
        self.send_response(401)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)
    do_GET = do_POST = do_PUT = do_DELETE = _reply
    def log_message(self, *args):
        pass

class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True

srv = Server(("127.0.0.1", 0), Handler)
with open(port_file, "w", encoding="utf-8") as fh:
    fh.write(str(srv.server_address[1]))
srv.serve_forever()
PY
PROBE_PID=$!
for _ in $(seq 1 30); do
  [[ -s "$PROBE_PORT_FILE" ]] && break
  sleep 0.1
done
PROBE_PORT="$(cat "$PROBE_PORT_FILE")"
PROBE_BASE="http://127.0.0.1:${PROBE_PORT}"

run_probe_node() {
  local expected_substring="$1"
  shift
  local out_file="$WORK/node-run.log"
  : > "$out_file"
  set +e
  timeout 4 "$@" >"$out_file" 2>&1 &
  local pid=$!
  for _ in $(seq 1 40); do
    grep -Fq "$expected_substring" "$out_file" 2>/dev/null && break
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
  done
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  set -e
  cat "$out_file"
}

echo ""
echo "========================================="
echo "  Config & Token Priority E2E Test"
echo "========================================="
echo ""

cd "$WORK/project"
CFG="$WORK/project/.anet/nodes/cfg-test/config.json"

# 1. Global config hub fallback (node config has no hub)
echo "1. Global hub fallback..."
write_private_json "$HOME/.anet/config.json" '{"hub":"http://global-host:9200","token":"ntok_global_tok"}'
write_private_json "$CFG" '{"node_id":"n_cfgtest01","node_name":"cfg-test","runtime":"codex-sdk","model":"test-model"}'
OUT1="$(run_probe_node "hub:" agent-node --alias cfg-fb --config "$CFG")"
HUB1="$(printf '%s\n' "$OUT1" | grep "hub:" || true)"
printf '%s' "$HUB1" | grep -Fq "http://global-host:9200" \
  && pass "hub fallback to global" || fail "hub fallback: $HUB1"
echo ""

# 2. Project hub overrides global
echo "2. Project overrides global..."
write_private_json "$CFG" '{"node_id":"n_cfgtest01","node_name":"cfg-test","runtime":"codex-sdk","model":"test-model","hub":"http://proj:9200"}'
OUT2="$(run_probe_node "hub:" agent-node --alias cfg-proj --config "$CFG")"
HUB2="$(printf '%s\n' "$OUT2" | grep "hub:" || true)"
printf '%s' "$HUB2" | grep -Fq "http://proj:9200" \
  && pass "project hub overrides global" || fail "project hub: $HUB2"
echo ""

# 3. Env overrides project
echo "3. Env overrides project..."
OUT3="$(COMMHUB_URL=http://env:9200 RUNTIME=claude-agent-sdk MODEL=env-model run_probe_node "hub:" agent-node --alias cfg-env --config "$CFG")"
HUB3="$(printf '%s\n' "$OUT3" | grep "hub:" || true)"
RT3="$(printf '%s\n' "$OUT3" | grep "runtime:" || true)"
MD3="$(printf '%s\n' "$OUT3" | grep "model:" || true)"
printf '%s' "$HUB3" | grep -Fq "http://env:9200" \
  && pass "COMMHUB_URL env overrides project" || fail "env hub: $HUB3"
printf '%s' "$RT3" | grep -Fq "claude-agent-sdk" \
  && pass "RUNTIME env overrides config" || fail "env runtime: $RT3"
printf '%s' "$MD3" | grep -Fq "env-model" \
  && pass "MODEL env overrides config" || fail "env model: $MD3"
echo ""

# 4. CLI overrides env
echo "4. CLI overrides env..."
OUT4="$(COMMHUB_URL=http://env:9200 RUNTIME=codex-sdk MODEL=env-model run_probe_node "hub:" agent-node --alias cfg-cli --config "$CFG" --hub http://cli:9200 --runtime claude-agent-sdk --model cli-model)"
HUB4="$(printf '%s\n' "$OUT4" | grep "hub:" || true)"
RT4="$(printf '%s\n' "$OUT4" | grep "runtime:" || true)"
MD4="$(printf '%s\n' "$OUT4" | grep "model:" || true)"
printf '%s' "$HUB4" | grep -Fq "http://cli:9200" \
  && pass "CLI --hub overrides env" || fail "cli hub: $HUB4"
printf '%s' "$RT4" | grep -Fq "claude-agent-sdk" \
  && pass "CLI --runtime overrides env" || fail "cli runtime: $RT4"
printf '%s' "$MD4" | grep -Fq "cli-model" \
  && pass "CLI --model overrides env" || fail "cli model: $MD4"
echo ""

# 5. Token security priority (wire-verified via loopback auth recorder):
#    node config (ntok_) > global config > COMMHUB_TOKEN env
echo "5. Token security priority (wire-verified)..."
wait_probe_auth() {
  for _ in $(seq 1 30); do
    [[ -s "$PROBE_AUTH_LOG" ]] && break
    sleep 0.1
  done
}

# 5a. Node config token wins over global AND over COMMHUB_TOKEN env
: > "$PROBE_AUTH_LOG"
write_private_json "$HOME/.anet/config.json" "{\"hub\":\"${PROBE_BASE}\",\"token\":\"ntok_global_tok\"}"
write_private_json "$CFG" "{\"node_id\":\"n_cfgtest01\",\"node_name\":\"cfg-test\",\"runtime\":\"codex-sdk\",\"hub\":\"${PROBE_BASE}\",\"token\":\"ntok_proj_tok\"}"
OUT5A="$(COMMHUB_TOKEN=utok_env_hijack run_probe_node "hub:" agent-node --alias cfg-tk --config "$CFG")"
wait_probe_auth
printf '%s\n' "$OUT5A" | grep -Fq "(auth)" \
  && pass "node config token logged as (auth)" || fail "node token auth label missing: $OUT5A"
printf '%s\n' "$OUT5A" | grep -Fq "COMMHUB_TOKEN env override ignored" \
  && pass "COMMHUB_TOKEN env override warned & ignored when node token is set" || fail "expected env override warning: $OUT5A"
if grep -Fq "AUTH=Bearer ntok_proj_tok" "$PROBE_AUTH_LOG" && ! grep -Fq "utok_env_hijack" "$PROBE_AUTH_LOG"; then
  pass "wire auth: node token won over global and COMMHUB_TOKEN env"
else
  cat "$PROBE_AUTH_LOG" >&2 || true
  fail "wire auth: node token did not win"
fi

# 5b. No node token -> falls back to global token (and still beats COMMHUB_TOKEN env)
: > "$PROBE_AUTH_LOG"
write_private_json "$CFG" "{\"node_id\":\"n_cfgtest01\",\"node_name\":\"cfg-test\",\"runtime\":\"codex-sdk\",\"hub\":\"${PROBE_BASE}\"}"
OUT5B="$(COMMHUB_TOKEN=utok_env_fallback run_probe_node "hub:" agent-node --alias cfg-tkfb --config "$CFG")"
wait_probe_auth
if printf '%s\n' "$OUT5B" | grep -Fq "(auth)" && grep -Fq "AUTH=Bearer ntok_global_tok" "$PROBE_AUTH_LOG"; then
  pass "wire auth: global token fallback used when node token absent"
else
  cat "$PROBE_AUTH_LOG" >&2 || true
  fail "wire auth: global token fallback failed"
fi

# 5c. Neither node nor global token -> falls back to COMMHUB_TOKEN env
: > "$PROBE_AUTH_LOG"
write_private_json "$HOME/.anet/config.json" "{\"hub\":\"${PROBE_BASE}\"}"
OUT5C="$(COMMHUB_TOKEN=ntok_env_tok run_probe_node "hub:" agent-node --alias cfg-tkenv --config "$CFG")"
wait_probe_auth
if printf '%s\n' "$OUT5C" | grep -Fq "(auth)" && grep -Fq "AUTH=Bearer ntok_env_tok" "$PROBE_AUTH_LOG"; then
  pass "wire auth: COMMHUB_TOKEN env fallback used when node and global tokens absent"
else
  cat "$PROBE_AUTH_LOG" >&2 || true
  fail "wire auth: COMMHUB_TOKEN env fallback failed"
fi
echo ""

# 6. Alias priority and #203 alias mismatch guard
echo "6. Alias priority and #203 mismatch guard..."
OUT6A="$(COMMHUB_ALIAS=env-alias run_probe_node "alias:" agent-node --alias cli-alias --config "$CFG")"
printf '%s\n' "$OUT6A" | grep -Fq "cli-alias" \
  && pass "CLI --alias overrides COMMHUB_ALIAS env" || fail "alias priority: $OUT6A"

CFG_MISMATCH="$WORK/project/.anet/nodes/cfg-test/mismatch.json"
write_private_json "$CFG_MISMATCH" "{\"alias\":\"cfg-pinned\",\"node_id\":\"n_cfgtest01\",\"node_name\":\"cfg-pinned\",\"hub\":\"${PROBE_BASE}\"}"
set +e
OUT6B="$(timeout 4 agent-node --alias wrong-alias --config "$CFG_MISMATCH" 2>&1)"
RC6B=$?
set -e
if [[ "$RC6B" -eq 2 ]] && printf '%s\n' "$OUT6B" | grep -Fq "#203 alias mismatch"; then
  pass "#203 alias mismatch fails closed (rc=2)"
else
  printf 'rc=%s out=%s\n' "$RC6B" "$OUT6B" >&2
  fail "#203 alias mismatch did not fail closed"
fi
echo ""

# 7. Defaults (strictly asserts no-auth — zero fake green)
echo "7. Default values..."
write_private_json "$HOME/.anet/config.json" '{}'
cd "$WORK/def"
write_private_json "$WORK/def/.anet/nodes/def-test/config.json" '{"alias":"def-test","node_id":"n_00000000","node_name":"def-test"}'
OUT7="$(run_probe_node "hub:" agent-node --alias def-test)"
printf '%s\n' "$OUT7" | grep -Eq "runtime:.*claude" \
  && pass "default runtime = claude (claude-agent-sdk)" || fail "default runtime: $OUT7"
printf '%s\n' "$OUT7" | grep -Fq "http://127.0.0.1:9200" \
  && pass "default hub = http://127.0.0.1:9200" || fail "default hub: $OUT7"
printf '%s\n' "$OUT7" | grep -Fq "(no auth!)" \
  && pass "default auth strictly reports (no auth!)" || fail "default auth did not report (no auth!): $OUT7"
echo ""

# 8. anet node create token isolation (strict — zero fake green)
echo "8. anet node create token isolation..."
cd "$WORK/project"
write_private_json "$HOME/.anet/config.json" "{\"hub\":\"${BASE}\",\"token\":\"should-not-copy\"}"
set +e
OUT8A="$(anet node create inherit-bad --runtime codex-sdk </dev/null 2>&1)"
RC8A=$?
set -e
if [[ "$RC8A" -ne 0 && ! -f "$WORK/project/.anet/nodes/inherit-bad/config.json" ]]; then
  pass "anet node create refuses fake/unauthenticated global token (rc=$RC8A, no file created)"
else
  printf 'rc=%s out=%s\n' "$RC8A" "$OUT8A" >&2
  fail "anet node create did not refuse fake global token"
fi

REG8="$(curl -fsS -X POST "$BASE/api/auth/register" -H 'Content-Type: application/json' \
  -d '{"username":"cfgowner","password":"cfgpassword123"}')"
UTOK8="$(printf '%s' "$REG8" | jq -r '.token // empty')"
NET8="$(printf '%s' "$REG8" | jq -r '.network_id // empty')"
anet login --hub "$BASE" --username cfgowner --password cfgpassword123 </dev/null >/dev/null
anet network use "$NET8" </dev/null >/dev/null
anet node create inherit-ok --runtime codex-sdk --model gpt-5.4 </dev/null >/dev/null
INHERIT_CFG="$WORK/project/.anet/nodes/inherit-ok/config.json"
INHERIT_TOK="$(jq -r '.token // empty' "$INHERIT_CFG")"
INHERIT_MODE="$(stat -c %a "$INHERIT_CFG")"
if [[ "$INHERIT_TOK" == ntok_* && "$INHERIT_TOK" != "$UTOK8" && "$INHERIT_MODE" == "600" ]]; then
  pass "anet node create mints distinct ntok_ (0600) instead of copying global utok_"
else
  printf 'mode=%s tok_prefix=%s\n' "$INHERIT_MODE" "${INHERIT_TOK:0:8}" >&2
  fail "anet node create token isolation failed"
fi
echo ""

# 9. Live Mutation 1: reversing hub priority (project > CLI/env) turns Section 4 red
echo "9. Live mutation 1: reversing hub priority in agent-node/src/cli.ts..."
MUT1_ROOT="$WORK/mut1"
mkdir -p "$MUT1_ROOT"
ln -s /app/contracts "$MUT1_ROOT/contracts"
ln -s /app/server "$MUT1_ROOT/server"
cp -a /app/agent-node "$MUT1_ROOT/agent-node"
sed -i 's#const COMMHUB_URL = opts\.url || opts\.hub || process\.env\.COMMHUB_URL || fileConfig\.hub || "http://127\.0\.0\.1:9200";#const COMMHUB_URL = fileConfig.hub || process.env.COMMHUB_URL || opts.url || opts.hub || "http://127.0.0.1:9200";#' "$MUT1_ROOT/agent-node/src/cli.ts"
if cmp -s /app/agent-node/src/cli.ts "$MUT1_ROOT/agent-node/src/cli.ts"; then
  fail "mutation 1: COMMHUB_URL priority anchor did not match"
else
  write_private_json "$CFG" '{"node_id":"n_cfgtest01","node_name":"cfg-test","runtime":"codex-sdk","hub":"http://proj:9200"}'
  MUT1_OUT="$(COMMHUB_URL=http://env:9200 run_probe_node "hub:" bun run "$MUT1_ROOT/agent-node/src/cli.ts" --alias cfg-mut1 --config "$CFG" --hub http://cli:9200)"
  MUT1_HUB="$(printf '%s\n' "$MUT1_OUT" | grep "hub:" || true)"
  if printf '%s' "$MUT1_HUB" | grep -Fq "http://cli:9200"; then
    fail "mutation 1: reversed hub priority still selected cli:9200"
  elif printf '%s' "$MUT1_HUB" | grep -Fq "http://proj:9200"; then
    pass "mutation 1: reversing hub priority lets project override CLI (turns CLI priority assertion red)"
  else
    printf '%s\n' "$MUT1_OUT" >&2
    fail "mutation 1: unexpected output ($MUT1_HUB)"
  fi
fi
echo ""

# 10. Live Mutation 2: letting COMMHUB_TOKEN env override node config token turns Section 5a red
echo "10. Live mutation 2: breaking node-token precedence in agent-node/src/cli.ts..."
MUT2_ROOT="$WORK/mut2"
mkdir -p "$MUT2_ROOT"
ln -s /app/contracts "$MUT2_ROOT/contracts"
ln -s /app/server "$MUT2_ROOT/server"
cp -a /app/agent-node "$MUT2_ROOT/agent-node"
sed -i 's#let AUTH_TOKEN = fileConfig\.token || globalConfig\.token || process\.env\.COMMHUB_TOKEN || "";#let AUTH_TOKEN = process.env.COMMHUB_TOKEN || globalConfig.token || fileConfig.token || "";#' "$MUT2_ROOT/agent-node/src/cli.ts"
if cmp -s /app/agent-node/src/cli.ts "$MUT2_ROOT/agent-node/src/cli.ts"; then
  fail "mutation 2: AUTH_TOKEN priority anchor did not match"
else
  : > "$PROBE_AUTH_LOG"
  write_private_json "$HOME/.anet/config.json" "{\"hub\":\"${PROBE_BASE}\",\"token\":\"ntok_global_tok\"}"
  write_private_json "$CFG" "{\"node_id\":\"n_cfgtest01\",\"node_name\":\"cfg-test\",\"runtime\":\"codex-sdk\",\"hub\":\"${PROBE_BASE}\",\"token\":\"ntok_proj_tok\"}"
  COMMHUB_TOKEN=utok_env_hijack run_probe_node "hub:" bun run "$MUT2_ROOT/agent-node/src/cli.ts" --alias cfg-mut2 --config "$CFG" >/dev/null
  wait_probe_auth
  if grep -Fq "AUTH=Bearer utok_env_hijack" "$PROBE_AUTH_LOG"; then
    pass "mutation 2: restoring env-first token priority leaks utok_env_hijack on wire (turns token security assertion red)"
  else
    cat "$PROBE_AUTH_LOG" >&2 || true
    fail "mutation 2: env token hijack was not observed on wire"
  fi
fi
echo ""

echo "========================================="
echo "  Results: $PASS passed, $FAIL failed"
echo "========================================="
[[ $FAIL -eq 0 ]]
