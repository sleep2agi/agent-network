#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
source "$here/../lib/safe-rm.sh"
umask 077
unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_@}" "${!ANTHROPIC_@}" "${!OPENAI_@}" "${!TELEGRAM_@}" "${!CLAUDE_@}" GH_TOKEN GITHUB_TOKEN DATABASE_URL SAFE_RM_ALLOW_PREFIXES
work=$(mktemp -d /tmp/test-telegram.XXXXXXXX)
cleanup() {
  local rc=$?
  safe_rm_rf "$work" || { if (( rc == 0 )); then rc=1; fi; }
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Service files, logs, TLS key and mutable sources stay under one private /tmp tree.
cd "$work"
ln -s /workspace/contracts contracts
ln -s /workspace/server server
mkdir -p agent-node tests/telegram
cp -R /workspace/agent-node/{src,package.json} agent-node/
ln -s /workspace/agent-node/node_modules agent-node/node_modules
cp "$here"/{harness,provider}.ts tests/telegram/
openssl req -x509 -nodes -newkey rsa:2048 -keyout mock.key -out mock.crt -days 1 \
  -subj "/CN=localhost" -addext "subjectAltName=IP:127.0.0.1" >/dev/null 2>&1

unit() {
  local dir="$work/$1" count
  mkdir -p "$dir"/{home,tmp}
  (cd agent-node && exec env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$dir/home" TMPDIR="$dir/tmp" \
    timeout -k 3s 60s bun test src/util/access-resolve.test.ts) >"$dir/unit.log" 2>&1 || {
      grep -E '^\(fail\)|^Ran |^ [0-9]+ (fail|pass|skip)$' "$dir/unit.log" >&2 || true
      exit 1
    }
  count=$(awk '$2 == "pass" {print $1}' "$dir/unit.log")
  [[ "$count" =~ ^[0-9]+$ && "$count" -ge 44 ]]
  grep -Eq '^ *0 fail$' "$dir/unit.log"
  grep -Fq "Ran $count tests across 1 file." "$dir/unit.log"
  echo "PASS S1 $count access-resolve unit tests"
}

run_case() {
  local dir="$work/$1"
  mkdir -p "$dir"/{home,tmp} || return 2
  (cd "$dir" && exec env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$dir/home" TMPDIR="$dir/tmp" \
    timeout -k 3s 120s bun --no-install "$work/tests/telegram/harness.ts" "$1")
}

unit units >units.log
cat units.log
run_case positive >positive.log 2>&1 || { cat positive.log; exit 1; }
cat positive.log
[[ $(grep -c '^PASS ' positive.log) == 22 ]]
run_case packaged >packaged.log 2>&1 || { cat packaged.log; exit 1; }
cmp positive.log packaged.log
echo "PACKAGED: PASS (identical checks)"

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

sed -i 's/^  if (!telegramAllowed(tg\.channel, msg)) return;$/  void 0;/' agent-node/src/cli.ts
witness bypass agent-node/src/cli.ts "S7 blocked senders ignored"
sed -i 's/^  if (id && list\.includes(id)) {$/  if (false) {/' agent-node/src/util/access-resolve.ts
witness drop-id agent-node/src/util/access-resolve.ts "S6 allowed private task"
sed -i 's/^    senderId: telegramUserId(msg),$/    senderId: String(msg.chat.id),/' agent-node/src/cli.ts
witness sender agent-node/src/cli.ts "S6 allowed group sender"
sed -i 's/^      text: chunks\[i\],$/      text: "group reply",/' agent-node/src/cli.ts
witness payload agent-node/src/cli.ts "S8 private error reply"
sed -i 's/^  const chatId = msg\.chat?\.id;$/  const chatId = msg.from.id;/' agent-node/src/cli.ts
witness recipient agent-node/src/cli.ts "S8 group reply destination"
sed -i 's/^    await telegramSend(tg, chatId, result\.text, messageId);$/    await telegramSend(tg, chatId, result.text, messageId + 1);/' agent-node/src/cli.ts
witness thread agent-node/src/cli.ts "S8 reply threads"
sed -i 's/^  await reportStatus("offline")\.catch(() => {});$/  await reportStatus("idle").catch(() => {});/' agent-node/src/cli.ts
witness shutdown agent-node/src/cli.ts "initial offline"
sed -i 's/^    if (state\.offset) { tg\.offset = state\.offset; .*$/    if (state.offset) { tg.offset = 0; }/' agent-node/src/cli.ts
witness resume agent-node/src/cli.ts "S9 resume from saved offset"
sed -i 's/^    allowFrom: channel\.allowFromRaw,$/    allowFrom: channel.allowFromRaw ?? ["*"],/' agent-node/src/cli.ts
witness fail-open agent-node/src/cli.ts "S9 missing allowlist denies"

unit restored-units >restored-units.log
cmp units.log restored-units.log
run_case restored >restored.log 2>&1 || { cat restored.log; exit 1; }
cmp positive.log restored.log
echo "RESULT: PASS (22 checks, 9/9 mutations, restored green)"
