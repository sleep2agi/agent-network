#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
source "$here/../lib/safe-rm.sh"
umask 077
unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_@}" "${!ANTHROPIC_@}" "${!OPENAI_@}" "${!OPENCODE_@}" GH_TOKEN GITHUB_TOKEN DATABASE_URL SAFE_RM_ALLOW_PREFIXES
work=$(mktemp -d /tmp/test-registration.XXXXXXXX)
cleanup() {
  local rc=$?
  safe_rm_rf "$work" || { if (( rc == 0 )); then rc=1; fi; }
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Only the private source copies are mutated. Use the untouched package for the supervised launch.
cd "$work"
ln -s /workspace/contracts contracts
mkdir -p agent-network agent-node server tests/pr1
for pkg in agent-network agent-node server; do
  cp -R "/workspace/$pkg"/{src,package.json} "$pkg/"
  ln -s "/workspace/$pkg/node_modules" "$pkg/node_modules"
done
cp -R /workspace/agent-network/bin agent-network/
cp "$here/harness.ts" tests/pr1/

unit() {
  local dir="$work/$1" count
  mkdir -p "$dir"/{home,tmp}
  (cd agent-network && exec env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$dir/home" TMPDIR="$dir/tmp" \
    timeout -k 3s 60s bun test src/normalize-runtime.test.ts) >"$dir/unit.log" 2>&1 || {
      grep -E '^\(fail\)|^Ran |^ [0-9]+ (fail|pass|skip)$' "$dir/unit.log" >&2 || true
      exit 1
    }
  count=$(awk '$2 == "pass" {print $1}' "$dir/unit.log")
  [[ "$count" =~ ^[0-9]+$ && "$count" -ge 32 ]]
  grep -Eq '^ *0 fail$' "$dir/unit.log"
  grep -Fq "Ran $count tests across 1 file." "$dir/unit.log"
  echo "PASS S1 $count normalize-runtime unit tests"
}

run_case() {
  local dir="$work/$1"
  mkdir -p "$dir"/{home,tmp} || return 2
  (cd "$dir" && exec env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$dir/home" TMPDIR="$dir/tmp" \
    timeout -k 3s 120s bun --no-install "$work/tests/pr1/harness.ts")
}

unit units >units.log
cat units.log
run_case positive >positive.log 2>&1 || { cat positive.log; exit 1; }
cat positive.log
[[ $(grep -c '^PASS ' positive.log) == 24 ]]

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

sed -i 's/^  if (runtime === "opencode" || runtime === "opencode-cli") return "opencode-cli";$/  if (runtime === "opencode-cli") return "opencode-cli";/' agent-network/src/normalize-runtime.ts
witness alias agent-network/src/normalize-runtime.ts "S1 short alias"
sed -i 's/^    { value: "opencode-cli", name: "opencode-cli .*$/    { value: "missing", name: "missing" },/' agent-network/bin/cli.ts
witness wizard agent-network/bin/cli.ts "S2 wizard choice"
sed -i 's/^  if (!binding) {$/  if (!binding \&\& candidate.runtime !== "opencode-cli") {/' agent-network/bin/cli.ts
witness binding agent-network/bin/cli.ts "S3 missing binding rejected"
sed -i 's/^  return `npm install -g opencode-ai@\${version}`;$/  return "npm install -g opencode-ai";/' agent-network/src/opencode-pin.ts
witness hint agent-network/src/opencode-pin.ts "S3 exact install hint"
sed -i 's/^  : `agent-node:\${RUNTIME}`;$/  : "agent-node:opencode-cli";/' agent-node/src/cli.ts
witness identity agent-node/src/cli.ts "S4 direct agent identity"
sed -i 's/^    opencode: "opencode-cli",$/    opencode: "codex-sdk",/' server/src/runtime-label.ts
witness projection server/src/runtime-label.ts "S4 direct Hub runtime"
sed -i 's/^  await reportStatus("offline")\.catch(() => {});$/  await reportStatus("idle").catch(() => {});/' agent-node/src/cli.ts
witness shutdown agent-node/src/cli.ts "S4 direct offline"
sed -i 's/^        if (child\.pid) writeFileSync(pidFile, String(child\.pid));$/        void 0;/' agent-network/bin/cli.ts
witness pid agent-network/bin/cli.ts "S4 supervised PID"
sed -i 's/^    return normalizeRuntimeStrict(profileOrRuntime);$/    return normalizeRuntime(profileOrRuntime);/' agent-network/bin/cli.ts
witness strict agent-network/bin/cli.ts "S5 unknown runtime rejected"

unit restored-units >restored-units.log
cmp units.log restored-units.log
run_case restored >restored.log 2>&1 || { cat restored.log; exit 1; }
cmp positive.log restored.log
echo "RESULT: PASS (24 checks, 9/9 mutations, restored green)"
