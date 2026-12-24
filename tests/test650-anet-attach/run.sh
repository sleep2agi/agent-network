#!/usr/bin/env bash
# Exact tmux session attach & Unicode alias identity boundary gate (#6482, Refs #1532)
# Verifies (100% offline --network none):
#   L0: exact-name helper unit tests (`agent-network/src/tmux-attach.test.ts`)
#   L1: production CLI bundle build (`bun build agent-network/bin/cli.ts`)
#   L2: real CLI attaches Unicode alias by opaque tmux session ID (`$2`), never prefix (`$1`)
#   L3: missing exact TUI refuses related `-node`/`-桥` prefix fallback (non-zero rc, zero attach)
#   L4: unknown node fails before touching tmux
#   L5a (Live Mutation 1): weakening `session.name === expectedName` to `startsWith` turns unit
#       tests RED AND causes missing-tui CLI attach to hijack `$1`
#   L5b (Live Mutation 2): passing raw `displayName` instead of opaque `session.id` in
#       `agent-network/bin/cli.ts` turns opaque-ID assertion L2 RED
#   L6: restored green re-verification
set -euo pipefail

unset COMMHUB_URL COMMHUB_TOKEN COMMHUB_NODE_ID COMMHUB_NETWORK_ID COMMHUB_ALIAS COMMHUB_AUTH_TOKEN ANET_HUB_URL

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${APP_ROOT:-/workspace}"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/test650-attach.XXXXXX")"
HOME="$WORK/home"
ARTIFACT_DIR="${TEST650_ARTIFACT_DIR:-$WORK/artifacts}"
DIST_DIR="$WORK/dist"
FAKE_BIN="$WORK/fake-bin"
ATTACH_LOG="$WORK/attach.log"
mkdir -p "$HOME/.anet" "$WORK/project/.anet/nodes/n_test650" "$ARTIFACT_DIR" "$FAKE_BIN"
chmod 700 "$HOME" "$HOME/.anet"
export HOME

MUT_ORIG_1=""
MUT_BACKUP_1=""
MUT_ORIG_2=""
MUT_BACKUP_2=""

