#!/usr/bin/env bash
# Codex task start and FIFO deadlines (#6482, Refs #1532).
set -euo pipefail

unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_GITHUB_@}" GH_TOKEN GITHUB_TOKEN
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
cd "$here/../../agent-node"

sources=(src/runtime/codex-app-server/runtime.ts src/runtime/codex-app-server-bridge.ts src/cli.ts)
dirty=0
restore_sources() {
  local file failed=0
  for file in "${sources[@]}"; do
    cp "$work/backup/${file##*/}" "$file" || failed=1
  done
  (( failed == 0 )) || return 1
  dirty=0
}

cleanup() {
  local rc=$? failed=0
  if (( dirty )); then restore_sources || failed=1; fi
  rm -rf -- "$work" || failed=1
  if (( rc == 0 )); then rc=$failed; fi
  exit "$rc"
}
work=$(mktemp -d "${TMPDIR:-/tmp}/test587.XXXXXXXX")
trap cleanup EXIT
export HOME="$work/home" TMPDIR="$work/tmp" NO_COLOR=1
mkdir "$HOME" "$TMPDIR" "$work/backup"

run_tests() {
  bun test \
    ./src/runtime/codex-app-server-bridge.test.ts \
    ./src/runtime/codex-app-server/runtime.test.ts \
    ./src/runtime/codex-app-server/session-manager.test.ts
}

if ! run_tests >"$work/normal.log" 2>&1; then
  cat "$work/normal.log"
  echo "RESULT: FAIL normal"
  exit 1
fi
cat "$work/normal.log"
total=$(awk '/^Ran [0-9]+ tests across 3 files\./ {print $2}' "$work/normal.log")
if [[ ! "$total" =~ ^[1-9][0-9]*$ ]] || ! grep -Eq "^[[:space:]]*$total pass$" "$work/normal.log"; then
  echo "RESULT: FAIL incomplete baseline"
  exit 1
fi
cp "${sources[@]}" "$work/backup/"

# Require a completed run and the intended failing test for each mutation.
red=0
witness() {
  local name=$1 expected=$2 rc=0 log="$work/$1.log" failure
  dirty=1
  if ! bun "$here/mutate.ts" "$name"; then
    echo "RESULT: FAIL mutation-anchor $name"
    exit 1
  fi
  run_tests >"$log" 2>&1 || rc=$?
  restore_sources
  failure=$(awk -v test="$expected" '/^\(fail\) / && index($0, test) {print; exit}' "$log")
  if [[ $rc -ne 1 || -z "$failure" ]] || ! grep -Fq "Ran $total tests across 3 files." "$log"; then
    cat "$log"
    echo "RESULT: FAIL expected red for $name (rc=$rc, test=$expected)"
    exit 1
  fi
  red=$((red + 1))
  echo "WITNESSED-RED: $name (rc=$rc)"
  echo "$failure"
  tail -n 5 "$log"
}

witness timer_at_submission "queued wait does not consume the model-response timeout budget"
witness ignore_started_event "another task starting cannot arm this task's timeout"
witness wrong_task_arms_timer "another task starting cannot arm this task's timeout"
witness omit_bridge_started_event "submitTask queues the second task and drains it after turn/completed"
witness omit_steer_started_event "uses exact turn/steer contract and maps the human turn final answer"
witness omit_queue_deadline "a never-started FIFO task has its own finite, distinct queue deadline"
witness queue_timeout_does_not_cancel "a never-started FIFO task has its own finite, distinct queue deadline"
witness ignore_post_deadline_requeue "a failed start or steer requeued after the queue deadline cannot leave a ghost row"
witness ignore_post_deadline_steer_requeue "a failed start or steer requeued after the queue deadline cannot leave a ghost row"
witness cancel_queue_noop "cancelQueuedTask removes only the named FIFO row before it can execute"
witness failure_returned_as_success "the production Codex inbox path is wired through the shared holder"
[[ $red -eq 11 ]] || { echo "RESULT: FAIL mutation denominator mismatch ($red/11)"; exit 1; }

if ! bun run build >"$work/build.log" 2>&1; then
  cat "$work/build.log"
  echo "RESULT: FAIL build"
  exit 1
fi
echo "BUILD: PASS"
echo "mutation_red=$red/11"
echo "RESULT: PASS"
