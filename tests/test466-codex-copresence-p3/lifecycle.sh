#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=$1
[[ -f /.dockerenv && ${TEST466_ROOT:?} == /tmp/test466.* &&
   $work == "$TEST466_ROOT/"* && $ANET_TMUX_SOCKET == "$work/tmux.sock" ]] || exit 2
trap 'echo "ERROR: lifecycle at line $LINENO" >&2' ERR
cd "$work/project"
alias=test466-codex
node="$PWD/.anet/nodes/$alias"
marker="$node/copresence-identity.json"
hub=http://127.0.0.1:9466
export TEST466_SPAWN_DETACHED=1 TEST466_ORPHAN_PID_FILE="$work/orphan.pid"
pass() { echo "PASS $1"; }
fail() { echo "FAIL: $1" >&2; exit 1; }
tm() { env -u TMUX -u TMUX_PANE tmux -u -S "${ANET_TMUX_SOCKET:?}" "$@"; }
has() { tm has-session -t "=$1" 2>/dev/null; }
wait_for() {
  local i
  for i in {1..120}; do
    if "$@"; then return 0; fi
    sleep 0.1
  done
  return 1
}
cleanup() {
  local rc=$? s
  trap - EXIT
  while IFS= read -r s; do
    tm kill-session -t "=$s" 2>/dev/null || true
  done < <(tm list-sessions -F '#{session_name}' 2>/dev/null)
  if [[ -n "${mixed:-}" ]]; then kill -TERM -- "-$mixed" 2>/dev/null || true; wait "$mixed" || true; fi
  if [[ -n "${server:-}" ]]; then kill "$server" 2>/dev/null || true; wait "$server" || true; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# No inherited credentials or network access. The vendor TUI needs a local
# login state to render. This synthetic profile is never used for inference.
mkdir -p "$HOME/.codex" "$HOME/.anet" "$node/codex-home"
jq -n --arg fixture "offline-fixture-$(cat /proc/sys/kernel/random/uuid)" \
  '{OPENAI_API_KEY:$fixture}' >"$HOME/.codex/auth.json"
printf 'check_for_update_on_startup = false\n' >"$HOME/.codex/config.toml"
cat >"$node/codex-home/config.toml" <<'TOML'
check_for_update_on_startup = false
[notice.model_migrations]
"gpt-5.5" = "gpt-6-sol"
"gpt-5.6-terra" = "gpt-6-sol"
TOML

(cd /workspace/server && exec env PORT=9466 HOST=127.0.0.1 NODE_ENV=test \
  COMMHUB_DB="$work/hub.db" bun --no-install src/index.ts) >"$work/hub.log" 2>&1 &
server=$!
healthy() {
  kill -0 "$server" && curl -fs --max-time 2 "$hub/health" | jq -e '.ok == true' >/dev/null
}
wait_for healthy || fail "Hub readiness"
pass "real Hub healthy"
curl -fsS "$hub/api/auth/register" -H "Content-Type: application/json" \
  -d "{\"username\":\"test466admin\",\"email\":\"t466@example.test\",\"password\":\"$(cat /proc/sys/kernel/random/uuid)\"}" >"$work/account.json"
jq -e '.ok and (.token | startswith("utok_"))' "$work/account.json" >/dev/null || fail "Hub registration"
jq -r '"Authorization: Bearer " + .token' "$work/account.json" >"$work/auth"
net=$(curl -fsS "$hub/api/auth/me" -H "@$work/auth" | jq -er '.networks[0].network_id | select(startswith("net_"))')
jq --arg h "$hub" --arg n "$net" '{hub:$h,token,network_id:$n}' "$work/account.json" >"$HOME/.anet/config.json"
curl -fsS "$hub/api/auth/node-token" -H "@$work/auth" -H 'Content-Type: application/json' \
  -d "{\"network_id\":\"$net\",\"node_name\":\"$alias\"}" >"$work/node.json"
jq -e '.ok and (.token | startswith("ntok_"))' "$work/node.json" >/dev/null || fail "node credential"
jq --arg a "$alias" --arg h "$hub" --arg n "$net" \
  '{node_name:$a,runtime:"codex-app-server",model:"gpt-5.5",hub:$h,token,network_id:$n,flags:{}}' \
  "$work/node.json" >"$node/config.json"
pass "network-scoped node credential issued"

carries() {
  [[ $1 =~ ^[1-9][0-9]*$ ]] && grep -zFxq "ANET_NODE_MARKER=$2" "/proc/$1/environ" 2>/dev/null
}
live_child() {
  child=$(pgrep -P "$1" -x "$2") && carries "$child" "$uuid"
}
launch() {
  local label=$1 s rc=0
  rm -f "$TEST466_ORPHAN_PID_FILE"
  timeout 90 anet node start "$alias" --copresence --codex-bin "$here/codex-marker-wrapper" \
    --codex-home "$node/codex-home" --port 29466 </dev/null >"$work/start.log" 2>&1 || rc=$?
  [[ $rc == 0 ]] || fail "$label start rc=$rc"
  local prior=${uuid:-} pid child
  uuid=$(jq -er '.marker | select(length > 0)' "$marker")
  [[ "$uuid" != "$prior" ]] || fail "$label reused marker"
  pids=()
  for s in "$alias" "$alias-appsrv" "$alias-桥"; do
    has "$s" || fail "$label missing $s"
    pid=$(tm display-message -p -t "=$s:" '#{pane_pid}')
    jq -e --arg s "$s" --argjson pid "$pid" \
      'any(.sessions[]; .tmux == $s and .pid == $pid)' "$marker" >/dev/null || fail "$label wrong pane"
    carries "$pid" "$uuid" || fail "$label unmarked $s"
    local binary=codex
    if [[ $s == "$alias-桥" ]]; then binary=bun; fi
    wait_for live_child "$pid" "$binary" || fail "$label missing live child $s"
    pids+=("$pid" "$child")
  done
  pass "$label three marked panes and real children"
  orphan=$(cat "$TEST466_ORPHAN_PID_FILE")
  carries "$orphan" "$uuid" || fail "$label missing detached marker descendant"
  pass "$label detached marker descendant alive"
}
stop() { timeout 30 anet node stop "$alias" >"$work/stop.log" 2>&1; }
gone() {
  local label=$1 p s
  for p in "${pids[@]}"; do wait_for test ! -d "/proc/$p" || fail "$label PID survived"; done
  for p in /proc/[0-9]*; do
    if carries "${p##*/}" "$uuid"; then fail "$label marker PID survived"; fi
  done
  pass "$label marker PID scan empty"
  [[ ! -e "$marker" ]] || fail "$label marker file remains"
  pass "$label marker removed"
  wait_for test ! -d "/proc/$orphan" || fail "$label detached descendant survived"
  pass "$label detached descendant reaped"
  for s in "$alias" "$alias-appsrv" "$alias-桥"; do
    if [[ $label == replacement && $s == "$alias-appsrv" ]]; then continue; fi
    if has "$s"; then fail "$label session survived $s"; fi
    pass "$label absent $s"
  done
}
launch normal
stop || fail "normal external stop"
pass "normal external stop"
gone normal

# Replace one pane with a different process generation under the same name.
foreign() {
  tm new-session -d -s "$alias-appsrv" -e ANET_NODE_MARKER=foreign bash -c 'exec sleep 600'
  impostor=$(tm display-message -p -t "=$alias-appsrv:" '#{pane_pid}')
  wait_for carries "$impostor" foreign || fail "foreign session setup"
}
preserved() {
  carries "$impostor" foreign || fail "$1 killed foreign PID"
  pass "$1 preserved foreign PID"
  has "$alias-appsrv" && [[ $(tm display-message -p -t "=$alias-appsrv:" '#{pane_pid}') == "$impostor" ]] \
    || fail "$1 lost same-name session"
  pass "$1 preserved same-name session"
  tm kill-session -t "=$alias-appsrv"
}
launch replacement
tm kill-session -t "=$alias-appsrv"
foreign
pass "same-name replacement alive before stop"
stop || fail "external stop with replacement"
pass "external stop with replacement"
gone replacement
preserved replacement

launch bridge-loss
bridge=$(jq -er '.sessions.bridge.pid' "$marker")
carries "$bridge" "$uuid" || fail "bridge PID identity"
pass "bridge PID matches live marker"
kill -KILL "$bridge"
absent() { ! has "$1"; }
wait_for absent "$alias-桥" || fail "bridge session did not exit"
stop || fail "external stop after bridge SIGKILL"
pass "external stop after bridge SIGKILL"
gone bridge-loss

launch inside
cp "$marker" "$work/before"
tm new-window -d -t "=$alias:" -n selfstop -c "$PWD" \
  "anet node stop '$alias' >'$work/self.log' 2>&1; echo \$? >'$work/self.rc'; exec sleep 600"
wait_for test -s "$work/self.rc" && [[ $(cat "$work/self.rc") == 2 ]] || fail "inside refusal exit code"
pass "inside stop refused with exit 2"
grep -Fq 'would kill your own shell' "$work/self.log" || fail "missing self-stop explanation"
pass "inside refusal explains risk"
cmp "$marker" "$work/before" || fail "self-stop altered marker"
pass "inside refusal preserves marker"
has "$alias-appsrv" || fail "self-stop killed app-server"
pass "inside refusal leaves app-server alive"
stop || fail "external cleanup after self-stop"
gone inside

refuse() {
  local rc=0
  cp "$marker" "$work/before"
  foreign
  stop || rc=$?
  [[ $rc == 1 ]] && grep -Fq "$2" "$work/stop.log" || fail "$1 stop was not explicitly refused"
  pass "$1 identity refused"
  cmp "$marker" "$work/before" || fail "$1 marker changed"
  pass "$1 marker preserved"
  preserved "$1"
  rm "$marker"
}
printf '{not-json\n' >"$marker"
refuse corrupt "identity could not be proven"

# The marked leader belongs to this CODEX_HOME, its sibling in the same
# process group is unmarked. Neither may be partially reaped.
setsid env ANET_NODE_MARKER=incomplete-real CODEX_HOME="$node/codex-home" \
  bash -c 'env -u ANET_NODE_MARKER sleep 600 & echo "$!" >"$1"; wait' _ "$work/sibling" &
mixed=$!
wait_for test -s "$work/sibling" || fail "mixed group setup"
sibling=$(cat "$work/sibling")
wait_for grep -Fxq sleep "/proc/$sibling/comm" || fail "mixed group sibling not ready"
carries "$mixed" incomplete-real && [[ $(ps -o pgid= -p "$sibling" | tr -d ' ') == "$mixed" ]] \
  || fail "mixed group identity"
if carries "$sibling" incomplete-real; then fail "mixed group sibling is marked"; fi
jq -n --arg boot "$(cat /proc/sys/kernel/random/boot_id)" --argjson uid "$(id -u)" \
  '{marker:"incomplete-real",boot_id:$boot,started_at_epoch_ms:1,owner_uid:$uid,sessions:{}}' >"$marker"
refuse incomplete "identity teardown incomplete"
carries "$mixed" incomplete-real && kill -0 "$sibling" || fail "partial mixed group kill"
pass "incomplete proof preserves both group members"
kill -TERM -- "-$mixed"
wait "$mixed" || true
mixed=

# Marker-free, ordinary CLI nodes must still be stoppable.
ord=test466-ordinary
mkdir -p ".anet/nodes/$ord"
jq --arg a "$ord" '{node_name:$a,runtime:"claude-code-cli",hub,token}' "$node/config.json" >".anet/nodes/$ord/config.json"
tm new-session -d -s "$ord" bash -c 'exec sleep 600'
has "$ord" || fail "missing ordinary session"
timeout 30 anet node stop "$ord" >"$work/legacy.log" 2>&1 || fail "ordinary stop"
pass "ordinary legacy stop succeeded"
absent "$ord" || fail "marker-free tmux survived"
pass "ordinary marker-free session removed"
