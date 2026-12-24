#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
source "$here/../lib/safe-rm.sh"
umask 077
unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_@}" "${!OPENCODE_@}" GH_TOKEN GITHUB_TOKEN DATABASE_URL SAFE_RM_ALLOW_PREFIXES
work=$(mktemp -d /tmp/test-acp.XXXXXXXX)
cleanup() {
  local rc=$?
  safe_rm_rf "$work" || { if (( rc == 0 )); then rc=1; fi; }
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Only disposable copies are mutated. The mock package stays in the image.
cd "$work"
ln -s /workspace/contracts contracts
ln -s /workspace/server server
mkdir -p agent-node tests/acp
cp -R /workspace/agent-node/src agent-node/
cp "$here/harness.ts" tests/acp/

run_case() {
  local dir="$work/$1"
  mkdir -p "$dir"/{home,tmp} || return 2
  (cd "$dir" && exec env -i PATH="$PATH" HOME="$dir/home" TMPDIR="$dir/tmp" \
    timeout -k 3s 60s bun --no-install "$work/tests/acp/harness.ts")
}

run_case positive >positive.log 2>&1 || { cat positive.log; exit 1; }
cat positive.log
[[ $(grep -c '^PASS ' positive.log) == 18 ]]

# A kill must replace the expected PASS line with its FAIL and stop there.
# A no-op, unrelated assertion failure, timeout or crash is not a witness.
witness() {
  local name=$1 src=$2 expected=$3 rc=0 log="$1.log" line
  local original="/workspace/$src"
  diff "$original" "$src" >change.diff || rc=$?
  if [[ $rc != 1 || $(grep -c '^< ' change.diff) != 1 || $(grep -c '^> ' change.diff) != 1 ]]; then
    echo "FAIL: $name did not mutate exactly one line" >&2
    exit 1
  fi
  line=$(grep -nFx "PASS $expected" positive.log | cut -d: -f1)
  head -n "$((line-1))" positive.log >expected.log
  echo "FAIL: $expected" >>expected.log
  rc=0
  run_case "$name" >"$log" 2>&1 || rc=$?
  cp "$original" "$src"
  cmp "$original" "$src"
  if [[ $rc != 1 ]] || ! cmp -s expected.log "$log"; then
    echo "FAIL: unexpected $name result (rc=$rc)" >&2
    cat "$log" >&2
    exit 1
  fi
  echo "WITNESSED-RED: $name - $expected"
}

sed -i 's/^      state\.replyText += content\.text;$/      state.replyText = content.text;/' agent-node/src/runtime/opencode-acp/events.ts
witness chunks agent-node/src/runtime/opencode-acp/events.ts "S-happy replyText"
sed -i 's/^  if (isThinkingOnly && !disableRescue) {$/  if (isThinkingOnly \&\& disableRescue) {/' agent-node/src/runtime/opencode-acp/runtime.ts
witness rescue agent-node/src/runtime/opencode-acp/runtime.ts "S-thinking replyText"
sed -i 's/^      state\.thoughtText += content\.text;$/      state.thoughtText = content.text;/' agent-node/src/runtime/opencode-acp/events.ts
witness thoughts agent-node/src/runtime/opencode-acp/events.ts "S-thinking thoughtText"
sed -i 's/^    if (opts\.sessionId) {$/    if (false \&\& opts.sessionId) {/' agent-node/src/runtime/opencode-acp/runtime.ts
witness load agent-node/src/runtime/opencode-acp/runtime.ts "S-load-fails lost-session warning"
sed -i 's/^        sessionId = loaded?\.sessionId ?? opts\.sessionId;$/        sessionId = undefined;/' agent-node/src/runtime/opencode-acp/runtime.ts
witness resume agent-node/src/runtime/opencode-acp/runtime.ts "S-resume existing session"
sed -i 's/^    opts\.disableThinkingOnlyRescue ?? process\.env\.ANET_DISABLE_383_REPROMPT === "1";$/    opts.disableThinkingOnlyRescue ?? false;/' agent-node/src/runtime/opencode-acp/runtime.ts
witness opt-out agent-node/src/runtime/opencode-acp/runtime.ts "S-disabled no rescue"
sed -i 's/^        await killFailedTurnChild("session\/prompt failure");$/        void 0;/' agent-node/src/runtime/opencode-acp/runtime.ts
witness teardown agent-node/src/runtime/opencode-acp/runtime.ts "S-error failed prompt discards child"

run_case restored >restored.log 2>&1 || { cat restored.log; exit 1; }
cmp positive.log restored.log
echo "RESULT: PASS (18 checks, 7/7 mutations, restored green)"
