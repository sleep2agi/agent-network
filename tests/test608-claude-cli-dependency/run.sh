#!/usr/bin/env bash
# Claude Code CLI start preflight (#6482, Refs #1532).
set -euo pipefail

unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_GITHUB_@}" "${!ANTHROPIC_@}" GH_TOKEN GITHUB_TOKEN
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$here/../.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/test608.XXXXXXXX")
app="$work/agent-network"
src="$app/bin/cli.ts"
packed="$app/dist/bin/cli.js"
backup="$work/cli.ts.orig"
report="$work/report-test608-claude-cli-dependency.txt"
# EXIT can run while main's output still points at the report.
exec 3>&1
cleanup() {
  local rc=$? failed=0
  if [[ -f "$backup" ]]; then cp "$backup" "$src" || failed=1; fi
  if [[ -f "$report" ]]; then cat "$report" >&3 || failed=1; fi
  rm -rf -- "$work" || failed=1
  if (( rc == 0 )); then rc=$failed; fi
  exit "$rc"
}
trap cleanup EXIT
export HOME="$work/home" TMPDIR="$work/tmp" NO_COLOR=1 npm_config_offline=true
mkdir "$HOME" "$TMPDIR"

write_fixture() {
  local root=$1 node="$1/.anet/nodes/n_test608"
  mkdir -p "$root/home" "$root/bin" "$node"
  # Reuse the locked SDK for the MCP self-check when the dependency gate opens.
  ln -s "$app/node_modules" "$root/.anet/node_modules"
  cat >"$node/config.json" <<'JSON'
{
  "anet_version": "2.5.0",
  "node_id": "n_test608",
  "node_name": "missing-claude",
  "alias": "missing-claude",
  "runtime": "claude-code-cli",
  "token": "ntok_test608_offline_fixture",
  "channels": ["server:commhub"],
  "env": {},
  "flags": {}
}
JSON
  chmod 0600 "$node/config.json"
}

launch() {
  local root="$work/$1" cli=$2 rc=0
  write_fixture "$root"
  if [[ ${3:-} == installed ]]; then
    printf '#!/bin/sh\nexit 0\n' >"$root/bin/claude"
    chmod 0755 "$root/bin/claude"
  fi
  (
    cd "$root" || exit 125
    HOME="$root/home" PATH="$root/bin:/usr/local/bin:/usr/bin:/bin" \
      bun "$cli" node start missing-claude </dev/null
  ) >"$root/cli.log" 2>&1 || rc=$?
  [[ $rc -eq 1 ]] || { echo "FAIL $1 unexpected CLI exit $rc"; exit 1; }
}

# A mutation must trip its own assertion, even when both CLI paths exit 1.
check_missing() {
  local root="$work/$1" log="$work/$1/cli.log" hint file
  if grep -Fq 'requires an interactive TTY' "$log"; then
    echo "reached TTY"
    return 1
  fi
  for hint in 'Cannot start: claude-code-cli requires the Claude Code CLI' \
              'was not found in PATH' 'npm install -g @anthropic-ai/claude-code' \
              'claude auth login' '--runtime claude-agent-sdk'; do
    grep -Fq -- "$hint" "$log" || { echo "missing $hint"; return 1; }
  done
  for file in .mcp.json .anet/nodes/n_test608/.pid; do
    if [[ -e "$root/$file" || -L "$root/$file" ]]; then
      echo "wrote $file"
      return 1
    fi
  done
}

positive() {
  local log="$work/$1/cli.log"
  launch "$1" "$2" installed
  grep -Fq 'requires an interactive TTY' "$log"
  if grep -Fq 'was not found in PATH' "$log"; then
    echo "FAIL $1 installed claude treated as missing"
    exit 1
  fi
}

witness() {
  local name=$1 expected=$2 rc=0 reason
  if cmp -s "$backup" "$src"; then echo "FAIL unchanged mutation $name"; exit 1; fi
  launch "$name" "$src"
  reason=$(check_missing "$name") || rc=$?
  cp "$backup" "$src"
  if [[ $rc -ne 1 || "$reason" != "$expected" ]]; then
    echo "FAIL $name expected '$expected', got '$reason' (rc=$rc)"
    exit 1
  fi
  red=$((red + 1))
  echo "WITNESSED-RED: $name (rc=$rc) $reason"
}

contract() {
  bun test ./agent-network/src/claude-code-cli-dependency-preflight.test.ts
}

main() {
  sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
  # Keep the full build, fixtures and mutations in a disposable workspace.
  cd "$work"
  cp -a "$repo/agent-network" "$repo/contracts" "$repo/server" .
  (cd "$app" && bun run typecheck)
  contract
  echo "PASS L0 typecheck and source contract"

  launch source "$src"
  check_missing source
  echo "PASS L1 source refused before TTY, MCP or PID writes (rc=1, guidance complete)"

  (cd "$app" && bun run build)
  test -s "$packed"
  echo "BUILD: PASS"
  launch packaged "$packed"
  check_missing packaged
  echo "PASS L2 packaged CLI refused before TTY, MCP or PID writes (rc=1, guidance complete)"

  positive source-installed "$src"
  positive packaged-installed "$packed"
  echo "PASS L3 installed claude reached the TTY gate in both CLIs (rc=1)"

  local red=0
  cp "$src" "$backup"
  sed -i 's/if (!claudeInstalled && phase === "start")/if (false)/' agent-network/bin/cli.ts
  grep -Fq 'if (false)' "$src"
  witness missing-claude-start-gate "reached TTY"

  sed -i 's/Login:   claude auth login/Login:   omitted/' agent-network/bin/cli.ts
  witness missing-login-guidance "missing claude auth login"

  sed -i 's/^  checkRuntimeDependency(runtime, "start");$/  ensureMcpJson(profile); &/' agent-network/bin/cli.ts
  witness premature-mcp "wrote .mcp.json"

  # Place the PID after the already-running check and before dependency refusal.
  sed -i 's/^  const label = willResume /  writeFileSync(join(nodesDir(), nodeId, ".pid"), String(process.pid)); &/' agent-network/bin/cli.ts
  witness premature-pid "wrote .anet/nodes/n_test608/.pid"

  [[ $red -eq 4 ]]
  echo "PASS L4 all four mutations rejected"
  echo "mutation_red=$red/4"
  cmp "$backup" "$src"
  contract
  launch restored "$src"
  check_missing restored
  echo "PASS L5 restored source contract and refusal"
  echo "RESULT: PASS"
}

main >"$report" 2>&1
