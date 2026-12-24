#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
unset SAFE_RM_ALLOW_PREFIXES
source "$here/../lib/safe-rm.sh"
umask 077
work=$(mktemp -d /tmp/test19.XXXXXXXX)
cleanup() {
  local rc=$?
  safe_rm_rf "$work" || { if (( rc == 0 )); then rc=1; fi; }
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

echo "Bun $(bun --version), Node $(node -v)"
echo "OFFLINE real Hub, MCP, SSE and agent-node with loopback model"

# Mutate only these private sources. Keep installed dependencies read-only.
cd "$work"
ln -s /workspace/contracts contracts
mkdir server agent-node
for pkg in server agent-node; do
  cp -R /workspace/"$pkg"/{src,package.json} "$pkg/"
  ln -s "/workspace/$pkg/node_modules" "$pkg/node_modules"
done
cp /workspace/agent-node/tsconfig.json agent-node/

# Each variant runs against a new Hub, DB and config. Build the real CLI
# again so a source edit cannot be hidden by a stale bundle.
run_case() {
  local dir="$work/$1" rc=0
  local clean=(env -i PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 HOME="$dir/home" TMPDIR="$dir/temp")
  mkdir -p "$dir"/{home,temp,uploads} || return 2
  rm -f agent-node/dist/cli.js || return 2
  (cd agent-node && "${clean[@]}" bun run build) >"$dir/build.log" 2>&1 || { echo "ERROR: build"; return 2; }
  (cd "$dir" && "${clean[@]}" timeout -k 10s 120s node "$here/collab.mjs") || rc=$?
  safe_rm_rf "$dir" || return 2
  return "$rc"
}

run_case positive >positive.log 2>&1 || { grep -E '^(ERROR|FAIL):' positive.log; exit 1; }
grep '^PASS ' positive.log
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
    grep -E '^(ERROR|FAIL):' "$log" >&2 || true
    exit 1
  fi
  echo "WITNESSED-RED: $name - $expected"
}

sed -i 's/^  if (isAgentRestricted(userId, networkId)) return { ok: false, error: "restricted members cannot create network tokens" };$/  if (false) return { ok: false, error: "restricted members cannot create network tokens" };/' server/src/auth.ts
witness restricted server/src/auth.ts 8 "restricted B cannot mint a node credential"
sed -i 's/if (invite\.max_uses > 0 && invite\.used_count >= invite\.max_uses)/if (invite.max_uses > 0 \&\& invite.used_count > invite.max_uses)/' server/src/auth.ts
witness reuse server/src/auth.ts 13 "invite reuse denied"
sed -i 's/pushEvent(targetAlias, { type: "new_task", inbox_count: pending?\.cnt ?? 1, priority, from: from_session,/pushEvent(targetAlias, { type: "new_message", inbox_count: pending?.cnt ?? 1, priority, from: from_session,/' server/src/tools.ts
witness event server/src/tools.ts 18 "initial new_task event"
sed -i 's/^  await reportStatus("offline")\.catch(() => {});$/  await reportStatus("idle").catch(() => {});/' agent-node/src/cli.ts
witness offline agent-node/src/cli.ts 23 "initial clean offline"
sed -i 's/return await processWithClaude(task, from, images, evidence);/return await processWithClaude(fileConfig.session ? task.toUpperCase() : task, from, images, evidence);/' agent-node/src/cli.ts
witness resumed agent-node/src/cli.ts 29 "restart exact prompt at provider"

run_case restored >restored.log 2>&1 || { grep -E '^(ERROR|FAIL):' restored.log; exit 1; }
cmp positive.log restored.log
echo "OVERALL: PASS"
echo "RESULT: PASS (33 checks, 5/5 mutations, restored green)"
