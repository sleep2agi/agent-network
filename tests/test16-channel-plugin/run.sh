#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
source "$here/../lib/safe-rm.sh"
umask 077
unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_@}" GH_TOKEN GITHUB_TOKEN DATABASE_URL SAFE_RM_ALLOW_PREFIXES
work=$(mktemp -d /tmp/test16.XXXXXXXX)
cleanup() {
  local rc=$?
  safe_rm_rf "$work" || { if (( rc == 0 )); then rc=1; fi; }
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Only mutate the private plugin copy. The image and its installed SDK stay read-only.
cd "$work"
mkdir channel
cp /workspace/channel/{commhub-channel.ts,commhub-response.ts,package.json} channel/
ln -s /workspace/channel/node_modules channel/node_modules
src=channel/commhub-channel.ts
original=/workspace/$src

run_case() {
  local dir="$work/$1"
  mkdir -p "$dir"/{home,tmp,uploads} || return 2
  (cd "$dir" && exec env -i PATH="$PATH" HOME="$dir/home" TMPDIR="$dir/tmp" python3 -I -B "$here/lifecycle.py")
}

run_case positive >positive.log 2>&1 || { cat positive.log; exit 1; }
cat positive.log
[[ $(grep -c '^PASS ' positive.log) == 11 ]]
echo "Test 16 Result: 11 passed, 0 failed"

# A crash, missing anchor, unrelated failure or timeout does not kill a mutant.
witness() {
  local name=$1 count=$2 expected=$3 rc=0 log="$1.log"
  diff "$original" "$src" >change.diff || rc=$?
  if [[ $rc != 1 || $(grep -c '^< ' change.diff) != 1 || $(grep -c '^> ' change.diff) != 1 ]]; then
    echo "FAIL: $name did not mutate exactly one line" >&2
    exit 1
  fi
  rc=0
  run_case "$name" >"$log" 2>&1 || rc=$?
  if [[ $rc != 1 || $(tail -1 "$log") != "FAIL: $expected" ]] ||
     ! diff -u <(head -n "$count" positive.log) <(head -n -1 "$log"); then
    echo "FAIL: unexpected $name result (rc=$rc)" >&2
    cat "$log" >&2
    exit 1
  fi
  cp "$original" "$src"
  cmp "$original" "$src"
  echo "WITNESSED-RED: $name - $expected"
}

sed -i 's/^    status: "idle",$/    status: "blocked",/' channel/commhub-channel.ts
witness registration 5 "step 5 expected idle, got blocked"
sed -i 's/^            content: msg\.content,$/            content: msg.content.toUpperCase(),/' channel/commhub-channel.ts
witness notification 8 "step 7 notification body mismatch"
sed -i 's/^    status: "offline",$/    status: "blocked",/' channel/commhub-channel.ts
witness shutdown 10 "step 9 expected offline, got blocked"

run_case restored >restored.log 2>&1 || { cat restored.log; exit 1; }
cmp positive.log restored.log
echo "RESULT: PASS (9 steps, 11 checks, 3/3 mutations, restored green)"
