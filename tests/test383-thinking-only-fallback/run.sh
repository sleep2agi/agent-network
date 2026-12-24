#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
source "$here/../lib/safe-rm.sh"
umask 077
unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_@}" "${!ANTHROPIC_@}" "${!CLAUDE_@}" GH_TOKEN GITHUB_TOKEN DATABASE_URL SAFE_RM_ALLOW_PREFIXES
work=$(mktemp -d /tmp/test383.XXXXXXXX)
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
ln -s /workspace/server server
mkdir agent-node
cp -R /workspace/agent-node/{src,package.json} agent-node/
ln -s /workspace/agent-node/node_modules agent-node/node_modules
cp "$here/harness.ts" agent-node/

run_case() {
  local dir="$work/$1"
  mkdir -p "$dir"/{home,tmp,uploads} || return 2
  (cd "$dir" && exec env -i PATH="$PATH" HOME="$dir/home" TMPDIR="$dir/tmp" python3 -I -B "$here/driver.py")
}

run_case positive >positive.log 2>&1 || { cat positive.log; exit 1; }
cat positive.log
[[ $(grep -c '^PASS ' positive.log) == 15 ]]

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

sed -i 's/^  return formatClassificationForLog(c, context);$/  return formatClassificationForUser(c, context);/' agent-node/src/runtime/classify-result.ts
witness legacy agent-node/src/runtime/classify-result.ts 1 "legacy error prefix missing"
sed -i 's/^              && cls\.code === "empty_result_after_success"$/              \&\& cls.code === "upstream_silent_reject"/' agent-node/src/cli.ts
witness trigger agent-node/src/cli.ts 4 "missing single plain-text follow-up"
sed -i 's/^                  resume: claudeSessionId,$/                  resume: undefined,/' agent-node/src/cli.ts
witness session agent-node/src/cli.ts 5 "follow-up lost original session or question"
sed -i 's/^                inner = rescuedText;$/                inner = "wrong answer";/' agent-node/src/cli.ts
witness reply agent-node/src/cli.ts 9 "rescued text changed"
sed -i 's/^      return "抱歉，本轮暂时没能给出答复，请再问我一次。";$/      return "console.anthropic.com";/' agent-node/src/runtime/classify-result.ts
witness fallback agent-node/src/runtime/classify-result.ts 11 "unsafe empty-recovery fallback"
sed -i 's/^              && process\.env\.ANET_DISABLE_383_REPROMPT !== "1";$/              \&\& process.env.ANET_DISABLE_383_REPROMPT !== "0";/' agent-node/src/cli.ts
witness opt-out agent-node/src/cli.ts 12 "opt-out triggered recovery"

run_case restored >restored.log 2>&1 || { cat restored.log; exit 1; }
cmp positive.log restored.log
echo "RESULT: PASS (15 cases, 6/6 mutations, restored green)"
