#!/usr/bin/env bash
set -euo pipefail

provenance=$(sh /workspace/tests/lib/verify-l1-source.sh "${BASH_SOURCE[0]}" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}")
source /workspace/tests/lib/safe-rm.sh
umask 077
unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_@}" "${!PLAYWRIGHT_@}" "${!PW_@}" \
  GH_TOKEN GITHUB_TOKEN DATABASE_URL SAFE_RM_ALLOW_PREFIXES
work=$(mktemp -d /tmp/test34.XXXXXXXX)
report="$work/report-test34-playwright-discovery.txt"
exec 3>&1
cleanup() {
  local rc=$? failed=0
  if [[ -f "$report" ]]; then cat "$report" >&3 || failed=1; fi
  safe_rm_rf "$work" || failed=1
  if (( rc == 0 )); then rc=$failed; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Preserve an optional mounted report. A read-only root only needs writable /tmp.
ARTIFACT_DIR=${ARTIFACT_DIR:-/artifacts}
if mkdir -p "$ARTIFACT_DIR" 2>/dev/null && [[ -w "$ARTIFACT_DIR" ]]; then
  report="$ARTIFACT_DIR/${report##*/}"
fi
exec >"$report" 2>&1
echo "# test34 — isolate Playwright specs from Bun test discovery"
echo "$provenance"
echo "date=$(date -Is)"

export HOME="$work/home" TMPDIR="$work/tmp"
mkdir "$HOME" "$TMPDIR"
ROOT="$work/agent-network"
PW="$ROOT/tests/docker-e2e/playwright"
ORIGINAL=/workspace/agent-network/tests/docker-e2e/playwright
cp -R /workspace/agent-network "$ROOT"
ln -s /workspace/contracts /workspace/server "$work/"
ln -s /deps/agent-network/node_modules "$ROOT/node_modules"
ln -s /deps/playwright/node_modules "$PW/node_modules"
clean=(env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" NO_COLOR=1)
bun_discovery() { (cd "$ROOT" && "${clean[@]}" bun test src/client.test.ts tests/docker-e2e/playwright); }
pw_discovery() { (cd "$PW" && "${clean[@]}" ./node_modules/.bin/playwright test --list); }
fail() { echo "$1"; exit 1; }

echo "L0 agent-network typecheck"
(cd "$ROOT" && "${clean[@]}" bun run typecheck)

echo "L1 root bun test must not collect Playwright-runner files"
bun_discovery >"$work/bun.log" 2>&1 || {
  cat "$work/bun.log"
  fail FAIL_BUN_DISCOVERY_ISOLATION
}
tail -20 "$work/bun.log"
if grep -Fq 'Playwright Test did not expect test()' "$work/bun.log" \
  || grep -Fq "Cannot find module '@playwright/test'" "$work/bun.log" \
  || grep -Fq '.pw.ts:' "$work/bun.log"; then
  fail FAIL_BUN_COLLECTED_PLAYWRIGHT
fi
grep -Fq 'src/client.test.ts:' "$work/bun.log"
grep -Eq '^[[:space:]]*[1-9][0-9]* pass$' "$work/bun.log"
grep -Eq '^[[:space:]]*0 fail$' "$work/bun.log"

echo "L2 real Playwright runner must still discover exactly seven scenarios"
scenarios=("$PW"/*.pw.ts)
[[ ${#scenarios[@]} -eq 7 ]] || fail "FAIL: expected seven .pw.ts files"
pw_discovery >"$work/list.log" 2>&1 || { cat "$work/list.log"; fail FAIL_PLAYWRIGHT_LIST; }
cat "$work/list.log"
grep -Fxq 'Total: 7 tests in 7 files' "$work/list.log"
for scenario in "${scenarios[@]}"; do
  grep -Fq "${scenario##*/}:" "$work/list.log" || fail "FAIL: missing ${scenario##*/}"
done

echo "L3 witnessed-red: restore one .spec.ts Bun-discovery file"
first_pw=${scenarios[0]}
first_spec=${first_pw%.pw.ts}.spec.ts
mv "$first_pw" "$first_spec"
mutation_rc=0
bun_discovery >"$work/mutation-bun.log" 2>&1 || mutation_rc=$?
mv "$first_spec" "$first_pw"
if [[ "$mutation_rc" -eq 0 ]]; then
  fail "MUTATION_FALSE_GREEN: bun-playwright-discovery"
fi
if [[ "$mutation_rc" -ne 1 ]] || ! grep -Fq "${first_spec##*/}" "$work/mutation-bun.log" \
  || ! grep -Fq 'Playwright Test did not expect test()' "$work/mutation-bun.log"; then
  cat "$work/mutation-bun.log"
  fail "MUTATION_WRONG_RED: bun-playwright-discovery"
fi
echo "MUTATION_RED: bun-playwright-discovery rc=$mutation_rc"
echo "WITNESSED-RED: bun-playwright-discovery ${first_spec##*/} rejected by Playwright rc=$mutation_rc"

echo "L4 witnessed-red: remove explicit Playwright testMatch"
sed '/testMatch:.*\.pw\.ts/d' "$ORIGINAL/playwright.config.ts" >"$PW/playwright.config.ts"
playwright_mutation_rc=0
pw_discovery >"$work/mutation-pw.log" 2>&1 || playwright_mutation_rc=$?
cp "$ORIGINAL/playwright.config.ts" "$PW/playwright.config.ts"
if [[ "$playwright_mutation_rc" -eq 0 ]]; then
  cat "$work/mutation-pw.log"
  fail "MUTATION_FALSE_GREEN: playwright-explicit-discovery"
fi
if [[ "$playwright_mutation_rc" -ne 1 ]] || ! grep -Fq 'No tests found' "$work/mutation-pw.log" \
  || ! grep -Fxq 'Total: 0 tests in 0 files' "$work/mutation-pw.log"; then
  cat "$work/mutation-pw.log"
  fail "MUTATION_WRONG_RED: playwright-explicit-discovery"
fi
echo "MUTATION_RED: playwright-explicit-discovery rc=$playwright_mutation_rc"
echo "WITNESSED-RED: playwright-explicit-discovery No tests found rc=$playwright_mutation_rc"

echo "RESULT: PASS"
