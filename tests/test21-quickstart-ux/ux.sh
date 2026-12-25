#!/usr/bin/env bash
set -euo pipefail

WORK="${1:?work dir required}"
MODE="${2:-full}"
ROOT="${TEST21_ROOT:?TEST21_ROOT required}"

PASS=0
FAIL=0
HUB1_PID=""
HUB2_PID=""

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
  if [[ -n "${PORT1:-}" ]] && command -v anet >/dev/null 2>&1; then
    anet hub stop --port "$PORT1" >/dev/null 2>&1 || true
  fi
  for pid in "${HUB1_PID:-}" "${HUB2_PID:-}"; do
    if [[ -n "$pid" ]]; then
      kill -INT "$pid" 2>/dev/null || true
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
  exit "$rc"
}
trap cleanup EXIT

mkdir -p "$WORK/home" "$WORK/tmp" "$WORK/project" "$WORK/hub1" "$WORK/hub2" "$WORK/shim-bin" "$WORK/no-bunx-bin"
export HOME="$WORK/home"
export TMPDIR="$WORK/tmp"

BUN_BIN="$(command -v bun)"
ANET_BIN="$(command -v anet)"

# Offline bunx shim for `anet hub start`: verifies the exact `--bun @sleep2agi/commhub-server@<ver>`
# invocation contract, then execs the real repo server/src/index.ts with isolated DB & uploads.
cat >"$WORK/shim-bin/bunx" <<EOF
#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" != "--bun" || "\${2:-}" != @sleep2agi/commhub-server@* ]]; then
  echo "unexpected bunx args: \$*" >&2
  exit 97
fi
printf '%s\n%s\n' "\$1" "\$2" >"${WORK}/bunx-capture.txt"
cd "${ROOT}/server"
export COMMHUB_DB="${WORK}/hub1/commhub.db"
export COMMHUB_UPLOADS_DIR="${WORK}/hub1/uploads"
export COMMHUB_SERVER=1
exec "${BUN_BIN}" run "${ROOT}/server/bin/commhub.ts"
EOF
chmod 755 "$WORK/shim-bin/bunx"

# Directory with bun + anet + standard utils, deliberately WITHOUT bunx (for #766 preflight check)
ln -sf "$BUN_BIN" "$WORK/no-bunx-bin/bun"
ln -sf "$ANET_BIN" "$WORK/no-bunx-bin/anet"

# ── Targeted probe M1: removed `anet quickstart` must exit non-zero with #45 guidance ──
if [[ "$MODE" == "probe_m1" ]]; then
  set +e
  QS_OUT=$(cd "$WORK/project" && anet quickstart --username qs1 --password UxPass21!Strong --agent qs-agent </dev/null 2>&1)
  QS_RC=$?
  set -e
  if [[ "$QS_RC" -ne 0 ]] && \
     printf '%s\n' "$QS_OUT" | grep -q "anet quickstart" && \
     printf '%s\n' "$QS_OUT" | grep -q "anet hub start" && \
     printf '%s\n' "$QS_OUT" | grep -q "anet register"; then
    pass "Q1 removed anet quickstart exits non-zero with #45 migration guidance"
    exit 0
  else
    fail "Q1 removed anet quickstart did not exit non-zero with migration guidance"
    exit 1
  fi
fi

# ── Targeted probe M2: #766 bunx preflight when bun exists but bunx is missing ──
if [[ "$MODE" == "probe_m2" ]]; then
  UNUSED_PORT=$(alloc_port)
  set +e
  NOBUNX_OUT=$(PATH="$WORK/no-bunx-bin:/usr/bin:/bin" timeout 5 anet hub start --port "$UNUSED_PORT" </dev/null 2>&1)
  NOBUNX_RC=$?
  set -e
  if [[ "$NOBUNX_RC" -ne 0 ]] && \
     printf '%s\n' "$NOBUNX_OUT" | grep -q "找到了 bun,但没有 bunx" && \
     ! printf '%s\n' "$NOBUNX_OUT" | grep -q "ENOENT"; then
    pass "Q4 anet hub start without bunx fails cleanly with #766 guidance"
    exit 0
  else
    fail "Q4 missing-bunx preflight guidance did not trigger"
    exit 1
  fi
fi

