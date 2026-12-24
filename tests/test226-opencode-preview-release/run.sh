#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
unset SAFE_RM_ALLOW_PREFIXES
source "$here/../lib/safe-rm.sh"
umask 077
work=$(mktemp -d /tmp/test226.XXXXXXXX)
cleanup() {
  local rc=$?
  safe_rm_rf "$work" || { if (( rc == 0 )); then rc=1; fi; }
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

clean=(env -i PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 OPENCODE_VERSION_UNDER_TEST="$OPENCODE_VERSION_UNDER_TEST")
mkdir "$work/probe"
probe=("${clean[@]}" HOME="$work/probe" TMPDIR="$work/probe")
version=$("${probe[@]}" opencode --version)
[[ "$version" == "$OPENCODE_VERSION_UNDER_TEST" ]] || { echo "FAIL: wrong release pin"; exit 1; }
"${probe[@]}" opencode acp --help >"$work/help" 2>&1
grep -Fxq 'opencode acp' "$work/help"
echo "OpenCode $version, Bun $(bun --version), Node $(node -v), ACP help OK"

# Explicit online matrix entry. A failed upstream turn MUST NOT fall back
# to the local provider, or a loopback result count as a release transcript.
if [[ $# == 1 && $1 == --live ]]; then
  "${probe[@]}" REPORT="${REPORT:-/report/report-test226.txt}" OPENCODE_FREE_MODEL="${OPENCODE_FREE_MODEL:-}" \
    bash "$here/live.sh"
  exit 0
fi
[[ $# == 0 ]] || { echo "usage: run.sh [--live]" >&2; exit 2; }
if [[ -n "${OPENCODE_FREE_MODEL:-}" || -n "${REPORT:-}" || -d /report ]]; then
  echo "FAIL: use --live for a release report or free-model selection" >&2
  exit 2
fi
echo "OFFLINE real opencode acp, loopback model only"

cd "$work"
ln -s /workspace/contracts contracts
ln -s /workspace/server server
mkdir -p agent-node
cp -R /workspace/agent-node/{src,package.json} agent-node/
ln -s /workspace/agent-node/node_modules agent-node/node_modules
cp "$here"/{harness,model}.ts .

run_case() {
  local dir="$work/$1" rc=0
  mkdir "$dir" || return 2
  "${clean[@]}" HOME="$dir" TMPDIR="$dir" \
    timeout -k 5s 240s bun --no-install "$work/harness.ts" || rc=$?
  safe_rm_rf "$dir" || return 2
  return "$rc"
}

run_case positive >positive.log 2>&1 || { grep -E '^(ERROR|FAIL):' positive.log; exit 1; }
grep '^PASS ' positive.log
[[ $(grep -c '^PASS ' positive.log) == 13 ]]

# Each mutant must pass the exact same prefix, then fail the intended assertion.
# No-op edits, multi-hit anchors, crashes and unrelated failures do not qualify.
witness() {
  local name=$1 src=$2 count=$3 expected=$4 rc=0 log="$1.log"
  diff "/workspace/$src" "$src" >change.diff || rc=$?
  if [[ $rc != 1 || $(grep -c '^< ' change.diff) != 1 || $(grep -c '^> ' change.diff) != 1 ]]; then
    echo "FAIL: $name did not mutate exactly one line" >&2
    exit 1
  fi
  head -n "$count" positive.log >expected.log
  echo "FAIL: $expected" >>expected.log
  rc=0
  run_case "$name" >"$log" 2>&1 || rc=$?
  cp "/workspace/$src" "$src"
  cmp "/workspace/$src" "$src"
  if [[ $rc != 1 ]] || ! cmp -s expected.log "$log"; then
    echo "FAIL: unexpected $name result (rc=$rc)" >&2
    grep -E '^(ERROR|FAIL):' "$log" >&2 || true
    exit 1
  fi
  echo "WITNESSED-RED: $name - $expected"
}

sed -i 's/return isAcceptedOpencodeVersionFor("v1", version);/return true;/' agent-node/src/runtime/opencode-acp/binary.ts
witness pin agent-node/src/runtime/opencode-acp/binary.ts 0 "unsupported pin rejected before spawn"
sed -i 's/\.\.\.(typeof parsed\.model === "string" ? { model: parsed\.model } : {}),/...{},/' agent-node/src/runtime/opencode-acp/child-env.ts
witness selector agent-node/src/runtime/opencode-acp/child-env.ts 2 "safe selector and isolation"
sed -i 's/if (launchCleaned) return true;/return true;/' agent-node/src/runtime/opencode-acp/runtime.ts
witness cleanup agent-node/src/runtime/opencode-acp/runtime.ts 3 "safe launch cleanup"
sed -i 's/if (opts\.onSession) await opts\.onSession(sessionId);/if (opts.onSession) await opts.onSession("ses_stale");/' agent-node/src/runtime/opencode-acp/runtime.ts
witness session agent-node/src/runtime/opencode-acp/runtime.ts 5 "session/new persisted"
sed -i 's/opts\.onConsumed?\.();/void opts.onConsumed;/' agent-node/src/runtime/opencode-acp/runtime.ts
witness consumption agent-node/src/runtime/opencode-acp/runtime.ts 7 "submitted then consumed once"
sed -i 's/state\.chunks++;/state.chunks = 0;/' agent-node/src/runtime/opencode-acp/events.ts
witness chunks agent-node/src/runtime/opencode-acp/events.ts 8 "live message chunks"
sed -i 's/state\.replyText += content\.text;/state.replyText += "stale";/' agent-node/src/runtime/opencode-acp/events.ts
witness reply agent-node/src/runtime/opencode-acp/events.ts 9 "exact nonempty reply"
sed -i 's/state\.lastStopReason = stopReason;/state.lastStopReason = "cancelled";/' agent-node/src/runtime/opencode-acp/events.ts
witness stop agent-node/src/runtime/opencode-acp/events.ts 10 "terminal end_turn"
sed -i 's/if (opts\.onExit) {/if (false) {/' agent-node/src/runtime/opencode-acp/runtime.ts
witness exit agent-node/src/runtime/opencode-acp/runtime.ts 11 "one exit and no orphan"

run_case restored >restored.log 2>&1 || { grep -E '^(ERROR|FAIL):' restored.log; exit 1; }
cmp positive.log restored.log
echo "OVERALL: PASS"
echo "RESULT: PASS (13 checks, 9/9 mutations, restored green)"
