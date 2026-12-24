#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
unset SAFE_RM_ALLOW_PREFIXES TMUX TMUX_PANE
source "$here/../lib/safe-rm.sh"
umask 077
work=$(mktemp -d /tmp/test227.XXXXXXXX)
cleanup() {
  local rc=$?
  safe_rm_rf "$work" || { if (( rc == 0 )); then rc=1; fi; }
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# No inherited credentials, tmux sockets, provider settings or user config.
clean=(env -i PATH=/usr/local/bin:/usr/bin:/bin TERM=xterm-256color LANG=C.UTF-8)
mkdir "$work/unit"
cd /workspace
test "$("${clean[@]}" HOME="$work/unit" opencode --version)" = "$OPENCODE_VERSION_UNDER_TEST"
echo "OpenCode $OPENCODE_VERSION_UNDER_TEST, Bun $(bun --version), Node $(node -v), $(tmux -V)"

# Layer 0 includes the real Node/undici timeout regression. No skips.
for file in agent-node/src/runtime/opencode-copresence/{runtime,inbox-wiring}.test.ts \
    agent-node/src/runtime/inbox-drain-lane.test.ts agent-node/src/util/single-flight.test.ts \
    agent-network/src/opencode-copresence-cli.test.ts; do
  log="$work/$(basename "$file").log"
  "${clean[@]}" HOME="$work/unit" TMPDIR="$work/unit" ANET_TEST_REQUIRE_REAL_NODE=1 \
    timeout -k 5s 180s bun --no-install test "$file" >"$log" 2>&1 || {
    echo "FAIL: $file" >&2
    grep -E '^\(fail\) |^[[:space:]]*[[:digit:]]+ (pass|skip|fail)' "$log" >&2 || true
    exit 1
  }
  grep -Eq '^ +[1-9][0-9]* pass$' "$log"
  grep -Eq '^ +0 fail$' "$log"
  if grep -Eq 'SKIP-LOUD|^ +[1-9][0-9]* skip|^\(skip\)' "$log"; then echo "FAIL: $file skipped"; exit 1; fi
  echo "UNIT $file: $(awk '/^[[:space:]]*[0-9]+ pass$/ {print $1}' "$log") pass"
done

# Layers 1–5 use pristine per-case state and a private copy of the runtime.
cd "$work"
ln -s /workspace/contracts contracts
ln -s /workspace/server server
mkdir -p agent-node
cp -R /workspace/agent-node/{src,package.json} agent-node/
ln -s /workspace/agent-node/node_modules agent-node/node_modules
cp "$here"/{harness,model}.ts .

run_case() {
  local dir="$work/$1"
  mkdir "$dir" || return 2
  "${clean[@]}" HOME="$dir" TMPDIR="$dir" OPENCODE_VERSION_UNDER_TEST="$OPENCODE_VERSION_UNDER_TEST" \
    timeout -k 5s 180s bun --no-install "$work/harness.ts"
}

run_case positive >positive.log 2>&1 || { grep -E '^(ERROR|FAIL):' positive.log; exit 1; }
grep '^PASS ' positive.log
[[ $(grep -c '^PASS ' positive.log) == 35 ]]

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

sed -i 's/OPENCODE_PURE: "1",/OPENCODE_PURE: "0",/' agent-node/src/runtime/opencode-acp/child-env.ts
witness discovery agent-node/src/runtime/opencode-acp/child-env.ts 0 "safe discovery"
sed -i 's/tools: toolMap(false),/tools: {},/' agent-node/src/runtime/opencode-acp/child-env.ts
witness policy agent-node/src/runtime/opencode-acp/child-env.ts 1 "safe config"
sed -i 's/chmodSync(path, 0o700);/chmodSync(path, 0o600);/' agent-node/src/runtime/opencode-copresence/runtime.ts
witness mode agent-node/src/runtime/opencode-copresence/runtime.ts 2 "private launcher"
sed -i 's/^      created\.id,$/      "ses_wrong",/' agent-node/src/runtime/opencode-copresence/runtime.ts
witness session agent-node/src/runtime/opencode-copresence/runtime.ts 3 "safe attach"
sed -i 's/headers: { Authorization: `Bearer {env:${OPENCODE_COMMHUB_TOKEN_ENV}}` },/headers: {},/' agent-node/src/runtime/opencode-copresence/runtime.ts
witness auth agent-node/src/runtime/opencode-copresence/runtime.ts 5 "safe MCP authentication"
sed -i 's/message: visibleSender ? `\[来自 ${visibleSender}\] ${message}` : message,/message: "hidden",/' agent-node/src/runtime/opencode-copresence/runtime.ts
witness notice agent-node/src/runtime/opencode-copresence/runtime.ts 6 "safe notice"
sed -i 's/^        rmSync(attachScriptPath, { force: true });$/        void attachScriptPath;/' agent-node/src/runtime/opencode-copresence/runtime.ts
witness cleanup agent-node/src/runtime/opencode-copresence/runtime.ts 7 "safe launcher removed"
sed -i 's/config\.tools = { \.\.\.(config\.tools ?? {}), "commhub_\*": true };/config.tools = { ...(config.tools ?? {}), "commhub_*": false };/' agent-node/src/runtime/opencode-copresence/runtime.ts
witness declaration agent-node/src/runtime/opencode-copresence/runtime.ts 9 "MCP tool declaration"
sed -i 's/permission\["commhub_\*"\] = "allow";/permission["commhub_*"] = "deny";/' agent-node/src/runtime/opencode-copresence/runtime.ts
witness delivery agent-node/src/runtime/opencode-copresence/runtime.ts 21 "outbound delivery"
sed -i 's/const replyText = parseMessageReply(message);/const replyText = "";/' agent-node/src/runtime/opencode-copresence/runtime.ts
witness receipt agent-node/src/runtime/opencode-copresence/runtime.ts 22 "outbound receipt"

run_case restored >restored.log 2>&1 || { grep -E '^(ERROR|FAIL):' restored.log; exit 1; }
cmp positive.log restored.log
echo "OVERALL: PASS"
echo "RESULT: PASS (5 unit files, 35 checks, 10/10 mutations, restored green)"