# ── Targeted probe M3: #513 hub-switch revokes Hub 1 token and clears local credentials ──
if [[ "$MODE" == "probe_m3" ]]; then
  P1=$(alloc_port)
  P2=$(alloc_port)
  B1="http://127.0.0.1:${P1}"
  B2="http://127.0.0.1:${P2}"
  (cd "$ROOT/server" && HOST=127.0.0.1 PORT="$P1" COMMHUB_DB="$WORK/hub1/commhub.db" COMMHUB_UPLOADS_DIR="$WORK/hub1/uploads" COMMHUB_SERVER=1 "$BUN_BIN" run src/index.ts >"$WORK/hub1.log" 2>&1) &
  HUB1_PID=$!
  (cd "$ROOT/server" && HOST=127.0.0.1 PORT="$P2" COMMHUB_DB="$WORK/hub2/commhub.db" COMMHUB_UPLOADS_DIR="$WORK/hub2/uploads" COMMHUB_SERVER=1 "$BUN_BIN" run src/index.ts >"$WORK/hub2.log" 2>&1) &
  HUB2_PID=$!
  for url in "$B1" "$B2"; do
    for _ in $(seq 1 120); do curl -sf --max-time 2 "$url/health" | grep -q '"ok":true' && break; sleep 0.15; done
  done
  (cd "$WORK/project" && anet register --hub "$B1" --username m3user --password UxPass21!Strong </dev/null >"$WORK/m3-reg.log" 2>&1)
  OLD_TOK=$(json_get "data.get('token','')" <"$HOME/.anet/config.json")
  SW_OUT=$(cd "$WORK/project" && anet init --hub "$B2" </dev/null 2>&1)
  NEW_HUB=$(json_get "data.get('hub','')" <"$HOME/.anet/config.json")
  NEW_TOK=$(json_get "data.get('token','')" <"$HOME/.anet/config.json")
  OLD_ME_CODE=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${OLD_TOK}" "$B1/api/auth/me")
  if [[ "$NEW_HUB" == "$B2" && -z "$NEW_TOK" && "$OLD_ME_CODE" == "401" ]] && \
     printf '%s\n' "$SW_OUT" | grep -q "Old hub's login removed"; then
    pass "Q14/Q15 #513 hub switch drops local credentials and revokes old hub token"
    exit 0
  else
    fail "Q14/Q15 #513 hub switch failed to drop or revoke old credentials (new_tok=${NEW_TOK:+present} old_me=${OLD_ME_CODE})"
    exit 1
  fi
fi

# ── Full offline E2E suite ──
PORT1=$(alloc_port)
PORT2=$(alloc_port)
UNUSED_PORT=$(alloc_port)
BASE1="http://127.0.0.1:${PORT1}"
BASE2="http://127.0.0.1:${PORT2}"
PW="UxPass21!Strong"

# Q1: removed `anet quickstart` exits non-zero with #45 migration guidance
set +e
QS_OUT=$(cd "$WORK/project" && anet quickstart --username qs1 --password "$PW" --agent qs-agent </dev/null 2>&1)
QS_RC=$?
set -e
if [[ "$QS_RC" -ne 0 ]] && \
   printf '%s\n' "$QS_OUT" | grep -q "anet quickstart" && \
   printf '%s\n' "$QS_OUT" | grep -q "anet hub start" && \
   printf '%s\n' "$QS_OUT" | grep -q "anet register" && \
   printf '%s\n' "$QS_OUT" | grep -q "anet node create"; then
  pass "Q1 removed anet quickstart exits non-zero with #45 migration guidance"
else
  printf '%s\n' "$QS_OUT" >&2
  fail "Q1 removed anet quickstart did not exit non-zero with migration guidance"
fi

# Q2: `anet hub start --port PORT1` launches real CommHub Server via offline bunx shim and passes /health
HUB1_LOG="$WORK/hub1-start.log"
(
  export PATH="$WORK/shim-bin:$PATH"
  exec anet hub start --port "$PORT1" </dev/null >"$HUB1_LOG" 2>&1
) &
HUB1_PID=$!
disown "$HUB1_PID" 2>/dev/null || true

HUB1_OK=0
for _ in $(seq 1 120); do
  if curl -sf --max-time 2 "$BASE1/health" | grep -q '"ok":true' && [[ -f "$WORK/bunx-capture.txt" ]]; then
    HUB1_OK=1
    break
  fi
  kill -0 "$HUB1_PID" 2>/dev/null || break
  sleep 0.2
done
if [[ "$HUB1_OK" -eq 1 ]] && grep -q '^--bun$' "$WORK/bunx-capture.txt" && grep -q '^@sleep2agi/commhub-server@' "$WORK/bunx-capture.txt"; then
  pass "Q2 anet hub start launches real Hub on loopback and passes /health"
