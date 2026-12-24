#!/usr/bin/env bash
# Codex App-Server clientId rebind, phantom terminal refusal & 19-mutation gate (#6482, Refs #1532)
set -euo pipefail

unset COMMHUB_URL COMMHUB_TOKEN COMMHUB_NODE_ID COMMHUB_NETWORK_ID COMMHUB_ALIAS COMMHUB_AUTH_TOKEN ANET_HUB_URL

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${APP_ROOT:-/workspace}"
NODE="$ROOT/agent-node"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/test588-clientid-rebind.XXXXXX")"
HOME="$WORK/home"
mkdir -p "$HOME"
chmod 700 "$HOME"
export HOME

RUNTIME_FILE="$NODE/src/runtime/codex-app-server/runtime.ts"
BRIDGE_FILE="$NODE/src/runtime/codex-app-server-bridge.ts"
CLI_FILE="$NODE/src/cli.ts"
BACKUP_DIR="$WORK/backups"
mkdir -p "$BACKUP_DIR"
HAS_BACKUP=0

restore_sources() {
  if [[ "$HAS_BACKUP" -eq 1 ]]; then
    [[ -f "$BACKUP_DIR/runtime.ts" ]] && cp "$BACKUP_DIR/runtime.ts" "$RUNTIME_FILE" 2>/dev/null || true
    [[ -f "$BACKUP_DIR/bridge.ts" ]] && cp "$BACKUP_DIR/bridge.ts" "$BRIDGE_FILE" 2>/dev/null || true
    [[ -f "$BACKUP_DIR/cli.ts" ]] && cp "$BACKUP_DIR/cli.ts" "$CLI_FILE" 2>/dev/null || true
    HAS_BACKUP=0
  fi
}

cleanup() {
  local rc=$?
  restore_sources
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT

sh "$SCRIPT_DIR/../lib/verify-l1-source.sh" \
  "$SCRIPT_DIR/run.sh" \
  "${SOURCE_COMMIT:-}" \
  "${RUNSH_BLOB:-}" || exit 1

cd "$NODE"
normal="$WORK/normal.log"
if ! bun test \
  ./src/runtime/codex-app-server-bridge.test.ts \
  ./src/runtime/codex-app-server/runtime.test.ts \
  ./src/runtime/codex-app-server/session-manager.test.ts >"$normal" 2>&1; then
  cat "$normal"
  echo "RESULT: FAIL normal"
  exit 1
fi
cat "$normal"

MUTATIONS=0
for mutation_name in \
  no_client_index ignore_user_client_rebind ignore_history_client_rebind keep_stale_response_mapping \
  trust_phantom_terminal overwrite_actual_with_response \
  timer_at_submission ignore_started_event identity_defer_unbounded wrong_task_arms_timer \
  omit_bridge_started_event omit_steer_started_event omit_queue_deadline omit_left_fifo_response_fallback \
  queue_timeout_does_not_cancel ignore_post_deadline_requeue \
  ignore_post_deadline_steer_requeue cancel_queue_noop failure_returned_as_success; do
  cp "$RUNTIME_FILE" "$BACKUP_DIR/runtime.ts"
  cp "$BRIDGE_FILE" "$BACKUP_DIR/bridge.ts"
  cp "$CLI_FILE" "$BACKUP_DIR/cli.ts"
  HAS_BACKUP=1

  if ! bun "$ROOT/tests/test588-codex-turn-clientid-rebind/mutate.ts" "$mutation_name"; then
    restore_sources
    echo "RESULT: FAIL mutation-anchor $mutation_name" >&2
    exit 1
  fi

  mutation_log="$WORK/mutation-${mutation_name}.log"
  set +e
  bun test \
    ./src/runtime/codex-app-server-bridge.test.ts \
    ./src/runtime/codex-app-server/runtime.test.ts \
    ./src/runtime/codex-app-server/session-manager.test.ts >"$mutation_log" 2>&1
  mut_rc=$?
  set -e

  restore_sources

  if [[ "$mut_rc" -eq 0 ]]; then
    cat "$mutation_log" >&2
    echo "RESULT: FAIL mutation-survived $mutation_name" >&2
    exit 1
  fi
  MUTATIONS=$((MUTATIONS + 1))
  echo "WITNESSED-RED: $mutation_name (rc=$mut_rc)"
  tail -n 6 "$mutation_log"
done

if [[ "$MUTATIONS" -ne 19 ]]; then
  echo "RESULT: FAIL mutation denominator mismatch ($MUTATIONS/19)" >&2
  exit 1
fi

build_log="$WORK/build.log"
if ! bun run build >"$build_log" 2>&1; then
  cat "$build_log" >&2
  echo "RESULT: FAIL build" >&2
  exit 1
fi
echo "BUILD: PASS"
echo "mutation_red=$MUTATIONS/19"
echo "RESULT: PASS"
