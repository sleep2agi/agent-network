#!/usr/bin/env bash
set -euo pipefail

unset COMMHUB_URL COMMHUB_TOKEN COMMHUB_NODE_ID COMMHUB_NETWORK_ID COMMHUB_ALIAS COMMHUB_AUTH_TOKEN ANET_HUB_URL

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${APP_ROOT:-/workspace}"
NODE="$ROOT/agent-node"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/test520-evidence.XXXXXX")"
HOME="$WORK/home"
ARTIFACT_DIR="${TEST520_ARTIFACT_DIR:-$WORK/artifacts}"
mkdir -p "$HOME" "$ARTIFACT_DIR"
chmod 700 "$HOME"
export HOME

ACTIVE_MUT_FILE=""
ACTIVE_MUT_BACKUP=""

cleanup() {
  local rc=$?
  if [[ -n "$ACTIVE_MUT_FILE" && -n "$ACTIVE_MUT_BACKUP" && -f "$ACTIVE_MUT_BACKUP" ]]; then
    cp "$ACTIVE_MUT_BACKUP" "$ACTIVE_MUT_FILE" 2>/dev/null || true
  fi
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT

sh "$SCRIPT_DIR/../lib/verify-l1-source.sh" \
  "$SCRIPT_DIR/run.sh" \
  "${SOURCE_COMMIT:-}" \
  "${RUNSH_BLOB:-}" || exit 1

REPORT="$ARTIFACT_DIR/report-test520-task-runtime-evidence.txt"
exec > >(tee "$REPORT") 2>&1

echo "layer=agent-node exact runtime evidence"

cd "$NODE"
bun run build

bun test \
  src/task-runtime-evidence.test.ts \
  src/runtime/codex-app-server/runtime.test.ts \
  src/runtime/codex-app-server-bridge.test.ts \
  src/runtime/grok-build-acp/runtime.test.ts \
  src/runtime/grok-build-cli.test.ts \
  src/runtime/opencode-acp/runtime.test.ts \
  src/runtime/opencode-copresence/runtime.test.ts \
  src/runtime/opencode-copresence/inbox-wiring.test.ts

# The full Grok copresence file owns process-wide project locks. Run the new
# evidence case alone so unrelated lifetime fixtures cannot create a false red.
bun test src/runtime/grok-copresence/runtime.test.ts \
  --test-name-pattern 'reports exact submission'

MUTATIONS=0
expect_mutation_red() {
  local name=$1 file=$2 before=$3 after=$4 test_file=$5 pattern=${6:-}
  local backup
  backup="$(mktemp "$WORK/backup.XXXXXX")"
  cp "$file" "$backup"
  ACTIVE_MUT_FILE="$file"
  ACTIVE_MUT_BACKUP="$backup"
  bun "$ROOT/tests/test520-task-runtime-evidence/mutate.mjs" \
    "$file" "$before" "$after"
  if cmp -s "$file" "$backup"; then
    echo "MUTATION INVALID byte-identical: $name" >&2
    cp "$backup" "$file"
    ACTIVE_MUT_FILE=""
    ACTIVE_MUT_BACKUP=""
    rm -f "$backup"
    exit 1
  fi
  set +e
  if [[ -n "$pattern" ]]; then
    bun test "$test_file" --test-name-pattern "$pattern" >"$WORK/mutation.log" 2>&1
  else
    bun test "$test_file" >"$WORK/mutation.log" 2>&1
  fi
  local rc=$?
  set -e
  cp "$backup" "$file"
  ACTIVE_MUT_FILE=""
  ACTIVE_MUT_BACKUP=""
  rm -f "$backup"
  if [[ $rc -eq 0 ]]; then
    echo "MUTATION SURVIVED: $name" >&2
    cat "$WORK/mutation.log" >&2
    exit 1
  fi
  MUTATIONS=$((MUTATIONS + 1))
  echo "MUTATION RED: $name rc=$rc"
}

expect_mutation_red \
  logical-task-id \
  src/task-runtime-evidence.ts \
  'return message.task_id;' \
  'return String(message.id);' \
  src/task-runtime-evidence.test.ts \
  'retry/reassign task rows'

expect_mutation_red \
  reporter-dispatch \
  src/task-runtime-evidence.ts \
  'attempted.add(level);' \
  'return;' \
  src/task-runtime-evidence.test.ts \
  'submission and many runtime events'

expect_mutation_red \
  reporter-context-forwarding \
  src/task-runtime-evidence.ts \
  'const pending = opts.report(level, opts.taskId, context).catch' \
  'const pending = opts.report(level, opts.taskId).catch' \
  src/task-runtime-evidence.test.ts \
  'forwards one exact runtime context'

expect_mutation_red \
  codex-runtime-context \
  src/cli.ts \
  'const threadId = session.bridge.getThreadId();' \
  'const threadId = "";' \
  src/task-runtime-evidence.test.ts \
  'codex app-server reports its exact thread'

expect_mutation_red \
  codex-appserver-consumed \
  src/runtime/codex-app-server/runtime.ts \
  'opts.onConsumed?.(ev);' \
  'void ev;' \
  src/runtime/codex-app-server/runtime.test.ts \
  'exact runtime submission'

expect_mutation_red \
  grok-copresence-consumed \
  src/runtime/grok-copresence/runtime.ts \
  'pending.onConsumed?.();' \
  'void pending;' \
  src/runtime/grok-copresence/runtime.test.ts \
  'reports exact submission'

expect_mutation_red \
  opencode-acp-consumed \
  src/runtime/opencode-acp/runtime.ts \
  'opts.onConsumed?.();' \
  'void opts;' \
  src/runtime/opencode-acp/runtime.test.ts \
  'reports submission before exact'

expect_mutation_red \
  grok-acp-consumed \
  src/runtime/grok-build-acp/runtime.ts \
  'opts.onConsumed?.();' \
  'void opts;' \
  src/runtime/grok-build-acp/runtime.test.ts

expect_mutation_red \
  grok-cli-consumed \
  src/runtime/grok-build-cli.ts \
  'opts.onConsumed?.();' \
  'void opts;' \
  src/runtime/grok-build-cli.test.ts \
  'reports spawn submission'

expect_mutation_red \
  opencode-copresence-consumed \
  src/runtime/opencode-copresence/runtime.ts \
  'evidence?.onConsumed?.();' \
  'void evidence;' \
  src/runtime/opencode-copresence/runtime.test.ts \
  'one authenticated loopback session'

expect_mutation_red \
  claude-sdk-consumed \
  src/cli.ts \
  $'for await (const message of messages) {\n            evidence?.consumed();' \
  $'for await (const message of messages) {\n            void evidence;' \
  src/task-runtime-evidence.test.ts \
  'SDK and direct-stdio boundaries'

expect_mutation_red \
  codex-sdk-consumed \
  src/cli.ts \
  $'for await (const ev of events) {\n          evidence?.consumed();' \
  $'for await (const ev of events) {\n          void evidence;' \
  src/task-runtime-evidence.test.ts \
  'SDK and direct-stdio boundaries'

expect_mutation_red \
  codex-stdio-submitted \
  src/cli.ts \
  $'evidence?.submitted();\n        log(`[codex-stdio]' \
  $'void evidence;\n        log(`[codex-stdio]' \
  src/task-runtime-evidence.test.ts \
  'SDK and direct-stdio boundaries'

if [[ $MUTATIONS -ne 13 ]]; then
  echo "mutation denominator mismatch: $MUTATIONS/13" >&2
  exit 1
fi

echo "mutation_red=$MUTATIONS/13"
echo "RESULT: PASS"
