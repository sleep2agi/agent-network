#!/usr/bin/env bash
set -euo pipefail
umask 077
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
source "$here/../lib/safe-rm.sh"
unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_@}" GH_TOKEN GITHUB_TOKEN SAFE_RM_ALLOW_PREFIXES NODE_OPTIONS
work=$(mktemp -d /tmp/test535.XXXXXXXX)
cleanup() {
  local rc=$?
  safe_rm_rf "$work" || { if (( rc == 0 )); then rc=1; fi; }
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# VitePress and its prebuild write the catalog, config cache and rendered pages.
# Only the private copy is writable, including the files changed by the witnesses.
cd "$work"
export HOME="$work/home" TMPDIR="$work/tmp" LC_ALL=C.UTF-8
mkdir -p "$HOME" "$TMPDIR"
cp -R /workspace/{README.md,README.en.md,agent-network,agent-node,docs,docs-site,contracts,server} .
# Vite creates node_modules/.vite-temp next to the dependencies.
mkdir docs-site/node_modules
ln -s /opt/site/node_modules/{.bin,*} docs-site/node_modules/

pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }
check_file() {
  [[ -f "$1" && -s "$1" ]] || fail "$2"
  pass "$2"
}

# Only grep status 1 proves absence. An unreadable page or broken pattern
# must never satisfy a negative assertion or count as a mutation kill.
match() {
  local rc=0
  grep -Eq -- "$1" "$2" || rc=$?
  if (( rc > 1 )); then echo "ERROR: cannot check $2" >&2; exit 2; fi
  (( rc == $4 )) || fail "$3"
  pass "$3"
}
check_grep() { match "$@" 0; }
check_absent() { match "$@" 1; }