else
  cat "$HUB1_LOG" >&2 || true
  fail "Q2 anet hub start failed to boot healthy Hub"
  exit 1
fi

# Q3: running `anet hub start` again on the same port detects already-running server cleanly
ALREADY_OUT=$(PATH="$WORK/shim-bin:$PATH" timeout 8 anet hub start --port "$PORT1" </dev/null 2>&1 || true)
if printf '%s\n' "$ALREADY_OUT" | grep -q "CommHub Server already running on ${BASE1}"; then
  pass "Q3 second anet hub start detects already-running Hub cleanly"
else
  printf '%s\n' "$ALREADY_OUT" >&2
  fail "Q3 second anet hub start did not report already running"
fi

# Q4: #766 bunx preflight when bun exists on PATH but bunx does not
set +e
NOBUNX_OUT=$(PATH="$WORK/no-bunx-bin:/usr/bin:/bin" timeout 5 anet hub start --port "$UNUSED_PORT" </dev/null 2>&1)
NOBUNX_RC=$?
set -e
if [[ "$NOBUNX_RC" -ne 0 ]] && \
   printf '%s\n' "$NOBUNX_OUT" | grep -q "找到了 bun,但没有 bunx" && \
   ! printf '%s\n' "$NOBUNX_OUT" | grep -q "ENOENT"; then
  pass "Q4 anet hub start without bunx fails cleanly with #766 guidance"
else
  printf '%s\n' "$NOBUNX_OUT" >&2
  fail "Q4 missing-bunx preflight guidance did not trigger"
fi

# Q5: `anet init --hub BASE1` connects to Hub 1 and saves hub URL
INIT1_OUT=$(cd "$WORK/project" && anet init --hub "$BASE1" </dev/null 2>&1)
CFG_HUB1=$(json_get "data.get('hub','')" <"$HOME/.anet/config.json")
if printf '%s\n' "$INIT1_OUT" | grep -q "Saved to" && [[ "$CFG_HUB1" == "$BASE1" ]]; then
  pass "Q5 anet init --hub connects to Hub 1 and persists config"
else
  printf '%s\n' "$INIT1_OUT" >&2
  fail "Q5 anet init --hub failed to save hub URL"
fi

# Q6: `anet register` writes hub, utok_, net_ to ~/.anet/config.json
REG1_OUT=$(cd "$WORK/project" && anet register --username qs1 --password "$PW" </dev/null 2>&1)
CFG_HUB=$(json_get "data.get('hub','')" <"$HOME/.anet/config.json")
CFG_TOK1=$(json_get "data.get('token','')" <"$HOME/.anet/config.json")
CFG_NET=$(json_get "data.get('network_id','')" <"$HOME/.anet/config.json")
if [[ "$CFG_HUB" == "$BASE1" && "$CFG_TOK1" == utok_* && "$CFG_NET" == net_* ]]; then
  pass "Q6 anet register writes hub, utok_ and net_ into ~/.anet/config.json"
else
  printf '%s\n' "$REG1_OUT" >&2
  fail "Q6 anet register config missing hub/utok_/net_"
  exit 1
fi

# Q7: `anet whoami` shows logged-in user qs1 and Hub 1
WHOAMI1_OUT=$(cd "$WORK/project" && anet whoami </dev/null 2>&1)
if printf '%s\n' "$WHOAMI1_OUT" | grep -q "User: qs1" && printf '%s\n' "$WHOAMI1_OUT" | grep -q "Hub:  ${BASE1}"; then
  pass "Q7 anet whoami displays qs1 and Hub 1"
else
  printf '%s\n' "$WHOAMI1_OUT" >&2
  fail "Q7 anet whoami missing qs1 or Hub 1"
fi

# Q8: `anet network ls` displays personal default network (qs1, owner, net_id prefix, current)
NETLS_OUT=$(cd "$WORK/project" && anet network ls </dev/null 2>&1)
NET_PREFIX="${CFG_NET:0:12}"
if printf '%s\n' "$NETLS_OUT" | grep -q "qs1" && \
   printf '%s\n' "$NETLS_OUT" | grep -q "(owner)" && \
   printf '%s\n' "$NETLS_OUT" | grep -Fq "$NET_PREFIX" && \
   printf '%s\n' "$NETLS_OUT" | grep -q "current"; then
  pass "Q8 anet network ls displays default personal network as owner and current"
else
  printf '%s\n' "$NETLS_OUT" >&2
  fail "Q8 anet network ls missing qs1 owner/current network"
