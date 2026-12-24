#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
source "$here/../lib/safe-rm.sh"
unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_@}" GH_TOKEN GITHUB_TOKEN DATABASE_URL SAFE_RM_ALLOW_PREFIXES
umask 077
work=$(mktemp -d /tmp/test313.XXXXXXXX)
ARTIFACT_DIR="$work/artifacts"
cleanup() {
  local rc=$?
  safe_rm_rf "$work" || { if (( rc == 0 )); then rc=1; fi; }
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cd "$work"
mkdir tests "$ARTIFACT_DIR" bin
cp /app/tests/{docker-e2e-networks.sh,docker-config-priority.sh} tests/
# Only the copies are mutated. Keep dependencies in the read-only image.
ln -s /app/contracts contracts
for pkg in server agent-network agent-node; do
  mkdir "$pkg"
  cp -R /app/"$pkg"/{src,package.json} "$pkg/"
  ln -s "/app/$pkg/node_modules" "$pkg/node_modules"
done
cp -R /app/agent-network/bin agent-network/
for cmd in anet agent-node; do
  if [[ "$cmd" == anet ]]; then entry=agent-network/bin/cli.ts; else entry=agent-node/src/cli.ts; fi
  printf '#!/bin/sh\nexec bun "%s/%s" "$@"\n' "$work" "$entry" >"bin/$cmd"
  chmod 700 "bin/$cmd"
done

# Both fixtures own 9200. Require an actual bind between cases, including reds.
port_free() {
  python3 - <<'PY'
import socket
with socket.socket() as s:
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(("127.0.0.1", 9200))
    s.listen()
PY
}

run_case() {
  local suite=$1 name=$2
  shift 2
  local dir="$work/$name" log="$ARTIFACT_DIR/$name.log" rc=0 script floor
  case "$suite" in
    networks) script=docker-e2e-networks.sh; floor=28 ;;
    config) script=docker-config-priority.sh; floor=16 ;;
    *) exit 2 ;;
  esac
  mkdir -p "$dir"/{home,tmp,uploads}
  port_free
  (cd "$dir" && exec env -i PATH="$case_path" HOME="$dir/home" TMPDIR="$dir/tmp" \
    NODE_ENV=test HOST=127.0.0.1 PORT=9200 COMMHUB_DB="$dir/hub.db" \
    COMMHUB_UPLOADS_DIR="$dir/uploads" TEST313_SERVER_DIR="$work/server" \
    timeout -k 5 120 bash "$work/tests/$script" </dev/null) >"$log" 2>&1 || rc=$?
  port_free
  test -s "$dir/hub.db" || { echo "FAIL: $name missing isolated database"; exit 1; }
  # Check the return code, every failure and the trailer against the observed
  # assertions. Crashes, timeouts, truncated output and unrelated reds all fail.
  python3 - "$name" "$log" "$rc" "$floor" "$@" <<'PY'
from pathlib import Path
import re, sys
name, path, rc, floor, *expected = sys.argv[1:]
log = Path(path).read_text()
passed = len(re.findall(r"^  ✅ ", log, re.M))
failed = re.findall(r"^  ❌ (.*)$", log, re.M)
results = re.findall(r"^  Results: (\d+) passed, (\d+) failed$", log, re.M)
if name == "drop-login-bootstrap":
    complete = not results and not passed
else:
    complete = results == [(str(passed), str(len(failed)))] and passed + len(failed) >= int(floor)
if not complete or failed != expected or int(rc) != int(bool(expected)):
    stages = re.findall(r"^(\d+)\. ", log, re.M)
    print(f"FAIL: {name} rc={rc} passed={passed} failed={len(failed)} results={results} stages={stages}")
    for error in failed:
        print(" -", error.split(": ")[0][:80])
    sys.exit(1)
if expected:
    print(f"WITNESSED-RED: {name} rc={rc} ({', '.join(failed)})")
else:
    print(f"PASS {name}: {passed} passed, 0 failed, port released")
PY
}

