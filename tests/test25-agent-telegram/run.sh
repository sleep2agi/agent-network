#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
source "$here/../lib/safe-rm.sh"
umask 077
unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_@}" "${!TELEGRAM_@}" "${!OPENAI_@}" "${!ANTHROPIC_@}" GH_TOKEN GITHUB_TOKEN DATABASE_URL SAFE_RM_ALLOW_PREFIXES
work=$(mktemp -d /tmp/test25.XXXXXXXX)
cleanup() {
  local rc=$?
  safe_rm_rf "$work" || { if (( rc == 0 )); then rc=1; fi; }
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Only the two CLI source trees are writable. Keep dependencies and Hub immutable.
cd "$work"
ln -s /workspace/contracts contracts
ln -s /workspace/server server
for pkg in agent-network agent-node; do
  mkdir "$pkg"
  cp -R "/workspace/$pkg"/{src,package.json} "$pkg/"
  ln -s "/workspace/$pkg/node_modules" "$pkg/node_modules"
done
cp -R /workspace/agent-network/bin agent-network/
cp "$here/loopback.ts" .
openssl req -x509 -nodes -newkey rsa:2048 -keyout mock.key -out mock.crt -days 1 \
  -subj "/CN=localhost" -addext "subjectAltName=IP:127.0.0.1" >/dev/null 2>&1

run_case() {
  local dir="$work/$1"
  mkdir -p "$dir"/{home,tmp,uploads} || return 2
  (cd "$dir" && exec env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$dir/home" TMPDIR="$dir/tmp" \
    timeout -k 5s 60s python3 -I -B "$here/channel.py")
}

run_case positive >positive.log 2>&1 || { cat positive.log; exit 1; }
cat positive.log
[[ $(grep -c '^PASS ' positive.log) == 19 ]]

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

sed -i 's/targetNetworkId, node_name: id, node_id: profile\.node_id/targetNetworkId, node_name: id + "-other", node_id: profile.node_id/' agent-network/bin/cli.ts
witness identity agent-network/bin/cli.ts 5 "node identity or scope"
sed -i 's/mkdirSync(join(channelDir, "inbox"), { recursive: true });/mkdirSync(join(channelDir, "wrong"), { recursive: true });/' agent-network/bin/cli.ts
witness inbox agent-network/bin/cli.ts 7 "channel files"
sed -i 's/atomicWritePrivateFile(envPath, `TELEGRAM_BOT_TOKEN=/writeFileSync(envPath, `TELEGRAM_BOT_TOKEN=/' agent-network/bin/cli.ts
witness permissions agent-network/bin/cli.ts 8 "channel mode"
sed -i 's/allowFrom: \[allowId\],/allowFrom: ["*"],/' agent-network/bin/cli.ts
witness allowlist agent-network/bin/cli.ts 10 "Telegram access policy"
sed -i 's/attachChannel(storedProfile, "telegram");/attachChannel(storedProfile, "other");/' agent-network/bin/cli.ts
witness attachment agent-network/bin/cli.ts 11 "channel attachment changed identity or channels"
sed -i 's/if (!profile\.channels\.includes(channel)) profile\.channels\.push(channel);/profile.channels.push(channel);/' agent-network/bin/cli.ts
witness repeat agent-network/bin/cli.ts 12 "repeated registration"
sed -i 's/log(`Telegram bot: @${me\.username} (${me\.first_name})`);/log(`Telegram bot: @wrong (${me.first_name})`);/' agent-node/src/cli.ts
witness bot-name agent-node/src/cli.ts 13 "Telegram startup log"
sed -i 's/const me = await telegramJson(tg, "getMe", {});/const me = { username: "fakebot", first_name: "Fake Bot" };/' agent-node/src/cli.ts
witness get-me agent-node/src/cli.ts 14 "HTTPS bootstrap"
sed -i 's/senderId: telegramUserId(msg),/senderId: "unknown",/' agent-node/src/cli.ts
witness sender agent-node/src/cli.ts 15 "non-member sender"
sed -i 's/JSON\.stringify({ offset: tg\.offset })/JSON.stringify({ offset: tg.offset + 1 })/' agent-node/src/cli.ts
witness cursor agent-node/src/cli.ts 16 "poll cursor"
sed -i 's/const channelSpecs = RESOLVED_CHANNELS\.effectiveChannels;/const channelSpecs = [];/' agent-node/src/cli.ts
witness advertisement agent-node/src/cli.ts 17 "online Telegram status"
sed -i 's/^  await reportStatus("offline")\.catch(() => {});$/  await reportStatus("idle").catch(() => {});/' agent-node/src/cli.ts
witness shutdown agent-node/src/cli.ts 18 "offline on shutdown"

run_case restored >restored.log 2>&1 || { cat restored.log; exit 1; }
cmp positive.log restored.log
echo "RESULT: PASS (9 steps, 19 checks, 12/12 mutations, restored green)"
