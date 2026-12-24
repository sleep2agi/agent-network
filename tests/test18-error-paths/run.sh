#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
source "$here/../lib/safe-rm.sh"
umask 077
unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_@}" GH_TOKEN GITHUB_TOKEN DATABASE_URL SAFE_RM_ALLOW_PREFIXES
work=$(mktemp -d /tmp/test18.XXXXXXXX)
cleanup() {
  local rc=$?
  safe_rm_rf "$work" || { if (( rc == 0 )); then rc=1; fi; }
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# All edits are confined to disposable copies. Dependencies and originals stay in the image.
cd "$work"
ln -s /workspace/contracts contracts
for pkg in server agent-network; do
  mkdir "$pkg"
  cp -R /workspace/"$pkg"/{src,package.json} "$pkg/"
  ln -s "/workspace/$pkg/node_modules" "$pkg/node_modules"
done
cp -R /workspace/agent-network/bin agent-network/

run_case() {
  local dir="$work/$1"
  mkdir -p "$dir"/{home,tmp,uploads} || return 2
  (cd "$dir" && exec env -i PATH="$PATH" HOME="$dir/home" TMPDIR="$dir/tmp" python3 -I -B "$here/error_paths.py")
}

run_case positive >positive.log 2>&1 || { cat positive.log; exit 1; }
cat positive.log
[[ $(grep -c '^PASS ' positive.log) == 10 ]]

# Require one edit, the exact passing prefix, and the specific failed assertion.
# An unrelated failure, timeout, startup error or stale pin never counts as a kill.
witness() {
  local name=$1 src=$2 count=$3 expected=$4 rc=0 log="$1.log"
  local original="/workspace/$src"
  diff "$original" "$src" >change.diff || rc=$?
  if [[ $rc != 1 || $(grep -c '^< ' change.diff) != 1 || $(grep -c '^> ' change.diff) != 1 ]]; then
    echo "FAIL: $name did not mutate exactly one line" >&2
    exit 1
  fi
  rc=0
  run_case "$name" >"$log" 2>&1 || rc=$?
  cp "$original" "$src"
  cmp "$original" "$src"
  if [[ $rc != 1 || $(tail -1 "$log") != "FAIL: $expected" ]] ||
     ! diff -u <(head -n "$count" positive.log) <(head -n -1 "$log"); then
    echo "FAIL: unexpected $name result (rc=$rc)" >&2
    cat "$log" >&2
    exit 1
  fi
  echo "WITNESSED-RED: $name - $expected"
}

sed -i 's/^  if (!verify\.ok) return { ok: false, error: "invalid username or password" };$/  if (verify.ok) return { ok: false, error: "invalid username or password" };/' server/src/auth.ts
witness password server/src/auth.ts 2 "/api/auth/login expected HTTP 401, got 200"
sed -i 's/^\(    if (!res\.ok) { console\.error(.Registration failed: .*\)process\.exit(1); }$/\1return; }/' agent-network/bin/cli.ts
witness register-rc agent-network/bin/cli.ts 3 "register expected rc=1, got 0"
sed -i 's/^      if (opts2\.force !== "true") {$/      if (opts2.force === "true") {/' agent-network/bin/cli.ts
witness force agent-network/bin/cli.ts 5 "unconfirmed delete changed network"
sed -i 's/^\(      if (!res\.ok) { console\.error(.Invalid token: .*\)process\.exit(1); }$/\1return; }/' agent-network/bin/cli.ts
witness token-rc agent-network/bin/cli.ts 7 "login expected rc=1, got 0"
sed -i 's/^  if (username\.length > 50) return/  if (username.length > 260) return/' server/src/auth.ts
witness username server/src/auth.ts 9 "/api/auth/register expected HTTP 400, got 200"

run_case restored >restored.log 2>&1 || { cat restored.log; exit 1; }
cmp positive.log restored.log
echo "RESULT: PASS (10 cases, 5/5 mutations, restored green)"