fi

# Q9: `anet status` connects to Hub 1 from another invocation
STATUS_OUT=$(cd "$WORK/project" && anet status </dev/null 2>&1)
if printf '%s\n' "$STATUS_OUT" | grep -q "CommHub: ${BASE1}"; then
  pass "Q9 anet status connects to local Hub 1"
else
  printf '%s\n' "$STATUS_OUT" >&2
  fail "Q9 anet status did not show CommHub: ${BASE1}"
fi

# Q10: `anet node create qs-agent` creates isolated node config with real ntok_
CREATE1_OUT=$(cd "$WORK/project" && anet node create qs-agent --runtime claude-agent-sdk </dev/null 2>&1)
QS_NODE_CFG="$WORK/project/.anet/nodes/qs-agent/config.json"
QS_NODE_TOK=""
if [[ -f "$QS_NODE_CFG" ]]; then
  QS_NODE_TOK=$(json_get "data.get('token','')" <"$QS_NODE_CFG")
fi
if [[ -f "$QS_NODE_CFG" && "$QS_NODE_TOK" == ntok_* ]]; then
  pass "Q10 anet node create qs-agent mints real ntok_ config"
else
  printf '%s\n' "$CREATE1_OUT" >&2
  fail "Q10 anet node create qs-agent did not mint ntok_ config"
fi

# Q11: `anet doctor` verifies Hub reachable and reports zero ❌ errors
DOCTOR_OUT=$(cd "$WORK/project" && anet doctor </dev/null 2>&1 || true)
if printf '%s\n' "$DOCTOR_OUT" | grep -q "anet doctor" && ! printf '%s\n' "$DOCTOR_OUT" | grep -q "❌"; then
  pass "Q11 anet doctor passes with zero fatal errors after V3 bootstrap"
else
  printf '%s\n' "$DOCTOR_OUT" >&2
  fail "Q11 anet doctor reported fatal ❌ error"
fi

# Q12: duplicate `anet register` fails cleanly; `anet login` succeeds with fresh utok_
set +e
DUP_REG_OUT=$(cd "$WORK/project" && anet register --username qs1 --password "$PW" </dev/null 2>&1)
DUP_REG_RC=$?
set -e
LOGIN1_OUT=$(cd "$WORK/project" && anet login --username qs1 --password "$PW" </dev/null 2>&1)
CFG_TOK_LOGIN=$(json_get "data.get('token','')" <"$HOME/.anet/config.json")
if [[ "$DUP_REG_RC" -ne 0 && "$CFG_TOK_LOGIN" == utok_* ]]; then
  pass "Q12 duplicate register rejected non-zero and anet login issues fresh utok_"
else
  printf 'DUP_REG(%s): %s\nLOGIN: %s\n' "$DUP_REG_RC" "$DUP_REG_OUT" "$LOGIN1_OUT" >&2
  fail "Q12 duplicate register or re-login behavior unexpected"
fi

# Q13: duplicate `anet create qs-agent` exits non-zero with `already exists`
set +e
DUP_CREATE_OUT=$(cd "$WORK/project" && anet create qs-agent --runtime codex-sdk </dev/null 2>&1)
DUP_CREATE_RC=$?
set -e
if [[ "$DUP_CREATE_RC" -ne 0 ]] && printf '%s\n' "$DUP_CREATE_OUT" | grep -q "already exists"; then
  pass "Q13 duplicate anet create qs-agent rejected with already exists"
else
  printf '%s\n' "$DUP_CREATE_OUT" >&2
  fail "Q13 duplicate node create was not rejected cleanly"
fi

# Start second independent Hub 2 on PORT2 for #513 hub-switch tests
(
  cd "$ROOT/server"
  HOST=127.0.0.1 PORT="$PORT2" COMMHUB_DB="$WORK/hub2/commhub.db" COMMHUB_UPLOADS_DIR="$WORK/hub2/uploads" COMMHUB_SERVER=1 \
    "$BUN_BIN" run src/index.ts >"$WORK/hub2.log" 2>&1
) &
HUB2_PID=$!
HUB2_OK=0
for _ in $(seq 1 120); do
  if curl -sf --max-time 2 "$BASE2/health" | grep -q '"ok":true'; then
    HUB2_OK=1
    break
  fi
  kill -0 "$HUB2_PID" 2>/dev/null || break
  sleep 0.15
done
[[ "$HUB2_OK" -eq 1 ]] || { cat "$WORK/hub2.log" >&2 || true; fail "setup Hub 2 failed"; exit 1; }