# A no-op or ambiguous edit cannot be credited as a witnessed failure.
changed() {
  local path=$1 removed=$2 added=$3 rc=0
  diff "/app/$path" "$path" >"$work/diff" || rc=$?
  if [[ $rc != 1 || $(grep -c '^< ' "$work/diff") != "$removed" || $(grep -c '^> ' "$work/diff") != "$added" ]]; then
    echo "FAIL: wrong change count for $path" >&2
    exit 1
  fi
}

restore() {
  cp "/app/$1" "$1"
  cmp "/app/$1" "$1"
}

networks=tests/docker-e2e-networks.sh
config=tests/docker-config-priority.sh
server=server/src/tools.ts
node=agent-node/src/cli.ts
cli=agent-network/bin/cli.ts
case_path=/usr/local/bin:/usr/bin:/bin

# Retain the historical single-case controls as well as the full default run.
no_registration() {
  sed -i '/^register_agent agent-a /d' tests/docker-e2e-networks.sh
  sed -i '/^register_agent agent-b /d' tests/docker-e2e-networks.sh
  changed "$networks" 2 0
  run_case networks drop-node-registration "send_task alpha rejected" "send_task beta rejected" \
    "alpha task missing" "beta task missing"
  restore "$networks"
}

no_login() {
  sed -i '/^anet login .*test313-login\.log"$/d' tests/docker-config-priority.sh
  changed "$config" 1 0
  run_case config drop-login-bootstrap "login bootstrap missing"
  restore "$config"
}

case "${TEST313_CASE:-all}:${TEST313_MUTATION:-none}:${TEST313_EXPECT:-green}" in
  all:none:green) ;;
  networks:none:green|config:none:green)
    run_case "$TEST313_CASE" "$TEST313_CASE"
    echo "RESULT: PASS"; exit 0 ;;
  networks:drop-node-registration:red) no_registration; echo "RESULT: WITNESSED RED"; exit 0 ;;
  config:drop-login-bootstrap:red) no_login; echo "RESULT: WITNESSED RED"; exit 0 ;;
  *) echo "FAIL: invalid test313 case, mutation or expectation"; exit 2 ;;
esac

run_case networks networks
run_case config config
no_registration
no_login

# Test the actual Hub guards. Each broken guard must fail its own assertion.
sed -i 's/^      if (userIdentity && !userIdentity\.ok) {$/      if (false) {/' server/src/tools.ts
changed "$server" 1 1
run_case networks sender-identity "spoofed sender was not rejected"
restore "$server"
sed -i 's/^        if (sendDenied) return sendDenied;$/        if (false) return sendDenied;/' server/src/tools.ts
changed "$server" 1 1
run_case networks network-permission "cross-network send was not rejected"
restore "$server"
run_case networks networks-restored

# Replay the same config fixture against the source CLIs before and after
# the one-line mutations. The first config case above used both Node builds.
case_path="$work/bin:$case_path"
run_case config config-source
sed -i 's/^const COMMHUB_URL = opts\.url || opts\.hub || process\.env\.COMMHUB_URL ||/const COMMHUB_URL = process.env.COMMHUB_URL || opts.url || opts.hub ||/' agent-node/src/cli.ts
changed "$node" 1 1
run_case config cli-priority "CLI --hub overrides env"
restore "$node"
sed -i 's/^let AUTH_TOKEN = fileConfig\.token || globalConfig\.token || process\.env\.COMMHUB_TOKEN ||/let AUTH_TOKEN = process.env.COMMHUB_TOKEN || fileConfig.token || globalConfig.token ||/' agent-node/src/cli.ts
changed "$node" 1 1
run_case config token-priority "project token used" "token fallback to global"
restore "$node"
sed -i 's/^  profile\.token = nodeTokenRes\.token;/  profile.token = gc.token;/' agent-network/bin/cli.ts
changed "$cli" 1 1
run_case config token-scope "node config did not store a distinct scoped token"
restore "$cli"
run_case config config-restored

echo "RESULT: PASS (networks + config, 7/7 mutations, restored green)"
