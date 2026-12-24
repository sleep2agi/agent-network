#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
source "$here/../lib/safe-rm.sh"
umask 077
unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_@}" "${!ANTHROPIC_@}" "${!OPENAI_@}" "${!OPENCODE_@}" GH_TOKEN GITHUB_TOKEN DATABASE_URL SAFE_RM_ALLOW_PREFIXES
work=$(mktemp -d /tmp/test-preset.XXXXXXXX)
cleanup() {
  local rc=$?
  safe_rm_rf "$work" || { if (( rc == 0 )); then rc=1; fi; }
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# The image stays pristine. All writes, including the mutations, are private to this run.
cd "$work"
ln -s /workspace/contracts contracts
ln -s /workspace/server server
mkdir -p agent-node agent-network tests/preset
cp -R /workspace/agent-node/src agent-node/
cp -R /workspace/agent-network/{bin,src,package.json} agent-network/
ln -s /workspace/agent-network/node_modules agent-network/node_modules
cp "$here/harness.ts" tests/preset/

unit() {
  local dir="$work/$1" count
  mkdir -p "$dir"/{home,tmp}
  # One negative fixture explicitly creates a 0644 file. Do not mask it to 0600.
  (cd agent-network && umask 022 && exec env -i PATH="$PATH" HOME="$dir/home" TMPDIR="$dir/tmp" \
    timeout -k 3s 60s bun test src/opencode-pin.test.ts src/opencode-preset.test.ts) >"$dir/unit.log" 2>&1 || {
      grep -E '^\(fail\)|^Ran |^ [0-9]+ (fail|pass|skip)$' "$dir/unit.log" >&2 || true
      exit 1
    }
  count=$(awk '$2 == "pass" {print $1}' "$dir/unit.log")
  [[ "$count" =~ ^[0-9]+$ && "$count" -ge 31 ]]
  grep -Eq '^ *0 fail$' "$dir/unit.log"
  grep -Fq "Ran $count tests across 2 files." "$dir/unit.log"
  echo "PASS S1 $count tests in 2 files"
}

run_case() {
  local dir="$work/$1"
  mkdir -p "$dir"/{home,tmp} || return 2
  (cd "$dir" && exec env -i PATH="$PATH" HOME="$dir/home" TMPDIR="$dir/tmp" \
    timeout -k 3s 60s bun --no-install "$work/tests/preset/harness.ts")
}

unit units >units.log
cat units.log
run_case positive >positive.log 2>&1 || { cat positive.log; exit 1; }
cat positive.log
[[ $(grep -c '^PASS ' positive.log) == 23 ]]

# A kill must replace the expected PASS line with its FAIL and stop there.
# A no-op, unrelated assertion failure, timeout or crash is not a witness.
witness() {
  local name=$1 src=$2 expected=$3 rc=0 log="$1.log" line
  local original="/workspace/$src"
  diff "$original" "$src" >change.diff || rc=$?
  if [[ $rc != 1 || $(grep -c '^< ' change.diff) != 1 || $(grep -c '^> ' change.diff) != 1 ]]; then
    echo "FAIL: $name did not mutate exactly one line" >&2
    exit 1
  fi
  line=$(grep -nFx "PASS $expected" positive.log | cut -d: -f1)
  head -n "$((line-1))" positive.log >expected.log
  echo "FAIL: $expected" >>expected.log
  rc=0
  run_case "$name" >"$log" 2>&1 || rc=$?
  cp "$original" "$src"
  cmp "$original" "$src"
  if [[ $rc != 1 ]] || ! cmp -s expected.log "$log"; then
    echo "FAIL: unexpected $name result (rc=$rc)" >&2
    cat "$log" >&2
    exit 1
  fi
  echo "WITNESSED-RED: $name - $expected"
}

sed -i 's/^  atomicWritePrivateFile(authPath, body, "OpenCode auth file");$/& require("fs").chmodSync(authPath, 0o640);/' agent-network/src/opencode-preset.ts
witness mode agent-network/src/opencode-preset.ts "S2 owner-only auth.json 0600"
sed -i 's/^  const body = buildAuthJsonBody(preset, apiKey);$/  const body = buildAuthJsonBody(preset, apiKey + "-changed");/' agent-network/src/opencode-preset.ts
witness payload agent-network/src/opencode-preset.ts "S2 exact auth payload"
sed -i 's/^    OPENCODE_DEFAULT_DISABLED_TOOLS\.map((tool) => \[tool, false\] as const),$/    OPENCODE_DEFAULT_DISABLED_TOOLS.map((tool) => [tool, true] as const),/' agent-network/src/opencode-preset.ts
witness tools agent-network/src/opencode-preset.ts "S2 tools disabled"
sed -i 's/^    external_directory: "deny",$/    external_directory: "ask",/' agent-network/src/opencode-preset.ts
witness permissions agent-network/src/opencode-preset.ts "S2 default permissions denied"
sed -i 's/^  if (toolName === "Read" || toolName === "Glob") {$/  if (toolName === "Glob") {/' agent-node/src/feishu-tool-deny.ts
witness read agent-node/src/feishu-tool-deny.ts "S3 Read blocks auth.json"
sed -i 's/^    const raw: string = toolInput\.file_path || toolInput\.pattern || "";$/    const raw: string = toolInput.file_path || "";/' agent-node/src/feishu-tool-deny.ts
witness glob agent-node/src/feishu-tool-deny.ts "S3 Glob blocks auth.json"
sed -i 's/^  if (version !== OPENCODE_BUILTIN_PIN) {$/  if (version === OPENCODE_BUILTIN_PIN) {/' agent-network/bin/cli.ts
witness pin agent-network/bin/cli.ts "S4 no npm for unvetted version"

unit restored-units >restored-units.log
cmp units.log restored-units.log
run_case restored >restored.log 2>&1 || { cat restored.log; exit 1; }
cmp positive.log restored.log
echo "RESULT: PASS (23 checks, 7/7 mutations, restored green)"
