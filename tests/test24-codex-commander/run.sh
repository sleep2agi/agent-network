#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
source "$here/../lib/safe-rm.sh"
umask 077
unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_@}" GH_TOKEN GITHUB_TOKEN DATABASE_URL SAFE_RM_ALLOW_PREFIXES
work=$(mktemp -d /tmp/test24.XXXXXXXX)
cleanup() {
  local rc=$?
  safe_rm_rf "$work" || { if (( rc == 0 )); then rc=1; fi; }
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Share immutable dependencies. Only this private copy of Hub source is mutated.
cd "$work"
mkdir server
cp -R /workspace/server/{package.json,src} server/
ln -s /workspace/server/node_modules server/node_modules
ln -s /workspace/contracts contracts

run_case() {
  local dir="$work/$1"
  mkdir -p "$dir"/{home,tmp,uploads} || return 2
  (cd "$dir" && exec env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$dir/home" TMPDIR="$dir/tmp" \
    timeout -k 5s 60s python3 -I -B "$here/commander.py")
}

run_case positive >positive.log 2>&1 || { cat positive.log; exit 1; }
cat positive.log
[[ $(grep -c '^PASS ' positive.log) == 25 ]]

# Each mutant must pass the exact same prefix, then fail the intended assertion.
# No-op edits, multi-hit anchors, crashes and unrelated failures do not qualify.
witness() {
  local name=$1 src=$2 count=$3 expected=$4 rc=0 log="$1.log"
  diff "/workspace/$src" "$src" >change.diff || rc=$?
  if [[ $rc != 1 || $(grep -c '^< ' change.diff) != 1 || $(grep -c '^> ' change.diff) != 1 ]]; then
    echo "FAIL: $name did not mutate exactly one line" >&2
    exit 1
  fi
  head -n "$count" positive.log >expected.log
  echo "FAIL: $expected" >>expected.log
  rc=0
  run_case "$name" >"$log" 2>&1 || rc=$?
  cp "/workspace/$src" "$src"
  cmp "/workspace/$src" "$src"
  if [[ $rc != 1 ]] || ! cmp -s expected.log "$log"; then
    echo "FAIL: unexpected $name result (rc=$rc)" >&2
    cat "$log" >&2
    exit 1
  fi
  echo "WITNESSED-RED: $name - $expected"
}

sed -i 's/^      if (callerTokenIsNetwork && callerAlias && !canonical\.renamed && effectiveAlias !== callerAlias) {$/      if (false) {/' server/src/tools.ts
witness alias server/src/tools.ts 5 "unbound alias accepted"
sed -i 's/^      return canonical === node\.alias ? { ok: true, alias: node\.alias, delegated: false } : denied;$/      return { ok: true, alias: node.alias, delegated: false };/' server/src/inbox-caller.ts
witness inbox server/src/inbox-caller.ts 8 "foreign inbox read"
sed -i 's/^            if (canonicalCaller !== canonicalAssignee) {$/            if (false) {/' server/src/tools.ts
witness assignee server/src/tools.ts 8 "foreign reply"
sed -i 's/^            if (replyTargetAlias !== canonicalOrigin) {$/            if (false) {/' server/src/tools.ts
witness origin server/src/tools.ts 8 "wrong reply target"
sed -i 's/^          \[id, targetAlias, targetNodeId, priority, task, context ?? null, from_session, effectiveNetId ?? null, metaJsonWithParent\]$/          [id, targetAlias, targetNodeId, priority, task.toUpperCase(), context ?? null, from_session, effectiveNetId ?? null, metaJsonWithParent]/' server/src/tools.ts
witness task-body server/src/tools.ts 9 "worker-1 wrong task envelope"
sed -i 's/^          \[id, replyDeliveryAlias, replyTargetNodeId, text, from_session, in_reply_to ?? null, effectiveNetId ?? null, metaJson\]$/          [id, replyDeliveryAlias, replyTargetNodeId, text, replyDeliveryAlias, in_reply_to ?? null, effectiveNetId ?? null, metaJson]/' server/src/tools.ts
witness reply-sender server/src/tools.ts 11 "commander wrong reply envelope"
sed -i 's/^  if (!nodeBroadcastAllowed(id)) return { reason: "broadcast_not_granted" };$/  if (false) return { reason: "broadcast_not_granted" };/' server/src/node-permissions.ts
witness broadcast-grant server/src/node-permissions.ts 17 "worker broadcast permission"
sed -i 's/^        if (!deps\.isActive(t\.alias, netId)) continue;$/        if (t.alias === "worker-2") continue;/' server/src/broadcast-fanout.ts
witness broadcast-count server/src/broadcast-fanout.ts 18 "broadcast fan-out"
sed -i 's/^          \[id, t\.alias, t\.node_id ?? null, message, fromSession, netId\],$/          [id, t.alias, t.node_id ?? null, message, "hub", netId],/' server/src/broadcast-fanout.ts
witness broadcast-sender server/src/broadcast-fanout.ts 19 "worker-1 wrong broadcast envelope"
sed -i 's/^          const updateParams: any\[\] = \[replyStatus, text, replyTaskMetaJson, in_reply_to\];$/          const updateParams: any[] = [replyStatus, text.toUpperCase(), replyTaskMetaJson, in_reply_to];/' server/src/tools.ts
witness result server/src/tools.ts 22 "task record for worker-1"
sed -i 's/^      if (replyLogged && in_reply_to) logTaskEvent(in_reply_to, null, replyStatus, from_session, text\.slice(0, 200));$/      if (replyLogged \&\& in_reply_to \&\& from_session !== "worker-2") logTaskEvent(in_reply_to, null, replyStatus, from_session, text.slice(0, 200));/' server/src/tools.ts
witness events server/src/tools.ts 23 "event sequence for worker-2"

run_case restored >restored.log 2>&1 || { cat restored.log; exit 1; }
cmp positive.log restored.log
echo "RESULT: PASS (8 steps, 25 checks, 11/11 mutations, restored green)"
