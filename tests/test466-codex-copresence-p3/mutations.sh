#!/usr/bin/env bash
# The baseline, mutant and byte-restored source exercise the same probe.
set -Eeuo pipefail
umask 077
work="${TEST466_ROOT:?}/probes"
[[ -f /.dockerenv && $PWD == /tmp/test466.* && $PWD == "$TEST466_ROOT" &&
   $ANET_TMUX_SOCKET == "$work/tmux.sock" ]] || exit 2
cli=agent-network/bin/cli.ts
identity=agent-network/src/copresence-identity.ts
tm() { env -u TMUX -u TMUX_PANE tmux -u -S "$ANET_TMUX_SOCKET" "$@"; }
restore() {
  local src
  for src in "$cli" "$identity"; do
    cp "/workspace/$src" "$src" && cmp -s "/workspace/$src" "$src" || return 1
  done
}
cleanup() {
  local rc=$? s
  trap - EXIT
  while IFS= read -r s; do
    tm kill-session -t "=$s" 2>/dev/null || true
  done < <(tm list-sessions -F '#{session_name}' 2>/dev/null)
  restore || rc=1
  exit "$rc"
}
trap cleanup EXIT
trap 'echo "FAIL: mutation ${id:-setup} ${phase:-setup} at line $LINENO" >&2' ERR
trap 'exit 130' INT
trap 'exit 143' TERM
# Keep the private socket alive even when a mutant kills every target.
tm new-session -d -s guard 'exec sleep 600'
alias=mut466
node="$work/project/.anet/nodes/$alias"
marker="$node/copresence-identity.json"
mkdir -p "$node"
printf '%s\n' '{"node_name":"mut466","runtime":"claude-code-cli","hub":"http://127.0.0.1:1"}' >"$node/config.json"

names() {
  local rc=0 s pid
  local -A pids
  if [[ $id == M1 ]]; then
    jq -n --arg boot "$(cat /proc/sys/kernel/random/boot_id)" --argjson uid "$(id -u)" \
      '{marker:"real-generation-with-no-live-pids",boot_id:$boot,started_at_epoch_ms:1,owner_uid:$uid,sessions:{}}' >"$marker"
  else
    printf '{not-json\n' >"$marker"
  fi
  cp "$marker" "$work/before"
  for s in "$alias" "$alias-appsrv" "$alias-桥"; do
    tm new-session -d -s "$s" -e ANET_NODE_MARKER=foreign-generation 'exec sleep 600'
    pid=$(tm display-message -p -t "=$s:" '#{pane_pid}')
    for _ in {1..30}; do grep -Fxq sleep "/proc/$pid/comm" && break; sleep 0.1; done
    grep -Fxq sleep "/proc/$pid/comm"
    grep -zFxq ANET_NODE_MARKER=foreign-generation "/proc/$pid/environ"
    pids[$s]=$pid
  done
  (cd "$work/project" && timeout 30 anet node stop "$alias") >"$log" 2>&1 || rc=$?
  tm has-session -t '=guard'
  if [[ $phase == mutant || $id == M1 ]]; then
    [[ $rc == 0 ]]
  else
    [[ $rc == 1 ]]
    grep -Fq 'identity could not be proven' "$log"
    cmp -s "$marker" "$work/before"
  fi
  for s in "${!pids[@]}"; do
    pid=${pids[$s]}
    if [[ $phase == mutant ]]; then
      # A command crash or an unrelated refusal is not a witnessed name kill.
      if tm has-session -t "=$s" 2>/dev/null; then return 1; fi
      for _ in {1..30}; do [[ -d /proc/$pid ]] || break; sleep 0.1; done
      [[ ! -d /proc/$pid ]]
    else
      [[ $(tm display-message -p -t "=$s:" '#{pane_pid}') == "$pid" ]]
      grep -zFxq ANET_NODE_MARKER=foreign-generation "/proc/$pid/environ"
      tm kill-session -t "=$s"
    fi
  done
}