check_sources() (
  ZH=docs-site/docs/guide/codex-copresence.md
  EN=docs-site/docs/en/guide/codex-copresence.md
  RFC=docs/rfcs/RFC-030-codex-tui-bridge.md
  SOP=docs/sop/codex-app-server-jam-restart.md

  check_file "$ZH" "Chinese guide exists"
  check_file "$EN" "English guide exists"
  # Corrected 2026-09-25: npm latest (2.3.0-preview.76 + agent-node 2.5.0-preview.58)
  # lists "Co-presence" / --copresence in `anet --help` and accepts
  # `--runtime codex-app-server`; the old "absent from latest" sentence was false.
  check_grep '`latest` 与 `preview` 两条通道.*都有' "$ZH" "Chinese guide says the feature ships on both channels"
  check_grep 'both the npm `latest` and `preview` channels' "$EN" "English guide says the feature ships on both channels"
  check_absent 'latest.*完全不含|完全不在.*latest' "$ZH" "Chinese guide no longer claims latest lacks the feature"
  check_absent 'latest.*contains none|completely absent from npm `latest`' "$EN" "English guide no longer claims latest lacks the feature"
  check_grep 'anet upgrade --channel preview' "$ZH" "Chinese guide gives preview-channel upgrade"
  check_grep 'anet upgrade --channel preview' "$EN" "English guide gives preview-channel upgrade"

  check_grep 'anet node start codex-human --copresence' "$ZH" "Chinese start uses first-class co-presence"
  check_grep 'anet node start codex-human --copresence' "$EN" "English start uses first-class co-presence"
  check_grep 'tmux attach -t =codex-human' "$ZH" "Chinese attach uses exact tmux target"
  check_grep 'tmux attach -t =codex-human' "$EN" "English attach uses exact tmux target"
  check_grep 'tmux capture-pane -t =codex-human' "$ZH" "Chinese diagnosis uses exact tmux target"
  check_grep 'tmux capture-pane -t =codex-human' "$EN" "English diagnosis uses exact tmux target"
  check_absent 'tmux (attach|capture-pane|send-keys) -t codex-human' "$ZH" "Chinese guide has no fuzzy co-presence target"
  check_absent 'tmux (attach|capture-pane|send-keys) -t codex-human' "$EN" "English guide has no fuzzy co-presence target"
  check_grep '前缀匹配' "$ZH" "Chinese guide warns about tmux prefix matching"
  check_grep 'Prefix matching' "$EN" "English guide warns about tmux prefix matching"
  check_grep '外部团队节点.*2 天.*另一团队节点.*9 天' "$ZH" "Chinese guide names both production duplicate cases"
  check_grep '外部团队节点.*two days.*另一团队节点.*nine days' "$EN" "English guide names both production duplicate cases"
  check_grep '普通.*start.*争抢同一 alias|普通 `start`.*争抢同一 alias' "$ZH" "Chinese recovery warns against plain start"
  check_grep 'plain `start`.*competes.*same alias|plain `anet node start`.*competes.*same alias' "$EN" "English recovery warns against plain start"
  check_grep 'for v in .*COMMHUB_.*do unset' "$ZH" "Chinese guide clears the complete COMMHUB variable family"
  check_grep 'for v in .*COMMHUB_.*do unset' "$EN" "English guide clears the complete COMMHUB variable family"
  check_grep 'app-server.*cwd.*不是 bridge|工作目录继承自.*app-server' "$ZH" "Chinese guide pins app-server cwd"
  check_grep 'app-server process cwd.*not the bridge cwd|inherits its working directory from the.*app-server' "$EN" "English guide pins app-server cwd"

  check_grep '--dangerously-allow-full-access' "$ZH" "Chinese guide documents danger opt-in"
  check_grep '--yes-danger-full-access' "$ZH" "Chinese guide documents non-TTY second confirmation"
  check_grep '--dangerously-allow-full-access' "$EN" "English guide documents danger opt-in"
  check_grep '--yes-danger-full-access' "$EN" "English guide documents non-TTY second confirmation"
  check_grep 'codex resume --remote ws://127\.0\.0\.1:<free-port> <codexThreadId>' "$ZH" "Chinese manual path binds the exact thread"
  check_grep 'codex resume --remote ws://127\.0\.0\.1:<free-port> <codexThreadId>' "$EN" "English manual path binds the exact thread"
  check_absent 'codex --remote ws://127\.0\.0\.1' "$ZH" "Chinese guide has no thread-less remote attach"
  check_absent 'codex --remote ws://127\.0\.0\.1' "$EN" "English guide has no thread-less remote attach"
  check_grep '每个节点使用独立 app-server|不能让多个节点共用' "$ZH" "Chinese guide forbids cross-node app-server sharing"
  check_grep 'each node its own app-server|never share one across nodes' "$EN" "English guide forbids cross-node app-server sharing"
  check_grep 'Update available' "$ZH" "Chinese guide warns about shared-binary upgrades"
  check_grep 'Update available' "$EN" "English guide warns about shared-binary upgrades"
  check_grep '手工启动的 app-server.*不会自动获得.*CommHub MCP' "$ZH" "Chinese guide discloses manual MCP limitation"
  check_grep 'manually started app-server.*does not automatically get.*CommHub MCP' "$EN" "English guide discloses manual MCP limitation"

  check_grep '默认.*600 秒.*可覆盖|600 秒.*默认.*可覆盖' "$ZH" "Chinese guide calls 600s an overridable default"
  check_grep 'defaults.*600 seconds.*override|600 seconds.*defaults.*override' "$EN" "English guide calls 600s an overridable default"
  check_grep 'node start <alias> --copresence' "$RFC" "RFC records the implemented first-class command"
  check_absent 'codex app-server daemon start' "$RFC" "RFC no longer recommends the invalid daemon subcommand"
  check_grep '普通 start.*争抢同一 alias|普通 `anet node start <alias>`.*争抢同一 alias' "$SOP" "SOP blocks plain-start recovery"
  check_grep 'node start <alias> --copresence' "$SOP" "SOP restarts through co-presence"

  check_grep 'anet upgrade --channel preview' README.md "Root Chinese README points to preview channel"
  check_grep 'anet node start codex-human --copresence' README.md "Root Chinese README uses co-presence start"
  check_grep 'tmux attach -t =codex-human' README.md "Root Chinese README uses exact tmux target"
  check_grep 'anet upgrade --channel preview' README.en.md "Root English README points to preview channel"
  check_grep 'anet node start codex-human --copresence' README.en.md "Root English README uses co-presence start"
  check_grep 'tmux attach -t =codex-human' README.en.md "Root English README uses exact tmux target"
  check_grep 'node start codex-human --copresence' agent-network/README.md "agent-network README uses co-presence start"
  check_grep 'tmux attach -t =codex-human' agent-network/README.md "agent-network README uses exact tmux target"
  check_grep 'node start codex-human --copresence' agent-node/README.md "agent-node README uses co-presence start"
  check_grep 'tmux attach -t =codex-human' agent-node/README.md "agent-node README uses exact tmux target"
  check_absent 'preview\.34|preview\.26' agent-network/README.md "agent-network README has no stale preview pair"
  check_absent 'preview\.34|preview\.26' agent-node/README.md "agent-node README has no stale preview pair"
  check_grep 'node start <alias> --copresence' docs-site/docs/guide/cli.md "Chinese CLI reference lists co-presence"
  check_grep 'tmux attach -t =<alias>' docs-site/docs/guide/cli.md "Chinese CLI reference uses exact co-presence target"
  check_grep 'node start <alias> --copresence' docs-site/docs/en/guide/cli.md "English CLI reference lists co-presence"
  check_grep 'tmux attach -t =<alias>' docs-site/docs/en/guide/cli.md "English CLI reference uses exact co-presence target"
  check_grep 'node start codex桥 --copresence' docs-site/docs/guide/agent-node.md "Chinese agent-node guide uses co-presence"
  check_grep 'tmux attach -t =codex桥' docs-site/docs/guide/agent-node.md "Chinese agent-node guide uses exact tmux target"
  check_grep 'node start codex-bridge --copresence' docs-site/docs/en/guide/agent-node.md "English agent-node guide uses co-presence"
  check_grep 'tmux attach -t =codex-bridge' docs-site/docs/en/guide/agent-node.md "English agent-node guide uses exact tmux target"
  check_grep 'node start codexbridge --copresence' docs-site/docs/guide/runtimes.md "Chinese runtime guide uses co-presence"
  check_grep 'tmux attach -t =codexbridge' docs-site/docs/guide/runtimes.md "Chinese runtime guide uses exact tmux target"
  check_grep 'node start codexbridge --copresence' docs-site/docs/en/guide/runtimes.md "English runtime guide uses co-presence"
  check_grep 'tmux attach -t =codexbridge' docs-site/docs/en/guide/runtimes.md "English runtime guide uses exact tmux target"
  check_grep 'upgrade --channel preview' docs-site/docs/guide/upgrade.md "Chinese upgrade guide documents preview switch"
  check_grep 'upgrade --channel preview' docs-site/docs/en/guide/upgrade.md "English upgrade guide documents preview switch"
)

