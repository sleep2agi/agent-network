#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
unset SAFE_RM_ALLOW_PREFIXES
source "$here/../lib/safe-rm.sh"
umask 077
work=$(mktemp -d /tmp/qa-core-docs.XXXXXXXX)
cleanup() {
  local rc=$?
  safe_rm_rf "$work" || { if (( rc == 0 )); then rc=1; fi; }
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# VitePress writes the catalog and .vite-temp next to its dependencies.
# Only the private copy is writable. Never import the host environment.
cd "$work"
mkdir home tmp
cp -R /workspace/docs-site .
mkdir docs-site/node_modules
ln -s /opt/site/node_modules/{.bin,*} docs-site/node_modules/
echo "Node $(node -v)"

run_case() {
  safe_rm_rf "$work/docs-site/docs/.vitepress/dist" "$work/docs-site/docs/.vitepress/cache" || return 2
  env -i PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 HOME="$work/home" TMPDIR="$work/tmp" \
    npm_config_offline=true npm_config_audit=false npm_config_fund=false \
    timeout -k 10s 300s node "$here/run.mjs" "$1"
}

# Preserve all five public GET checks for a connected runner. A failed live
# check must never silently retry in offline mode.
if [[ $# == 1 && $1 == --live ]]; then
  run_case --live
  exit 0
fi
[[ $# == 0 ]] || { echo "usage: run.sh [--live]" >&2; exit 2; }
echo "OFFLINE source and rendered links only, use --live for public HTTP reachability"

run_case --offline >positive.log 2>&1 || { cat positive.log >&2; exit 1; }
cat positive.log
[[ $(grep -c '^PASS ' positive.log) == 36 ]]

# Require one changed source line, the exact passing prefix and a specific
# failure. A stale anchor, timeout, crash or failed build is never a kill.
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
  run_case --offline >"$log" 2>&1 || rc=$?
  cp "$original" "$src"
  cmp "$original" "$src"
  if [[ $rc != 1 ]] || ! cmp -s expected.log "$log"; then
    echo "FAIL: unexpected $name result (rc=$rc)" >&2
    cat "$log" >&2
    exit 1
  fi
  echo "WITNESSED-RED: $name - $expected"
}

sed -i 's/# 什么是 Agent Network？/# 企业级多 AI Agent？/' docs-site/docs/guide/introduction.md
witness claim docs-site/docs/guide/introduction.md "no unsupported claims"
sed -i 's/href="\/guide\/install#prerequisites"/href="\/guide\/install#moved"/' docs-site/docs/guide/introduction.md
witness shortcut docs-site/docs/guide/introduction.md "zh shortcut to install"
sed -i 's/{#first-message}/{#missing-first-message}/' docs-site/docs/en/guide/getting-started.md
witness heading docs-site/docs/en/guide/getting-started.md "en destination #first-message"
sed -i 's/npm install -g bun @sleep2agi\/agent-network @sleep2agi\/agent-node/npm install -g @sleep2agi\/agent-network @sleep2agi\/agent-node/' docs-site/docs/guide/install.md
witness command docs-site/docs/guide/install.md "zh install command only in install guide"
sed -i 's/Node\.js ≥ 22\.13\.0/Node.js ≥ 22.12.0/' docs-site/docs/en/guide/install.md
witness minimum docs-site/docs/en/guide/install.md "en Node minimum and stable channel"
sed -i 's/\](\/en\/guide\/install)/](\/guide\/install)/' docs-site/docs/en/guide/getting-started.md
witness locale docs-site/docs/en/guide/getting-started.md "en local Hub and install link"
sed -i 's/\](https:\/\/paperscope\.ai)/](https:\/\/example.invalid)/' docs-site/docs/en/community.md
witness destination docs-site/docs/en/community.md "en community destinations"
sed -i "s/link: '\/guide\/introduction'/link: '\/guide\/introduction' }, { text: 'Extra', link: '\/guide\/install'/" docs-site/docs/.vitepress/config.ts
witness sidebar docs-site/docs/.vitepress/config.ts "zh sidebar within 30 links"
sed -i 's/href="\/en\/guide\/getting-started#first-message"/data-href="\/en\/guide\/getting-started#first-message"/' docs-site/docs/en/guide/introduction.md
witness rendered docs-site/docs/en/guide/introduction.md "en rendered shortcut to getting-started"

run_case --offline >restored.log 2>&1 || { cat restored.log >&2; exit 1; }
cmp positive.log restored.log
echo "OVERALL: PASS"
echo "RESULT: PASS (36 checks, 9/9 mutations, restored green)"
