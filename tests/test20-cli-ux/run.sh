#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
source "$here/../lib/safe-rm.sh"
umask 077
unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_@}" GH_TOKEN GITHUB_TOKEN DATABASE_URL SAFE_RM_ALLOW_PREFIXES
work=$(mktemp -d /tmp/test20.XXXXXXXX)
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
  (cd "$dir" && exec env -i PATH="$PATH" HOME="$dir/home" TMPDIR="$dir/tmp" python3 -I -B "$here/cli_lifecycle.py")
}

run_case positive >positive.log 2>&1 || { cat positive.log; exit 1; }
cat positive.log
[[ $(grep -c '^PASS ' positive.log) == 18 ]]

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

sed -i 's/^        if (gc\.network_id === net\.network_id) { gc\.network_name = newName; saveGlobal(gc); }$/        if (gc.network_id === net.network_id) { gc.network_name = name; saveGlobal(gc); }/' agent-network/bin/cli.ts
witness rename agent-network/bin/cli.ts 9 "stale local name after rename"
sed -i 's/^    if (!role) return { ok: false, error: "not a member of this network" };$/    if (role) return { ok: false, error: "not a member of this network" };/' server/src/auth.ts
witness membership server/src/auth.ts 10 "/api/auth/tokens wrong ok flag"
sed -i 's/^  const result = db\.run("DELETE FROM api_tokens WHERE token_id = ?1 AND user_id = ?2",/  const result = db.run("UPDATE api_tokens SET name = name WHERE token_id = ?1 AND user_id = ?2",/' server/src/auth.ts
witness revoke server/src/auth.ts 12 "/api/auth/me expected HTTP 401, got 200"
sed -i 's/^    const keep = opts\.keepCliTokens === true;$/    const keep = false;/' server/src/auth.ts
witness rotation server/src/auth.ts 13 "retained script credential expected HTTP 200, got 401"
sed -i 's/^      body: JSON\.stringify({ network_id: targetNetworkId, node_name: id, node_id: profile\.node_id }),$/      body: JSON.stringify({ network_id: targetNetworkId, node_name: id + "-other", node_id: profile.node_id }),/' agent-network/bin/cli.ts
witness node-binding agent-network/bin/cli.ts 14 "Hub alias differs from local node"

run_case restored >restored.log 2>&1 || { cat restored.log; exit 1; }
cmp positive.log restored.log
echo "RESULT: PASS (18 cases, 5/5 mutations, restored green)"