check_rendered() {
  check_file "$1" "$2 guide rendered"
  # Highlighting splits commands across spans. Check the visible article,
  # excluding navigation, page data and scripts.
  node - "$1" "$2" <<'JS'
const html = require("node:fs").readFileSync(process.argv[2], "utf8");
const main = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/)?.[1] ?? "";
const visible = (markup) => markup.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, "")
  .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&nbsp;", " ");
const heading = main.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? "";
const title = process.argv[3] === "Chinese" ? "Codex TUI 人机共存" : "Codex TUI Co-presence";
if (!visible(heading).includes(title)) throw new Error(process.argv[2] + " has the wrong heading");
const text = visible(main);
for (const command of [
  "tmux attach -t =codex-human",
  "--yes-danger-full-access",
  "codex resume --remote ws://127.0.0.1:<free-port> <codexThreadId>",
]) {
  if (!text.includes(command)) throw new Error(process.argv[2] + " missing " + command);
}
JS
  pass "$2 rendered title, identity and permission commands"
}

run_clean() {
  local name=$1 dist="$work/docs-site/docs/.vitepress/dist"
  check_sources >"$name.log" 2>&1 || { cat "$name.log" >&2; exit 1; }
  [[ $(grep -c '^PASS ' "$name.log") == 72 ]]
  safe_rm_rf "$dist"
  (cd docs-site && exec env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$HOME" TMPDIR="$TMPDIR" \
    npm_config_offline=true npm_config_audit=false npm_config_fund=false \
    timeout -k 10s 300s npm run build) >"$name.build" 2>&1 || {
      grep -E '(^Error:|[Dd]ead link|^npm error code)' "$name.build" >&2 || true
      fail "VitePress build"
    }
  pass "VitePress build succeeds" >>"$name.log"
  check_rendered "$dist/guide/codex-copresence.html" Chinese >>"$name.log"
  check_rendered "$dist/en/guide/codex-copresence.html" English >>"$name.log"
  [[ $(grep -c '^PASS ' "$name.log") == 77 ]]
}

