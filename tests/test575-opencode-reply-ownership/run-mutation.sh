#!/usr/bin/env bash
set -euo pipefail

mutation="${1:?mutation name required}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
AGENT_NODE_DIR="${AGENT_NODE_DIR:-$REPO_ROOT/agent-node}"

WORK_TMP="$(mktemp -d "${TMPDIR:-/tmp}/test575-mutation.XXXXXX")"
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

if [ -d "$REPO_ROOT/contracts" ]; then
  ln -s "$REPO_ROOT/contracts" "$WORK_TMP/contracts"
fi
if [ -d "$REPO_ROOT/server" ]; then
  ln -s "$REPO_ROOT/server" "$WORK_TMP/server"
fi

cp -a "$AGENT_NODE_DIR" "$WORK_TMP/agent-node"
bun "$SCRIPT_DIR/mutate.mjs" \
  "$mutation" \
  "$WORK_TMP/agent-node/src/runtime/opencode-copresence/runtime.ts"
cd "$WORK_TMP/agent-node"
case "$mutation" in
  drop-reply-ownership)
    test_name="refuses a reply owned by a human turn that won the idle-to-submit race"
    ;;
  use-unordered-message-id)
    test_name="uses OpenCode's ascending message ID shape across sequential network turns"
    ;;
  *)
    echo "unknown mutation: $mutation" >&2
    exit 2
    ;;
esac
bun test src/runtime/opencode-copresence/runtime.test.ts -t "$test_name"