cleanup() {
  local rc=$?
  if [[ -n "$MUT_ORIG_1" && -n "$MUT_BACKUP_1" && -f "$MUT_BACKUP_1" ]]; then
    cp "$MUT_BACKUP_1" "$MUT_ORIG_1" 2>/dev/null || true
  fi
  if [[ -n "$MUT_ORIG_2" && -n "$MUT_BACKUP_2" && -f "$MUT_BACKUP_2" ]]; then
    cp "$MUT_BACKUP_2" "$MUT_ORIG_2" 2>/dev/null || true
  fi
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT

sh "$SCRIPT_DIR/../lib/verify-l1-source.sh" \
  "$SCRIPT_DIR/run.sh" \
  "${SOURCE_COMMIT:-}" \
  "${RUNSH_BLOB:-}" || exit 1

REPORT="$ARTIFACT_DIR/report-test650-anet-attach.txt"
: > "$REPORT"
exec > >(tee -a "$REPORT") 2>&1

cd "$ROOT"

echo "# test650 — exact tmux attach"
echo "bun=$(bun --version)"
echo "date=$(date -Is)"

run_tests() { (cd "$ROOT/agent-network" && bun test src/tmux-attach.test.ts); }
build_cli() {
  rm -rf "$DIST_DIR"
  bun build "$ROOT/agent-network/bin/cli.ts" --outdir "$DIST_DIR" --entry-naming cli.js --target node \
    --external @sleep2agi/commhub-server --external bun:sqlite --external '../../server/*' >"$WORK/build.log"
  test -s "$DIST_DIR/cli.js"
}

cp "$ROOT/tests/test650-anet-attach/fake-bin/tmux" "$FAKE_BIN/tmux"
chmod 0755 "$FAKE_BIN/tmux"
cat > "$WORK/project/.anet/nodes/n_test650/config.json" <<'JSON'
{"node_id":"n_test650","node_name":"测试牛","alias":"测试牛","runtime":"claude-agent-sdk"}
JSON
chmod 0600 "$WORK/project/.anet/nodes/n_test650/config.json"
: > "$ATTACH_LOG"

NODE_RUNNER="$(command -v node || command -v bun)"
run_cli() {
  (cd "$WORK/project" && env -i PATH="$FAKE_BIN:$PATH" HOME="$HOME" LANG=C.UTF-8 \
    TMUX_ATTACH_LOG="$ATTACH_LOG" TMUX_FIXTURE="${TMUX_FIXTURE:-full}" \
    "$NODE_RUNNER" "$DIST_DIR/cli.js" "$@")
}

echo "L0: exact-name helper"
run_tests

echo "L1: production CLI build"
build_cli

echo "L2: real CLI attaches Unicode alias by opaque session ID"
: > "$ATTACH_LOG"
run_cli attach 测试牛
grep -Fxq 'attach-session -t $2' "$ATTACH_LOG"
if grep -Fq '$1' "$ATTACH_LOG"; then
  echo "FAIL L2: unexpectedly attached to prefix session \$1" >&2
  exit 1
fi
echo "PASS L2: attached strictly by opaque session ID \$2"

echo "L3: missing exact TUI refuses related bridge/node prefix"
: > "$ATTACH_LOG"
set +e
TMUX_FIXTURE=missing-tui run_cli attach 测试牛 >"$WORK/missing.out" 2>&1
missing_rc=$?
set -e
test "$missing_rc" -ne 0
grep -Fq 'Refusing prefix fallback' "$WORK/missing.out"
test ! -s "$ATTACH_LOG"
echo "PASS L3: refused prefix fallback (rc=$missing_rc, zero tmux attach)"

echo "L4: unknown node fails before tmux"
: > "$ATTACH_LOG"
set +e
run_cli attach 不存在 >"$WORK/unknown.out" 2>&1
unknown_rc=$?
set -e
test "$unknown_rc" -ne 0
grep -Fq 'Node "不存在" not found.' "$WORK/unknown.out"
test ! -s "$ATTACH_LOG"
echo "PASS L4: unknown node rejected before tmux (rc=$unknown_rc)"

echo "L5a witnessed-red (mutation 1): exact resolution weakened to prefix match"
MUT_ORIG_1="$ROOT/agent-network/src/tmux-attach.ts"
MUT_BACKUP_1="$WORK/tmux-attach.ts.bak"
cp "$MUT_ORIG_1" "$MUT_BACKUP_1"
sed -i 's/session\.name === expectedName/session.name.startsWith(expectedName)/' agent-network/src/tmux-attach.ts
grep -Fq 'session.name.startsWith(expectedName)' agent-network/src/tmux-attach.ts
set +e
run_tests >"$WORK/prefix-mutation.log" 2>&1
mutation1_rc=$?
set -e
test "$mutation1_rc" -ne 0
build_cli
: > "$ATTACH_LOG"
TMUX_FIXTURE=missing-tui run_cli attach 测试牛
grep -Fxq 'attach-session -t $1' "$ATTACH_LOG"
cp "$MUT_BACKUP_1" "$MUT_ORIG_1"
MUT_ORIG_1=""
MUT_BACKUP_1=""
echo "MUTATION_RED: prefix-match rc=$mutation1_rc (missing-tui hijacked \$1)"

echo "L5b witnessed-red (mutation 2): passing raw displayName instead of opaque session.id"
MUT_ORIG_2="$ROOT/agent-network/bin/cli.ts"
MUT_BACKUP_2="$WORK/cli.ts.bak"
cp "$MUT_ORIG_2" "$MUT_BACKUP_2"
sed -i 's/const child = spawnSyncTmux(\["attach-session", "-t", session\.id\], { stdio: "inherit" });/const child = spawnSyncTmux(["attach-session", "-t", displayName], { stdio: "inherit" });/' agent-network/bin/cli.ts
if cmp -s "$MUT_BACKUP_2" agent-network/bin/cli.ts; then
  echo "FAIL L5b: mutation 2 anchor in agent-network/bin/cli.ts did not match" >&2
  exit 1
fi
build_cli
: > "$ATTACH_LOG"
run_cli attach 测试牛
set +e
grep -Fxq 'attach-session -t $2' "$ATTACH_LOG"
mut2_opaque_rc=$?
set -e
test "$mut2_opaque_rc" -ne 0
grep -Fxq 'attach-session -t 测试牛' "$ATTACH_LOG"
cp "$MUT_BACKUP_2" "$MUT_ORIG_2"
MUT_ORIG_2=""
MUT_BACKUP_2=""
echo "MUTATION_RED: raw-displayName-target opaque_check_rc=$mut2_opaque_rc (logged raw alias instead of \$2)"

echo "L6 restored green"
run_tests
build_cli
: > "$ATTACH_LOG"
run_cli attach 测试牛
grep -Fxq 'attach-session -t $2' "$ATTACH_LOG"
echo "mutation_red=2/2"
echo "RESULT: PASS"