unit() {
  local rc=0
  (cd agent-network && timeout 30 bun test -t "$1" "./src/$2") >"$log" 2>&1 || rc=$?
  if [[ $phase == mutant ]]; then
    [[ $rc == 1 ]]
    grep -Exq ' +0 pass' "$log"
    grep -Exq ' +1 fail' "$log"
    grep -F '(fail) ' "$log" | grep -Fq " > $1"
    grep -Fq "$3" "$log"
  else
    [[ $rc == 0 ]]
    grep -Exq ' +1 pass' "$log"
    grep -Exq ' +0 fail' "$log"
    grep -F '(pass) ' "$log" | grep -Fq " > $1"
  fi
}
probe() {
  id=$1 phase=$2
  log="$work/$id-$phase.log"
  case "$id" in
    M1|M4) names ;;
    M2) unit 'D: POSITIVE' copresence-identity.real.test.ts 'expect(received).toContain(expected)' ;;
    M3) unit 'Blocker 7: post-kill' copresence-identity.test.ts 'Expected: "failed"'
        if [[ $phase == mutant ]]; then grep -Fq 'Received: "success"' "$log"; fi ;;
    *) return 1 ;;
  esac
}
witness() {
  local rc=0
  diff "/workspace/$2" "$2" >"$work/delta" || rc=$?
  [[ $rc == 1 && $(grep -c '^< ' "$work/delta") == "$3" && $(grep -c '^> ' "$work/delta") == "$3" ]] \
    || { echo "FAIL: $1 expected changed line count $3" >&2; exit 1; }
  probe "$1" mutant
  restore
  probe "$1" restored
  echo "WITNESSED-RED: $1 - $4 (restored PASS)"
}

probe M1 baseline
COUNT=$(grep -Fc 'allowLegacyTmuxNameSweep && tmuxSessionRunning' agent-network/bin/cli.ts)
[[ "$COUNT" == "3" ]]
COUNT=$(grep -Fc 'const tmuxTuiKilled = allowLegacyTmuxNameSweep && tmuxSessionRunning(copresenceSessions.tui)' agent-network/bin/cli.ts)
[[ "$COUNT" == "1" ]]
sed -i 's/const tmuxTuiKilled = allowLegacyTmuxNameSweep && tmuxSessionRunning(copresenceSessions\.tui)/const tmuxTuiKilled = tmuxSessionRunning(copresenceSessions.tui)/' agent-network/bin/cli.ts
COUNT=$(grep -Fc 'const tmuxAppsrvKilled = allowLegacyTmuxNameSweep && tmuxSessionRunning(copresenceSessions.appsrv)' agent-network/bin/cli.ts)
[[ "$COUNT" == "1" ]]
sed -i 's/const tmuxAppsrvKilled = allowLegacyTmuxNameSweep && tmuxSessionRunning(copresenceSessions\.appsrv)/const tmuxAppsrvKilled = tmuxSessionRunning(copresenceSessions.appsrv)/' agent-network/bin/cli.ts
COUNT=$(grep -Fc 'const tmuxBridgeKilled = allowLegacyTmuxNameSweep && tmuxSessionRunning(copresenceSessions.bridge)' agent-network/bin/cli.ts)
[[ "$COUNT" == "1" ]]
sed -i 's/const tmuxBridgeKilled = allowLegacyTmuxNameSweep && tmuxSessionRunning(copresenceSessions\.bridge)/const tmuxBridgeKilled = tmuxSessionRunning(copresenceSessions.bridge)/' agent-network/bin/cli.ts
witness M1 agent-network/bin/cli.ts 3 "foreign TUI, app-server and bridge killed without ownership gate"

probe M2 baseline
COUNT=$(grep -Fc 'if (parts.indexOf(needle) >= 0) hits.push(pid);' agent-network/src/copresence-identity.ts)
[[ "$COUNT" == "1" ]]
sed -i 's/if (parts\.indexOf(needle) >= 0) hits\.push(pid);/if (false) hits.push(pid);/' agent-network/src/copresence-identity.ts
witness M2 agent-network/src/copresence-identity.ts 1 "real /proc marker carrier missed"

probe M3 baseline
COUNT=$(grep -Fc 'if (residual.length > 0 || rescan.unreadableOwnUid.length > 0)' agent-network/src/copresence-identity.ts)
[[ "$COUNT" == "1" ]]
sed -i 's/if (residual\.length > 0 || rescan\.unreadableOwnUid\.length > 0)/if (residual.length > 0)/' agent-network/src/copresence-identity.ts
witness M3 agent-network/src/copresence-identity.ts 1 "unreadable post-kill rescan incorrectly succeeded"

probe M4 baseline
COUNT=$(grep -Fc 'Refusing the legacy tmux-name sweep: identity could not be proven.' agent-network/bin/cli.ts)
[[ "$COUNT" == "1" ]]
COUNT=$(grep -Fc '} else if (markerResult.cause !== "MISSING") {' agent-network/bin/cli.ts)
[[ "$COUNT" == "1" ]]
sed -i 's/} else if (markerResult\.cause !== "MISSING") {/} else if (false \&\& markerResult.cause !== "MISSING") {/' agent-network/bin/cli.ts
witness M4 agent-network/bin/cli.ts 1 "corrupt marker allowed foreign session teardown"
