#!/usr/bin/env bash
# tests/test28-pr-review-room/run.sh — offline structural, fixture, and mutation gate for 'anet demo pr-review'.
set -Eeuo pipefail
umask 077
unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_GITHUB_@}" "${!MOCK_LLM_@}" \
  "${!ANTHROPIC_@}" "${!OPENAI_@}" "${!MINIMAX_@}" GH_TOKEN GITHUB_TOKEN DATABASE_URL SAFE_RM_ALLOW_PREFIXES

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$here/../.." && pwd)
sh "$repo/tests/lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
source "$repo/tests/lib/safe-rm.sh"

work=$(mktemp -d /tmp/test28-pr-review.XXXXXXXX)
SAMPLES_DIR="$here/samples"
ASSERT_FILE="$here/expected/assertions.json"
CLI_REL="agent-network/bin/cli.ts"
HELP_REL="agent-network/src/cli-help.ts"
passed=0 red=0

restore_file() { cp "$work/$1.orig" "$work/$2" && cmp -s "$work/$2" "$repo/$2"; }
cleanup() {
  local rc=$? failed=0
  if [[ -f "$work/help.orig" ]]; then restore_file help "$HELP_REL" || failed=1; fi
  if [[ -f "$work/cli.orig" ]]; then restore_file cli "$CLI_REL" || failed=1; fi
  safe_rm_rf "$work" || failed=1
  if (( rc == 0 )); then rc=$failed; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

pass() { passed=$((passed + 1)); echo "PASS: $1"; }
fail() { echo "FAIL: $1" >&2; exit 1; }
witness() { red=$((red + 1)); echo "WITNESSED-RED: $1 $2 ($3)"; }

export HOME="$work/home" TMPDIR="$work/tmp"
clean=(env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMPDIR" NO_COLOR=1)
run_cli() {
  local out_file=$1; shift
  local rc=0
  "${clean[@]}" bun "$work/$CLI_REL" "$@" >"$out_file" 2>&1 || rc=$?
  return "$rc"
}

check_help_contract() {
  local f=$1
  grep -Fq "anet demo pr-review" "$f" || return 1
  grep -Fq -- "--diff" "$f" || return 1
  grep -Fq -- "--ref" "$f" || return 1
  grep -Fq -- "--pr" "$f" || return 1
  grep -Fq "MiniMax" "$f" || return 1
}

check_missing_diff_contract() {
  local f=$1 rc=$2
  [[ $rc -ne 0 ]] || return 1
  grep -Fq "不存在" "$f" || return 1
}

run_positive() {
  local tag=$1 summary=$2 rc=0
  : >"$summary"

  run_cli "$work/$tag-ls.log" demo ls || fail "anet demo ls exited non-zero"
  grep -Fq "pr-review" "$work/$tag-ls.log" || fail "'anet demo ls' missing pr-review entry"
  grep -Fq "并行" "$work/$tag-ls.log" || fail "'anet demo ls' missing pr-review description (并行)"
  echo "1:demo-ls" >>"$summary"

  run_cli "$work/$tag-help.log" demo pr-review --help || fail "--help exited non-zero"
  check_help_contract "$work/$tag-help.log" || fail "--help missing required flags or MiniMax"
  echo "2:demo-help" >>"$summary"

  rc=0; run_cli "$work/$tag-nosrc.log" demo pr-review --suffix smoke01 || rc=$?
  [[ $rc -ne 0 ]] || fail "missing source exited 0"
  grep -qE "需要 --diff|--ref|--pr|没有 hub|没有 token" "$work/$tag-nosrc.log" \
    || fail "missing source did not produce a helpful error message"
  echo "3:missing-source" >>"$summary"

  rc=0; run_cli "$work/$tag-missing.log" demo pr-review --diff "$work/does-not-exist.diff" --suffix smoke02 || rc=$?
  check_missing_diff_contract "$work/$tag-missing.log" "$rc" || fail "missing --diff file did not produce clear 不存在 error"
  echo "4:missing-diff-file" >>"$summary"

  for f in good-pr.diff typo-pr.diff cross-file-pr.diff; do
    test -s "$SAMPLES_DIR/$f" || fail "sample fixture missing: $f"
  done
  echo "5:sample-fixtures" >>"$summary"

  jq -e '.samples | has("good-pr.diff") and has("typo-pr.diff") and has("cross-file-pr.diff")' "$ASSERT_FILE" >/dev/null \
    || fail "expected/assertions.json invalid or missing samples"
  echo "6:assertions-json" >>"$summary"

  # Deterministic offline orchestration against all 3 sample diffs & assertions.json structure.
  cat >"$work/mock-replies.jsonl" <<'JSONL'
{"in_substring":"good-pr.diff","out":"**决议：** LGTM\n**统计：** 安全 0 处 / 性能 0 处 / 风格 0 处\n\n## 安全\n无。\n\n## 性能\n无。\n\n## 风格\n无。\n\n## 终审说明\n仅 README 拼写修正。"}
{"in_substring":"typo-pr.diff","out":"**决议：** Comment\n**统计：** 安全 0 处 / 性能 0 处 / 风格 1 处\n\n## 安全\n无。\n\n## 性能\n无。\n\n## 风格\n1. 清理冗余注释。\n\n## 终审说明\n建议清理风格问题。"}
{"in_substring":"cross-file-pr.diff","out":"**决议：** Request Changes\n**统计：** 安全 2 处 / 性能 1 处 / 风格 1 处\n\n## 安全\n1. SQL 注入漏洞。\n2. 硬编码凭据。\n\n## 性能\n1. N+1 查询。\n\n## 风格\n1. 无界日志缓冲。\n\n## 终审说明\n存在严重安全与性能缺陷。"}
{"in_substring":"reviewer-security","out":"SQL 注入与路径穿越已检查。"}
{"in_substring":"reviewer-performance","out":"性能与缓冲边界已检查。"}
{"in_substring":"reviewer-style","out":"代码风格与注释已检查。"}
JSONL

  for f in good-pr.diff typo-pr.diff cross-file-pr.diff; do
    local out_md="$work/$tag-$f.md"
    "${clean[@]}" MOCK_LLM_REPLIES_FILE="$work/mock-replies.jsonl" \
      bun "$work/$CLI_REL" demo pr-review --diff "$SAMPLES_DIR/$f" --suffix "$tag" --out "$out_md" \
      >"$work/$tag-$f.log" 2>&1 || fail "mock pr-review failed for $f"
    bun -e '
      const fs = require("fs");
      const spec = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const md = fs.readFileSync(process.argv[2], "utf8");
      const sample = spec.samples[process.argv[3]];
      if (!new RegExp(sample.verdict_regex).test(md)) throw new Error("verdict regex mismatch");
      if (!new RegExp(spec.common_structure.stats_line_regex).test(md)) throw new Error("stats regex mismatch");
      for (const sec of spec.common_structure.required_sections) {
        if (!md.includes(sec)) throw new Error("missing section: " + sec);
      }
      for (const kw of sample.must_contain_keywords ?? []) {
        if (!md.includes(kw)) throw new Error("missing keyword: " + kw);
      }
    ' "$ASSERT_FILE" "$out_md" "$f" || fail "assertions.json validation failed for $f"
    echo "7:$f" >>"$summary"
  done
}

main() {
  mkdir -p "$HOME" "$TMPDIR" "$work/agent-network"
  cp -a "$repo/agent-network/"{src,bin,package.json,tsconfig.json} "$work/agent-network/"
  ln -s "$repo/agent-network/node_modules" "$work/agent-network/node_modules"
  ln -s "$repo/contracts" "$repo/server" "$work/"
  cd "$work"

  run_positive pos "$work/positive.summary"
  pass "all 9 structural and fixture checks passed"

  # M1: Mutate cli-help.ts to strip --diff from demo pr-review help -> must fail help contract.
  cp "$HELP_REL" "$work/help.orig"
  sed -i 's/--diff <file>/--patch <file>/g' agent-network/src/cli-help.ts
  if cmp -s "$HELP_REL" "$work/help.orig"; then fail "M1 mutation did not apply"; fi
  run_cli "$work/m1-help.log" demo pr-review --help || fail "M1 help crashed unexpectedly"
  if check_help_contract "$work/m1-help.log"; then fail "M1 mutation was not caught"; fi
  restore_file help "$HELP_REL"
  witness M1 pr-review-help "removing --diff failed help contract"

  # M2: Mutate cli.ts to remove nonexistent --diff fast-fail -> missing file hits Hub preflight instead of 不存在.
  cp "$CLI_REL" "$work/cli.orig"
  sed -i 's/if (opts\.diff && !existsSync(opts\.diff))/if (false \&\& opts.diff \&\& !existsSync(opts.diff))/' agent-network/bin/cli.ts
  if cmp -s "$CLI_REL" "$work/cli.orig"; then fail "M2 mutation did not apply"; fi
  local m2_rc=0
  run_cli "$work/m2-missing.log" demo pr-review --diff "$work/does-not-exist.diff" --suffix m2 || m2_rc=$?
  if check_missing_diff_contract "$work/m2-missing.log" "$m2_rc"; then fail "M2 mutation was not caught"; fi
  restore_file cli "$CLI_REL"
  witness M2 missing-diff-preflight "disabling fast-fail bypassed 不存在 check"

  run_positive restored "$work/restored.summary"
  cmp -s "$work/positive.summary" "$work/restored.summary" || fail "restored replay drifted from positive run"
  pass "restored replay matches positive summary byte-for-byte"
  echo "RESULT: PASS ($passed checks, $red/2 mutations, restored green)"
}

main "$@"
