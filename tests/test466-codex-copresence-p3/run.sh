#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
[[ -f /.dockerenv ]] || { echo 'FAIL: run this suite in Docker' >&2; exit 1; }
unset SAFE_RM_ALLOW_PREFIXES
source "$here/../lib/safe-rm.sh"
umask 077
root=$(mktemp -d /tmp/test466.XXXXXXXX)
cleanup() {
  local rc=$?
  safe_rm_rf "$root" || { if (( rc == 0 )); then rc=1; fi; }
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cd "$root"
ln -s /workspace/contracts contracts
ln -s /workspace/server server
mkdir agent-network
cp -R /workspace/agent-network/{bin,src,package.json,tsconfig.json} agent-network/
ln -s /workspace/agent-network/node_modules agent-network/node_modules

clean=(env -i PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 TERM=xterm-256color
  ANET_AGENT_NODE_BIN="$ANET_AGENT_NODE_BIN" TEST466_ROOT="$root" ANET_START_MEM_GATE=0)
version=$("${clean[@]}" HOME="$root" codex --version 2>/dev/null)
[[ "$version" == "codex-cli 0.147.0" ]]
echo "Codex 0.147.0, Bun $(bun --version), Node $(node -v), $(env -u TMUX -u TMUX_PANE tmux -S "$root/check.sock" -V)"
echo "OFFLINE real Hub, Codex app-server, bridge and remote TUI"

run_case() {
  local work="$root/$1"
  mkdir -p "$work/home" "$work/tmp" "$work/project" || return 1
  "${clean[@]}" HOME="$work/home" TMPDIR="$work/tmp" ANET_TMUX_SOCKET="$work/tmux.sock" \
    bash "$here/lifecycle.sh" "$work"
}

run_case positive >positive.log 2>&1 || { grep -E '^(ERROR|FAIL):' positive.log; exit 1; }
[[ $(grep -c '^PASS ' positive.log) == 55 ]] || { echo 'FAIL: expected 55 lifecycle checks'; exit 1; }
grep '^PASS ' positive.log

mkdir -p "$root/probes/home" "$root/probes/tmp"
"${clean[@]}" HOME="$root/probes/home" TMPDIR="$root/probes/tmp" ANET_TMUX_SOCKET="$root/probes/tmux.sock" \
  bash "$here/mutations.sh" >mutations.log 2>&1 || { grep '^FAIL:' mutations.log; exit 1; }
[[ $(grep -c '^WITNESSED-RED: ' mutations.log) == 4 ]] || { echo 'FAIL: expected four red probes'; exit 1; }
grep '^WITNESSED-RED: ' mutations.log

run_case restored >restored.log 2>&1 || { grep -E '^(ERROR|FAIL):' restored.log; exit 1; }
cmp positive.log restored.log
echo 'RESULT: PASS (55 checks, 4/4 mutations, restored green)'
