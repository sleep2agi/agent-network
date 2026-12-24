#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
source "$here/../lib/safe-rm.sh"
umask 077
unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_@}" GH_TOKEN GITHUB_TOKEN DATABASE_URL SAFE_RM_ALLOW_PREFIXES
work=$(mktemp -d /tmp/test23.XXXXXXXX)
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
    timeout -k 5s 60s python3 -I -B "$here/room.py")
}

run_case positive >positive.log 2>&1 || { cat positive.log; exit 1; }
cat positive.log
[[ $(grep -c '^PASS ' positive.log) == 33 ]]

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

sed -i 's/network_token: networkToken,/network_token: userToken,/' server/src/auth.ts
witness issuance server/src/auth.ts 2 "default network credential"
sed -i 's/channels = COALESCE(?18, sessions\.channels)/channels = sessions.channels/' server/src/tools.ts
witness channels server/src/tools.ts 10 "channel removal"
sed -i 's/fromIdentityMismatchReply(_fromIn); if (fromMismatch) return fromMismatch;$/fromIdentityMismatchReply(_fromIn); if (false) return fromMismatch;/' server/src/tools.ts
witness sender server/src/tools.ts 13 "spoofed Telegram sender"
sed -i 's/return canonical === node\.alias ?/return true ?/' server/src/inbox-caller.ts
witness inbox server/src/inbox-caller.ts 15 "foreign get_inbox"
sed -i 's/if (canonicalCaller !== canonicalAssignee) {/if (false) {/' server/src/tools.ts
witness assignee server/src/tools.ts 15 "non-owner reply accepted"
sed -i 's/^            if (replyTargetAlias !== canonicalOrigin)/            if (false)/' server/src/tools.ts
witness destination server/src/tools.ts 15 "wrong reply target accepted"
sed -i 's/priority, task, context ?? null, from_session/priority, task.slice(0, -1), context ?? null, from_session/' server/src/tools.ts
witness incoming server/src/tools.ts 16 "codex-commander wrong task envelope"
sed -i 's/replyTargetNodeId, text, from_session, in_reply_to ?? null/replyTargetNodeId, text, replyDeliveryAlias, in_reply_to ?? null/' server/src/tools.ts
witness return-path server/src/tools.ts 20 "bridge wrong reply envelope"
sed -i 's/ok: false, error: "message not found or already acknowledged"/ok: true, error: "message not found or already acknowledged"/' server/src/tools.ts
witness duplicate-ack server/src/tools.ts 21 "duplicate acknowledgement"
sed -i 's/\[replyStatus, text, replyTaskMetaJson, in_reply_to\]/[from_session === "worker-agent" ? "delivered" : replyStatus, text, replyTaskMetaJson, in_reply_to]/' server/src/tools.ts
witness peer-state server/src/tools.ts 27 "task record for worker-agent"
sed -i 's/replyDeliveryAlias, replyTargetNodeId, text, from_session, in_reply_to ?? null/replyDeliveryAlias, replyTargetNodeId, from_session === "worker-agent" ? text.slice(0, -1) : text, from_session, in_reply_to ?? null/' server/src/tools.ts
witness peer-reply server/src/tools.ts 28 "codex-commander wrong reply envelope"
sed -i 's/if (replyLogged && in_reply_to) logTaskEvent/if (replyLogged \&\& in_reply_to \&\& from_session !== "worker-agent") logTaskEvent/' server/src/tools.ts
witness peer-event server/src/tools.ts 32 "events for worker-agent"

run_case restored >restored.log 2>&1 || { cat restored.log; exit 1; }
cmp positive.log restored.log
echo "RESULT: PASS (10 steps, 33 checks, 12/12 mutations, restored green)"
