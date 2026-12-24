#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
AGENT_NODE_DIR="${AGENT_NODE_DIR:-$REPO_ROOT/agent-node}"
VERIFY_SCRIPT="${VERIFY_SCRIPT:-$REPO_ROOT/tests/lib/verify-l1-source.sh}"

WORK_TMP="$(mktemp -d "${TMPDIR:-/tmp}/test575-opencode-reply-ownership.XXXXXX")"
cleanup() {
  local rc=$?
  rm -rf "$WORK_TMP"
  exit "$rc"
}
trap cleanup EXIT

HOME="$WORK_TMP/home"
mkdir -p "$HOME"
chmod 700 "$HOME"
export HOME

REPORT="${REPORT:-$WORK_TMP/report-test575.txt}"
mkdir -p "$(dirname "$REPORT")"
: >"$REPORT"
chmod 600 "$REPORT"

log() { printf '%s\n' "$*" | tee -a "$REPORT"; }
fail() { log "FAIL: $*"; exit 1; }
pass() { log "PASS: $*"; }

SOURCE_COMMIT_VAL="${SOURCE_COMMIT:-${TEST575_SOURCE_COMMIT:-}}"
RUNSH_BLOB_VAL="${RUNSH_BLOB:-}"
verify_out="$(sh "$VERIFY_SCRIPT" "$SCRIPT_DIR/run.sh" "$SOURCE_COMMIT_VAL" "$RUNSH_BLOB_VAL")" \
  || fail "L1 source/script verification failed"

log "# test575 — OpenCode shared-turn reply ownership"
log "date: $(date -Is)"
log "$verify_out"

log "[L0] isolated environment"
if [ "$REPO_ROOT" = "/workspace" ]; then
  [ ! -e /workspace/.git ] || fail "image contains repository metadata"
  [ ! -e /root/.opencode ] || fail "image contains host OpenCode state"
  [ ! -e /root/.anet ] || fail "image contains host Agent Network state"
fi
[ ! -e "$HOME/.opencode" ] || fail "isolated HOME contains OpenCode state"
[ ! -e "$HOME/.anet" ] || fail "isolated HOME contains Agent Network state"
pass "isolated environment"

log "[L1a] ownership-chain verdict, abort authority, and unverified reply floor (reply-ownership.test.ts)"
l1a_log="$WORK_TMP/l1a.log"
set +e
(cd "$AGENT_NODE_DIR" && bun test src/runtime/opencode-copresence/reply-ownership.test.ts) >"$l1a_log" 2>&1
l1a_rc=$?
set -e
cat "$l1a_log" >>"$REPORT"
if [ "$l1a_rc" -ne 0 ]; then
  cat "$l1a_log" >&2
  fail "reply-ownership.test.ts failed (rc=$l1a_rc)"
fi
grep -Eq '^[[:space:]]*[1-9][0-9]* pass[[:space:]]*$' "$l1a_log" \
  || { cat "$l1a_log" >&2; fail "reply-ownership.test.ts executed zero passing tests"; }
grep -Eq '^[[:space:]]*0 fail[[:space:]]*$' "$l1a_log" \
  || { cat "$l1a_log" >&2; fail "reply-ownership.test.ts reported non-zero failures"; }
pass "reply-ownership unit invariants verified"

log "[L1b] idle-to-submit race reply correlation, mid-turn compaction, and OpenCode ascending message IDs"
l1b_log="$WORK_TMP/l1b.log"
set +e
(
  cd "$AGENT_NODE_DIR" && bun test src/runtime/opencode-copresence/runtime.test.ts \
    -t "(refuses a reply owned by a human turn|accepts a reply re-parented by a mid-turn compaction|uses OpenCode's ascending message ID)"
) >"$l1b_log" 2>&1
l1b_rc=$?
set -e
cat "$l1b_log" >>"$REPORT"
if [ "$l1b_rc" -ne 0 ]; then
  cat "$l1b_log" >&2
  fail "network reply ownership regression (rc=$l1b_rc)"
fi
grep -Eq '^[[:space:]]*3 pass[[:space:]]*$' "$l1b_log" \
  || { cat "$l1b_log" >&2; fail "expected 3 passing runtime.test.ts ownership/ordering tests"; }
grep -Eq '^[[:space:]]*0 fail[[:space:]]*$' "$l1b_log" \
  || { cat "$l1b_log" >&2; fail "runtime.test.ts reported non-zero failures"; }
pass "only the exact, chronologically ordered network message may own its reply"

log "[L2] live mutation kill-proofs (drop-reply-ownership, use-unordered-message-id)"
for mutation in drop-reply-ownership use-unordered-message-id; do
  mut_log="$WORK_TMP/mutation-${mutation}.log"
  set +e
  AGENT_NODE_DIR="$AGENT_NODE_DIR" bash "$SCRIPT_DIR/run-mutation.sh" "$mutation" >"$mut_log" 2>&1
  mut_rc=$?
  set -e
  cat "$mut_log" >>"$REPORT"
  if [ "$mut_rc" -eq 0 ]; then
    cat "$mut_log" >&2
    fail "mutation $mutation unexpectedly passed (assertion failed to guard)"
  fi
  grep -Fq "MUTATED $mutation" "$mut_log" \
    || { cat "$mut_log" >&2; fail "mutation $mutation did not apply cleanly"; }
  grep -Eq '^[[:space:]]*1 fail[[:space:]]*$' "$mut_log" \
    || { cat "$mut_log" >&2; fail "mutation $mutation failed for an unexpected reason (expected 1 fail)"; }
  pass "mutation $mutation killed (rc=$mut_rc)"
done

log "Summary: PASS"
