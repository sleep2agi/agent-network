#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
[[ -f /.dockerenv ]] || { echo 'FAIL: run this suite in Docker' >&2; exit 1; }

unset SAFE_RM_ALLOW_PREFIXES
source "$here/../lib/safe-rm.sh"
umask 077

root=$(mktemp -d /tmp/test21.XXXXXXXX)
cleanup() {
  local rc=$?
  safe_rm_rf "$root" || { if (( rc == 0 )); then rc=1; fi; }
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cd "$root"
ln -s /workspace/contracts contracts
ln -s /workspace/server server

mkdir -p agent-network
cp -R /workspace/agent-network/{bin,src,package.json,tsconfig.json} agent-network/
ln -s /workspace/agent-network/node_modules agent-network/node_modules

clean=(
  env -i
  PATH=/usr/local/bin:/usr/bin:/bin
  LANG=C.UTF-8
  TERM=xterm-256color
  TEST21_ROOT="$root"
)

echo "Bun $(bun --version), Node $(node -v)"
echo "OFFLINE real Hub, quickstart migration, hub start/SIGINT and #513 hub-switch suite"

run_case() {
  local work="$root/$1"
  mkdir -p "$work"
  "${clean[@]}" bash "$here/ux.sh" "$work" full
}

run_case positive >positive.log 2>&1 || { cat positive.log >&2; exit 1; }
[[ $(grep -c '^PASS ' positive.log) == 18 ]] || { echo 'FAIL: expected 18 positive quickstart/hub UX checks' >&2; cat positive.log >&2; exit 1; }
grep '^PASS ' positive.log

"${clean[@]}" bash "$here/mutations.sh" >mutations.log 2>&1 || { cat mutations.log >&2; exit 1; }
[[ $(grep -c '^WITNESSED-RED: ' mutations.log) == 3 ]] || { echo 'FAIL: expected 3 live red mutation witnesses' >&2; cat mutations.log >&2; exit 1; }
grep '^WITNESSED-RED: ' mutations.log

run_case restored >restored.log 2>&1 || { cat restored.log >&2; exit 1; }
cmp positive.log restored.log

echo 'RESULT: PASS (18 checks, 3/3 mutations, restored green)'