# Q14: #513 `anet init --hub BASE2` switches hub, notifies user, and drops Hub 1 local credentials
SWAP_OUT=$(cd "$WORK/project" && anet init --hub "$BASE2" </dev/null 2>&1)
SWAPPED_HUB=$(json_get "data.get('hub','')" <"$HOME/.anet/config.json")
SWAPPED_TOK=$(json_get "data.get('token','')" <"$HOME/.anet/config.json")
SWAPPED_NET=$(json_get "data.get('network_id','')" <"$HOME/.anet/config.json")
if printf '%s\n' "$SWAP_OUT" | grep -q "Hub changes from" && \
   printf '%s\n' "$SWAP_OUT" | grep -q "Old hub's login removed" && \
   printf '%s\n' "$SWAP_OUT" | grep -q "Saved to" && \
   [[ "$SWAPPED_HUB" == "$BASE2" && -z "$SWAPPED_TOK" && -z "$SWAPPED_NET" ]]; then
  pass "Q14 #513 anet init hub switch updates hub and drops old credentials"
else
  printf '%s\n' "$SWAP_OUT" >&2
  fail "Q14 #513 hub switch did not drop old credentials cleanly"
fi

# Q15: #513 old Hub 1 token is revoked on Hub 1 (HTTP 401 on /api/auth/me)
OLD_ME_CODE=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${CFG_TOK_LOGIN}" "$BASE1/api/auth/me")
if [[ "$OLD_ME_CODE" == "401" ]]; then
  pass "Q15 #513 old Hub 1 token is revoked server-side (401)"
else
  fail "Q15 old Hub 1 token still accepted after hub switch (HTTP ${OLD_ME_CODE})"
fi

# Q16: post-switch `anet whoami` fails closed until user logs into Hub 2
set +e
POST_SWAP_WHOAMI=$(cd "$WORK/project" && anet whoami </dev/null 2>&1)
POST_SWAP_RC=$?
set -e
if [[ "$POST_SWAP_RC" -ne 0 ]] && printf '%s\n' "$POST_SWAP_WHOAMI" | grep -q "Not logged in. Run: anet login"; then
  pass "Q16 post-switch anet whoami fails closed before Hub 2 login"
else
  printf '%s\n' "$POST_SWAP_WHOAMI" >&2
  fail "Q16 post-switch whoami did not fail closed"
fi

# Q17: `anet hub stop --port PORT1` verifies commhub-server cmdline, stops Hub 1 cleanly and /health fails
HUB_STOP_OUT=$(cd "$WORK/project" && anet hub stop --port "$PORT1" </dev/null 2>&1 || true)
HUB1_DEAD=0
for _ in $(seq 1 60); do
  if ! curl -sf --max-time 1 "$BASE1/health" >/dev/null 2>&1; then
    HUB1_DEAD=1
    break
  fi
  sleep 0.15
done
if [[ "$HUB1_DEAD" -eq 1 ]]; then
  HUB1_PID=""
  pass "Q17 anet hub stop cleanly stops Hub 1 and /health becomes unreachable"
else
  printf '%s\n' "$HUB_STOP_OUT" >&2
  fail "Q17 Hub 1 remained reachable after anet hub stop"
fi

# Q18: Hub 2 registers independent user cleanly with zero cross-hub leakage
REG2_OUT=$(cd "$WORK/project" && anet register --username qs2 --password "$PW" </dev/null 2>&1)
WHOAMI2_OUT=$(cd "$WORK/project" && anet whoami </dev/null 2>&1)
TOK2=$(json_get "data.get('token','')" <"$HOME/.anet/config.json")
if [[ "$TOK2" == utok_* ]] && \
   printf '%s\n' "$WHOAMI2_OUT" | grep -q "User: qs2" && \
   printf '%s\n' "$WHOAMI2_OUT" | grep -q "Hub:  ${BASE2}" && \
   ! printf '%s\n' "$WHOAMI2_OUT" | grep -q "User: qs1"; then
  pass "Q18 Hub 2 independent registration and whoami succeed with zero Hub 1 leakage"
else
  printf 'REG2: %s\nWHOAMI2: %s\n' "$REG2_OUT" "$WHOAMI2_OUT" >&2
  fail "Q18 Hub 2 independent lifecycle failed"
fi

if [[ "$FAIL" -ne 0 ]]; then
  echo "ERROR: ${FAIL} check(s) failed (${PASS} passed)"
  exit 1
fi
