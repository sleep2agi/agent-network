#!/usr/bin/env bash
# Real Hub upload -> SSE -> agent-node -> Claude SDK query (#259 Y, Refs #1532).
set -euo pipefail
umask 077
unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_GITHUB_@}" "${!ANTHROPIC_@}" "${!CLAUDE_@}" \
  GH_TOKEN GITHUB_TOKEN OPENAI_API_KEY DATABASE_URL SAFE_RM_ALLOW_PREFIXES
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$here/../.." && pwd)
sh "$repo/tests/lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
source "$repo/tests/lib/safe-rm.sh"

hub=http://127.0.0.1:9673
work=$(mktemp -d /tmp/test673.XXXXXXXX)
src="$work/agent-node/src/cli.ts"
backup="$work/cli.ts.orig"
hub_pid="" node_pid=""
fail() { echo "FAIL: $*" >&2; exit 1; }

stop_group() {
  local pid=$1
  [[ -n "$pid" ]] || return 0
  kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  for _ in {1..30}; do
    kill -0 -- "-$pid" 2>/dev/null || break
    sleep 0.1
  done
  kill -KILL -- "-$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  for _ in {1..20}; do
    kill -0 -- "-$pid" 2>/dev/null || return 0
    sleep 0.1
  done
  echo "FAIL: process group $pid survived cleanup" >&2
  return 1
}