run_clean positive
cat positive.log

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
  check_sources >"$log" 2>&1 || rc=$?
  cp "$original" "$src"
  cmp "$original" "$src"
  if [[ $rc != 1 ]] || ! cmp -s expected.log "$log"; then
    echo "FAIL: unexpected $name result (rc=$rc)" >&2
    cat "$log" >&2
    exit 1
  fi
  echo "WITNESSED-RED: $name - $expected"
}

sed -i 's/^tmux list-panes -t =codex-human -F /tmux attach -t codex-human # /' docs-site/docs/guide/codex-copresence.md
witness fuzzy docs-site/docs/guide/codex-copresence.md "Chinese guide has no fuzzy co-presence target"
sed -i 's/--yes-danger-full-access/--missing-second-confirmation/' docs-site/docs/en/guide/codex-copresence.md
witness confirm docs-site/docs/en/guide/codex-copresence.md "English guide documents non-TTY second confirmation"
sed -i 's/^codex resume --remote ws:\/\/127\.0\.0\.1:<free-port> <codexThreadId> /codex resume --remote ws:\/\/127.0.0.1:<free-port> /' docs-site/docs/guide/codex-copresence.md
witness thread docs-site/docs/guide/codex-copresence.md "Chinese manual path binds the exact thread"
sed -i 's/600 seconds/900 seconds/' docs-site/docs/en/guide/codex-copresence.md
witness timeout docs-site/docs/en/guide/codex-copresence.md "English guide calls 600s an overridable default"
sed -i 's/^tmux attach -t =<alias>$/codex app-server daemon start/' docs/rfcs/RFC-030-codex-tui-bridge.md
witness daemon docs/rfcs/RFC-030-codex-tui-bridge.md "RFC no longer recommends the invalid daemon subcommand"
sed -i 's/^anet node start <alias> --copresence$/anet node start <alias>/' docs/sop/codex-app-server-jam-restart.md
witness recovery docs/sop/codex-app-server-jam-restart.md "SOP restarts through co-presence"
sed -i 's/^anet upgrade --channel preview$/anet upgrade/' README.en.md
witness preview README.en.md "Root English README points to preview channel"
sed -i 's/^anet node start codex-human --copresence$/anet node start codex-human/' agent-node/README.md
witness start agent-node/README.md "agent-node README uses co-presence start"
sed -i 's/^tmux attach -t =<alias>$/tmux attach -t <alias>/' docs-site/docs/guide/cli.md
witness reference docs-site/docs/guide/cli.md "Chinese CLI reference uses exact co-presence target"

run_clean restored
cmp positive.log restored.log
echo "RESULT: PASS (77 checks, 9/9 mutations, restored green)"
