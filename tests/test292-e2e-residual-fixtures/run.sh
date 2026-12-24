#!/usr/bin/env bash
set -euo pipefail

unset COMMHUB_URL COMMHUB_TOKEN COMMHUB_NODE_ID COMMHUB_NETWORK_ID COMMHUB_ALIAS COMMHUB_AUTH_TOKEN ANET_HUB_URL

PASS=0
FAIL=0
WORK="$(mktemp -d "${TMPDIR:-/tmp}/test292-residual.XXXXXX")"

pass() { PASS=$((PASS + 1)); echo "PASS: $*"; }
fail() { FAIL=$((FAIL + 1)); echo "FAIL: $*" >&2; }

cleanup() {
  local rc=$?
  kill "${MOCK_VENDOR_PID:-}" 2>/dev/null || true
  wait "${MOCK_VENDOR_PID:-}" 2>/dev/null || true
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT

sh /app/lib/verify-l1-source.sh \
  /app/tests/test292-e2e-residual-fixtures/run.sh \
  "${SOURCE_COMMIT:-${TEST292_RESIDUAL_SOURCE_COMMIT:-}}" \
  "${RUNSH_BLOB:-}" || exit 1

HOME="$WORK/home"
mkdir -p "$HOME"
chmod 700 "$HOME"
export HOME

# Under --network none, real upstream API hosts (api.openai.com / api.anthropic.com)
# hang in SDK retry backoff instead of returning fast 401 for the dummy
# "test-no-real-call" keys used in docker-e2e-loop-runtime.sh multi-cycle wake checks.
# Point both SDK base URLs at a loopback 401 responder so wake #1 fails fast and
# the 60s scheduler reliably proves multi-cycle wake #2 offline.
MOCK_VENDOR_PORT_FILE="$WORK/mock-vendor.port"
python3 - "$MOCK_VENDOR_PORT_FILE" <<'PY' >"$WORK/mock-vendor.log" 2>&1 &
import http.server, json, socketserver, sys

BODY = json.dumps({
    "type": "error",
    "error": {"type": "authentication_error", "message": "test-no-real-call"},
}).encode()

class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def _reply(self):
        length = int(self.headers.get("Content-Length", "0") or 0)
        if length > 0:
            self.rfile.read(length)
        self.send_response(401)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(BODY)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(BODY)
    do_GET = do_POST = do_PUT = do_DELETE = _reply
    def log_message(self, *args):
        pass

class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True

srv = Server(("127.0.0.1", 0), Handler)
with open(sys.argv[1], "w", encoding="utf-8") as fh:
    fh.write(str(srv.server_address[1]))
srv.serve_forever()
PY
MOCK_VENDOR_PID=$!
for _ in $(seq 1 30); do
  [[ -s "$MOCK_VENDOR_PORT_FILE" ]] && break
  sleep 0.1
done
MOCK_VENDOR_PORT="$(cat "$MOCK_VENDOR_PORT_FILE")"
export OPENAI_BASE_URL="http://127.0.0.1:${MOCK_VENDOR_PORT}/v1"
export ANTHROPIC_BASE_URL="http://127.0.0.1:${MOCK_VENDOR_PORT}"

# @openai/codex requires `--config openai_base_url=...` (it does not honor
# OPENAI_BASE_URL alone for the responses websocket endpoint). Wrap the real
# bundled codex binary via the official ANET_CODEX_BIN seam so multi-cycle
# codex wakes fail fast (401) under --network none without modifying product code.
REAL_CODEX_BIN="$(find /app/agent-node/node_modules /usr/local/lib/node_modules -path '*/@openai/*/codex' -type f -perm -111 2>/dev/null | head -1 || true)"
if [[ -n "$REAL_CODEX_BIN" ]]; then
  CODEX_WRAPPER="$WORK/codex-offline-wrapper.sh"
  cat >"$CODEX_WRAPPER" <<EOF
#!/usr/bin/env bash
if [[ "\${1:-}" == "exec" ]]; then
  shift
  exec "$REAL_CODEX_BIN" exec --config 'openai_base_url="${OPENAI_BASE_URL}"' "\$@"
fi
exec "$REAL_CODEX_BIN" "\$@"
EOF
  chmod 755 "$CODEX_WRAPPER"
  export ANET_CODEX_BIN="$CODEX_WRAPPER"
fi

# 🔴 2026-08-19：这里原本是 `grep -Fq "Results: <N> passed, 0 failed"` —— **逐字相等**。
#    实测后果：底层 test-networks.sh 从 26 条涨到 27 条 ⇒ 本套件判红，
#    而它的尾部明明写着 `27 passed, **0 failed**`。**给底层加一条测试 = 让这个门变红。**
#    ⇒ 改成地板：**failed 必须为 0，passed 必须 ≥ 地板**。地板只升不降。
#    （本仓既有同款写法：tests/test225-grok-preview-package-live/check-known-failures.py:25 的 PASS_FLOOR）
#
#    ⚠️ 当时四组的实测值是 27 / 12 / 47 / 21，只有 networks 与旧期望不符；
#       另外三组换地板**不是因为它们现在有问题**，是因为将来任何一条被加测试时会重演同一个红。
run_green() {
  local name=$1 script=$2 floor=$3 log="$WORK/$1.log"
  if ! timeout 420 bash "$script" >"$log" 2>&1; then
    tail -80 "$log" >&2 || true
    fail "$name: 脚本本身非零退出"
    return
  fi
  local trailer passed failed
  trailer=$(grep -E 'Results: [0-9]+ passed, [0-9]+ failed' "$log" | tail -1)
  if [[ -z "$trailer" ]]; then
    tail -80 "$log" >&2 || true
    # 🔴 取不到 trailer 绝不当成通过 —— 那是「没跑」不是「没问题」
    fail "$name: 没有找到 Results 行(取集塌了,拒绝通过)"
    return
  fi
  passed=$(sed -E 's/.*Results: ([0-9]+) passed.*/\1/' <<<"$trailer")
  failed=$(sed -E 's/.*, ([0-9]+) failed.*/\1/' <<<"$trailer")
  if [[ "$failed" -eq 0 && "$passed" -ge "$floor" ]]; then
    pass "$name: $passed passed / 0 failed (floor $floor)"
  else
    tail -80 "$log" >&2 || true
    fail "$name: $trailer (要求 failed=0 且 passed>=$floor)"
  fi
}

# Layered green: cheap isolation and install paths first, then the real
# scheduler windows. A failed prerequisite stops this exact evidence run.
run_green networks /app/test-networks.sh 27
[[ $FAIL -eq 0 ]] || exit 1
run_green npm-pack /app/test-loop-npm-pack.sh 12
[[ $FAIL -eq 0 ]] || exit 1
run_green self-mgmt /app/test-loop-self-mgmt.sh 47
[[ $FAIL -eq 0 ]] || exit 1
run_green runtime /app/test-loop-runtime.sh 21

# Witnessed-red 1: if A becomes the bootstrap admin again, its visibility is
# intentionally wider and the ordinary-user isolation assertion must fail.
# The green network script owns :9200 and kills its Hub on EXIT; wait for that
# exact listener to disappear before starting the mutated isolated Hub.
for _ in $(seq 1 30); do
  curl -fsS http://127.0.0.1:9200/health >/dev/null 2>&1 || break
  sleep 0.1
done
MUT_NETWORK="$WORK/networks-admin-a.sh"
export TEST292_MUT_NETWORK_DB="$WORK/mut-network.db"
cp /app/test-networks.sh "$MUT_NETWORK"
sed -i 's/net_bootstrap_admin/netuser_a/' "$MUT_NETWORK"
sed -i 's|(cd /app/server && exec bun run src/index.ts)|(cd /app/server \&\& exec env COMMHUB_DB="$TEST292_MUT_NETWORK_DB" bun run src/index.ts)|' "$MUT_NETWORK"
if cmp -s /app/test-networks.sh "$MUT_NETWORK"; then
  fail "mutation: bootstrap-admin anchor did not match"
elif timeout 30 bash "$MUT_NETWORK" >"$WORK/networks-admin-a.log" 2>&1; then
  fail "mutation: admin A was incorrectly accepted as an isolation fixture"
elif grep -Fq "A sees B's network!" "$WORK/networks-admin-a.log"; then
  pass "mutation: restoring admin A turns tenant isolation red"
else
  tail -40 "$WORK/networks-admin-a.log" >&2 || true
  fail "mutation: network test failed for an unrelated reason"
fi

# Witnessed-red 2-4: each loop suite must depend on the exact alias passed to
# the public CLI identity bootstrap. Replacing it with the registration alias
# leaves the expected config absent and must stop before an agent starts.
mutate_exact_alias() {
  local name=$1 source=$2 anchor=$3 replacement=$4 log="$WORK/mut-$1.log"
  local mut="$WORK/mut-$1.sh"
  cp "$source" "$mut"
  sed -i "s|$anchor|$replacement|" "$mut"
  if cmp -s "$source" "$mut"; then
    fail "mutation: $name exact-alias anchor did not match"
  elif timeout 45 bash "$mut" >"$log" 2>&1; then
    fail "mutation: $name ran without its exact node identity"
  elif grep -Eq 'No such file|not authoritative|alias_identity_mismatch|config' "$log"; then
    pass "mutation: $name exact-alias identity is load-bearing"
  else
    tail -40 "$log" >&2 || true
    fail "mutation: $name failed for an unrelated reason"
  fi
}

mutate_exact_alias runtime /app/test-loop-runtime.sh \
  'e2e_create_agent "$alias" "$runtime"' \
  'e2e_create_agent loop-test "$runtime"'
mutate_exact_alias npm-pack /app/test-loop-npm-pack.sh \
  'e2e_create_agent "$ALIAS" claude-agent-sdk' \
  'e2e_create_agent pack-test claude-agent-sdk'
mutate_exact_alias self-mgmt /app/test-loop-self-mgmt.sh \
  'e2e_create_agent "$alias" "$runtime"' \
  'e2e_create_agent m4-tester "$runtime"'

echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ $FAIL -eq 0 ]]