restore() { cp "$backup" "$src" && cmp -s "$src" "$repo/agent-node/src/cli.ts"; }
cleanup() {
  local rc=$? failed=0
  stop_group "$node_pid" || failed=1
  stop_group "$hub_pid" || failed=1
  if [[ -f "$backup" ]]; then restore || failed=1; fi
  safe_rm_rf "$work" || failed=1
  if (( rc == 0 )); then rc=$failed; fi
  if (( rc == 0 )); then echo "RESULT: PASS"; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Never mutate the checkout. Keep the locked dependencies and SDK resolution.
export HOME="$work/home" TMPDIR="$work/tmp"
cd "$work"
mkdir "$HOME" "$TMPDIR" agent-node uploads
cp -a "$repo/agent-node/"{src,package.json,tsconfig.json} agent-node/
ln -s "$repo/agent-node/node_modules" agent-node/node_modules
ln -s "$repo/contracts" "$repo/server" .
cp "$src" "$backup"

http() { curl -q --noproxy '*' -fsS --max-time 5 "$@"; }
api() { http -H "Authorization: Bearer $user_token" "$@"; }
json=(-H 'Content-Type: application/json' --data-binary @-)
await() {
  local pid=$1 label=$2
  shift 2
  for _ in {1..120}; do
    kill -0 "$pid" 2>/dev/null || fail "$label process exited"
    if "$@" >/dev/null 2>&1; then return; fi
    sleep 0.25
  done
  fail "timeout waiting for $label"
}

(cd "$repo/server" && exec setsid env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" \
  PORT=9673 HOST=127.0.0.1 NODE_ENV=test \
  COMMHUB_DB="$work/hub.db" COMMHUB_UPLOADS_DIR="$work/uploads" \
  bun src/index.ts >"$work/hub.log" 2>&1) &
hub_pid=$!
await "$hub_pid" health http "$hub/health"
registered=$(jq -n --arg pw "Aa1!$(cat /proc/sys/kernel/random/uuid)" \
  '{username:"t673admin",password:$pw,email:"t673@test.local"}' |
  http "$hub/api/auth/register" "${json[@]}") || fail "user registration"
user_token=$(jq -er '.token | select(startswith("utok_"))' <<<"$registered") || fail "user token"
net=$(jq -er '.network_id | select(startswith("net_"))' <<<"$registered") || fail "network"
api "$hub/api/auth/me" | jq -e --arg n "$net" 'any(.networks[]; .network_id == $n)' >/dev/null \
  || fail "network membership"

png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
printf '%s' "$png" | base64 -d >pixel.png
file_id=$(api "$hub/api/upload" -F "file=@pixel.png;type=image/png" |
  jq -er '.file_id | select(type == "string" and length > 0)') || fail "PNG upload"
echo "PASS V3 registration, network membership and PNG upload"

online() {
  api "$hub/api/status?network_id=$net&include_node_id=1" |
    jq -e --arg name "$1" --arg id "$2" \
      'any(.sessions[]; .alias == $name and .node_id == $id and .status == "idle")'
}
replied() {
  api "$hub/api/tasks?network_id=$net&task_id=$1" |
    jq -e --arg id "$1" --arg node "$2" \
      'any(.tasks[]; .task_id == $id and .to_node_id == $node and .status == "replied")'
}

# One bound identity and capture per turn. Require a real reply, even on mutants.
turn() {
  local phase=$1 capable=$2 attach=$3 name="t673-$1" id="n_t673_$1" node_token tid
  marker="task-$phase"
  capture="$work/$phase/capture.json"
  mkdir "$phase"
  node_token=$(jq -n --arg n "$net" --arg a "$name" --arg id "$id" \
    '{network_id:$n,node_name:$a,node_id:$id}' | api "$hub/api/auth/node-token" "${json[@]}" |
    jq -er --arg id "$id" 'select(.node_id == $id) | .token | select(startswith("ntok_"))') \
    || fail "$phase node token"
  jq -n --arg n "$net" --arg a "$name" --arg id "$id" --arg h "$hub" \
    --arg t "$node_token" --argjson capable "$capable" \
    '{network_id:$n,alias:$a,node_name:$a,node_id:$id,hub:$h,token:$t,
      runtime:"claude-agent-sdk",model:"claude-sonnet-4-6",flags:{modelImageCapable:$capable}}' \
    >"$phase/config.json"
  (cd "$phase" && exec setsid env -i PATH="$PATH" HOME="$PWD" TMPDIR="$TMPDIR" \
    REPO="$repo" TEST673_CAPTURE_FILE="$capture" \
    ANTHROPIC_API_KEY=test-only-placeholder bun --preload "$here/sdk-stub-preload.ts" "$src" \
    --alias "$name" --config "$PWD/config.json" >node.log 2>&1) &
  node_pid=$!
  await "$node_pid" "$phase registration" online "$name" "$id"
  tid=$(jq -n --arg n "$net" --arg a "$name" --arg text "$marker" --arg f "$file_id" --argjson image "$attach" \
    '{network_id:$n,alias:$a,priority:"normal",task:$text} +
     (if $image then {attachments:[{type:"file",file_id:$f,mime:"image/png",name:"pixel.png"}]} else {} end)' |
    api "$hub/api/task" "${json[@]}" |
    jq -er 'select(.ok and .task_id == .message_id) | .message_id | select(type == "string" and length > 0)') \
    || fail "$phase dispatch"
  await "$node_pid" "$phase reply" replied "$tid" "$id"
  stop_group "$node_pid"
  node_pid=""
  # A failed download would also yield a string when the gate is closed.
  if [[ "$attach" == true ]]; then
    local cache=("$phase/.anet/cache/attachments/$name/"*.png)
    [[ ${#cache[@]} == 1 ]] && cmp -s pixel.png "${cache[0]}" || fail "$phase PNG not downloaded intact"
  fi
  jq -e '.kind == "string" or .kind == "async-iterable"' "$capture" >/dev/null \
    || fail "$phase missing or invalid SDK capture"
}

image_prompt() {
  jq -e --arg png "$png" '
    .kind == "async-iterable" and .message_count == 1 and .first_message_type == "user" and
    .image_block_count == 1 and (.blocks | length) == 2 and
    (.blocks[0] | .type == "image" and .source_type == "base64" and .media_type == "image/png"
      and .data_len == ($png | length) and .data_b64 == $png) and
    .blocks[1].type == "text" and (.blocks[1].text_preview | length > 0)
  ' "$capture" >/dev/null &&
    jq -er '.blocks[0].data_b64' "$capture" | base64 -d | cmp -s pixel.png -
}
string_prompt() {
  jq -e --arg marker "$marker" '
    .kind == "string" and (.textPreview | contains($marker)) and
    ((has("image_block_count") | not) or .image_block_count == 0) and
    ([.blocks[]? | select(.type == "image")] | length) == 0
  ' "$capture" >/dev/null
}

green=0 red=0
pass() { green=$((green + 1)); echo "PASS $1"; }
witness() {
  restore
  red=$((red + 1))
  echo "WITNESSED-RED: $1"
}

turn enabled true true
image_prompt || fail "expected PNG bytes and text in the user message"
pass "enabled: one base64 image/png block (byte-identical) plus text"
turn text-only true false
string_prompt || fail "text-only prompt shape or task marker"
pass "text-only: string with original task marker"
turn disabled false true
string_prompt || fail "modelImageCapable=false must keep text without image blocks"
pass "disabled: modelImageCapable=false, download verified, string with zero image blocks"

# Require a changed, unique dispatch anchor and a live query of the opposite shape.
changed() {
  if cmp -s "$backup" "$src" || [[ $(grep -Fc "$1" "$backup") != 1 ]] || grep -Fq "$1" "$src"; then
    fail "mutation did not remove exactly one anchor"
  fi
  grep -Fq "$2" "$src" || fail "missing mutation replacement"
}
sed -i 's/return await processWithClaude(task, from, images, evidence);/return await processWithClaude(task, from, undefined, evidence);/' agent-node/src/cli.ts
changed 'return await processWithClaude(task, from, images, evidence);' 'return await processWithClaude(task, from, undefined, evidence);'
turn drop-images true true
if image_prompt; then fail "dropping images stayed green"; fi
string_prompt || fail "dropping images did not yield the same task as a string"
witness "drop-images (evidence preserved, live string instead of image)"

sed -i 's/if (hasImages && modelImageCapable) {/if (hasImages) {/' agent-node/src/cli.ts
changed 'if (hasImages && modelImageCapable) {' 'if (hasImages) {'
turn bypass-gate false true
if string_prompt; then fail "bypassing the capability gate stayed green"; fi
image_prompt || fail "bypass did not deliver the original PNG and text"
witness "bypass-gate (modelImageCapable=false leaked the byte-identical PNG)"
[[ $green == 3 && $red == 2 ]] || fail "incomplete coverage"
echo "green=$green/3 mutation_red=$red/2 source_restored=yes"
