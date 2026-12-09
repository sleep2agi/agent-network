#!/usr/bin/env bash
set -euo pipefail

EXPECTED_SOURCE_COMMIT="${EXPECTED_SOURCE_COMMIT:-}"
if [[ -z "${TEST639_SOURCE_COMMIT:-}" || -z "$EXPECTED_SOURCE_COMMIT" || "$TEST639_SOURCE_COMMIT" != "$EXPECTED_SOURCE_COMMIT" ]]; then
  echo "FAIL: source provenance mismatch image=${TEST639_SOURCE_COMMIT:-unset} expected=${EXPECTED_SOURCE_COMMIT:-unset}"
  exit 1
fi

cd /work
SHARED_DB=/tmp/test638-shared-must-not-open.db
# Run roots must NOT live under /tmp. test-aggregate gives every suite HOME=<root>/<suite>/home,
# and the OpenCode source-resume suites build a synthetic @opencode/cli there; the CLI refuses
# any package with a world-writable ancestor (/tmp is 1777), so under /tmp those suites always
# failed with "unsafe directory ownership or mode" (seen once #3890 surfaced the reason).
RUN_BASE="${HOME:-/root}/.test638-runs"
RUN1="$RUN_BASE/run1"
RUN2="$RUN_BASE/run2"
RUN3="$RUN_BASE/run3"
OUT1=/tmp/test638-run1.out
OUT2=/tmp/test638-run2.out
OUT3=/tmp/test638-run3.out
TRACE1=/tmp/test638-run1.openat
PROBES=(
  server/src/test638-nonzero.test.ts
  server/src/test638-timeout.test.ts
  server/src/test638-signal.test.ts
  server/src/test639-missing-summary.test.ts
  server/src/test639-collision.test.ts
  server/src/test639/collision.test.ts
  server/scripts/test-aggregate-mutation.ts
)
cleanup() {
  rm -f -- "${PROBES[@]}"
  rmdir server/src/test639 2>/dev/null || true
}

# 🔴 #1963 (board): 红的时候必须留下**哪条断言**失败。
#
# 之前只有 dump_agg_failure 会往 ARTIFACT_DIR 拷东西 —— 它只覆盖 L1/L2 的
# 聚合退出码。L3 之后的断言（count drift / aggregate not green / DB map
# one-to-one / fixture shape / 各阶段 .out 的 grep）一旦失败就是裸的
# `exit 1`：整份聚合输出没有落到 artifact，CI 上只剩一句
# 「L2 之后 exit1」，查的人拿不到失败断言原文（#1961 的归因就卡在这）。
#
# 这里补两件事，**不改任何断言**：
#   1) STAGE：每个阶段开头更新，失败时写进 artifact 与 stdout；
#   2) EXIT trap：任何非零退出都把三份聚合输出、strace 与各阶段 .out 落盘，
#      并把每个输出文件的尾部打进 stdout（artifact 之外的第二份现场）。
STAGE=bootstrap

save_failure_artifacts() {
  local rc="$1"
  set +e
  if [ -n "${ARTIFACT_DIR:-}" ]; then
    mkdir -p "$ARTIFACT_DIR" 2>/dev/null || true
    {
      echo "stage=$STAGE"
      echo "rc=$rc"
      echo "out1=$OUT1"
      echo "out2=$OUT2"
      echo "out3=$OUT3"
      echo "trace1=$TRACE1"
    } > "$ARTIFACT_DIR/fail-context.txt" 2>/dev/null
    local f
    for f in "$OUT1" "$OUT2" "$OUT3" "$TRACE1" \
      /tmp/test638-no-db-upload.out /tmp/test638-no-db-host.out \
      /tmp/test638-nonzero.out /tmp/test638-timeout.out /tmp/test638-signal.out \
      /tmp/test639-missing-summary.out /tmp/test639-spawn-fail.out \
      /tmp/test639-slug-collision.out /tmp/test639-slug-mutation.out \
      /tmp/test638-mutation.out; do
      [ -f "$f" ] && cp -- "$f" "$ARTIFACT_DIR/$(basename "$f")" 2>/dev/null
    done
    echo "--- saved failure artifacts (stage=$STAGE) to \$ARTIFACT_DIR ---"
  fi
  # stdout 里再留一份：不看 artifact 的人也能从 CI 日志读到失败现场。
  local g
  for g in "$OUT1" "$OUT2" "$OUT3"; do
    if [ -f "$g" ]; then
      echo "--- tail -60 of $g (stage=$STAGE) ---"
      tail -60 "$g"
    fi
  done
  set -e
}

on_exit() {
  local rc=$?
  cleanup
  save_failure_artifacts "$rc"
  # 保留原始退出码：trap 里不显式 exit，bash 沿用进入 trap 时的状态。
  return $rc
}
trap on_exit EXIT
dump_agg_failure() {
  # #1274: aggregate 失败时把诊断吐给 CI —— 否则 set -e 无声死，红无任何指名信息
  local label="$1" output="$2" rc="$3"
  echo "FAIL: $label aggregate exited rc=$rc — offending files:"
  grep '^TEST_FILE_RESULT' "$output" \
    | awk -F'\t' '{bad=0; for(i=1;i<=NF;i++){if($i=="timeout=true")bad=1; if($i ~ /^exit=/ && $i!="exit=0")bad=1}; if(bad)print}' || true
  # #1319: 上面那行能报出**是哪个文件**,但接着的 `tail -40` 吐的是整份聚合输出的
  # 尾巴 —— 实测里那 40 行全是后续文件的 (pass),失败用例名根本不在范围内。
  # 于是「文件名有了、用例名没了」,查的人只能猜。
  #
  # bun 把断言详情打在 `(fail)` 行**之前**,所以往前取上下文。实测(bun 1.3.14,
  # 各造一份不同断言深度的失败输出):
  #   源码上下文固定 6 行(断言在文件第 6 行和第 152 行,输出都是 6 行)
  #   error: → (fail) 距离:toBe 断言 6 行;toEqual 对象断言 13 行
  # 🔴 -B30 是「够用」,**不是保证**:变量是 diff 长度,而对象越大 diff 越长,
  #    没有上限。真正的兜底是把整份 $output 传成 artifact(见 ARTIFACT_DIR 一段)。
  echo "--- failing cases in $output ---"
  if grep -q '^(fail)' "$output"; then
    grep -B30 '^(fail)' "$output" || true
  else
    echo "  (没有 '(fail)' 行 —— 这次失败不是用例级断言,"
    echo "   可能是文件级 crash / import 失败 / 进程被杀,看下面的 tail)"
  fi
  # 保留原有的 tail:两者互补 —— 上面给用例名,下面给文件级 crash 的现场。
  echo "--- last 40 lines of $output ---"
  tail -40 "$output" || true
  # 兜底,不依赖任何输出格式假设。ARTIFACT_DIR 是本仓既有约定(test225/234/697
  # 都在用)。
  #
  # ✅ #1324/#1328 已补上取出:本套件跑在 qa.yml 的 `hub-orphan-gates` job
  #    (**显示名是 `hub semantics + guards (Docker)`** —— key 和 name 不同,
  #    上一版注释按显示名写成了「hub-semantics 矩阵」,查的人按那个名字在 qa.yml
  #    里 grep 是找不到的),该 step 现在是 `--name` → `docker cp` → `docker rm -f`,
  #    再由 `Upload ... artifacts`(`if: failure()`)传成 artifact。
  #    ⇒ 红的时候,整份聚合输出可以从该 run 的 Artifacts 里下到,不再只剩 tail -40。
  if [ -n "${ARTIFACT_DIR:-}" ]; then
    mkdir -p "$ARTIFACT_DIR" 2>/dev/null || true
    cp -- "$output" "$ARTIFACT_DIR/$(basename "$output")" 2>/dev/null \
      && echo "--- saved full output to \$ARTIFACT_DIR/$(basename "$output") ---" || true
  fi
}

rm -rf -- "$RUN_BASE"
mkdir -p -m 700 "$RUN_BASE"
rm -f -- "$OUT1" "$OUT2" "$OUT3" "$TRACE1" "$SHARED_DB" "$SHARED_DB-wal" "$SHARED_DB-shm"

run_one() {
  local root="$1" output="$2" order="${3:-normal}"
  local args=()
  [[ "$order" == reverse ]] && args+=(--reverse)
  NODE_ENV=test DATABASE_URL='postgres://must-not-be-inherited.invalid/prod' COMMHUB_DB="$SHARED_DB" \
    ANET_SERVER_TEST_ROOT="$root" ANET_SERVER_TEST_KEEP_ROOT=1 \
    bun run --cwd server test "${args[@]}" >"$output" 2>&1
}

STAGE=L1
echo "L1: normal order under strace"
set +e
NODE_ENV=test DATABASE_URL='postgres://must-not-be-inherited.invalid/prod' COMMHUB_DB="$SHARED_DB" \
  ANET_SERVER_TEST_ROOT="$RUN1" ANET_SERVER_TEST_KEEP_ROOT=1 \
  strace -f -e trace=openat -o "$TRACE1" bun run --cwd server test >"$OUT1" 2>&1
rc1=$?
set -e
[[ $rc1 -eq 0 ]] || { dump_agg_failure "L1" "$OUT1" "$rc1"; exit 1; }

STAGE=L2
echo "L2: concurrent normal + reverse order"
set +e
run_one "$RUN2" "$OUT2" normal & p2=$!
run_one "$RUN3" "$OUT3" reverse & p3=$!
wait "$p2"; rc2=$?
wait "$p3"; rc3=$?
set -e
[[ $rc2 -eq 0 ]] || dump_agg_failure "L2-normal" "$OUT2" "$rc2"
[[ $rc3 -eq 0 ]] || dump_agg_failure "L2-reverse" "$OUT3" "$rc3"
[[ $rc2 -eq 0 && $rc3 -eq 0 ]] || { echo "FAIL: concurrent aggregate rc2=$rc2 rc3=$rc3"; exit 1; }

summary_key() {
  grep '^SERVER_AGGREGATE_RESULT ' "$1" | tail -1 \
    | sed -E 's/.*"files":([0-9]+).*"pass":([0-9]+).*"fail":([0-9]+).*"skip":([0-9]+).*"expects":([0-9]+).*"bad":(true|false).*/\1:\2:\3:\4:\5:\6/'
}
key1=$(summary_key "$OUT1")
key2=$(summary_key "$OUT2")
key3=$(summary_key "$OUT3")
[[ "$key1" == "$key2" && "$key1" == "$key3" ]] || { echo "FAIL: count drift $key1 / $key2 / $key3"; exit 1; }
[[ "$key1" =~ ^[0-9]+:[0-9]+:0:[0-9]+:[0-9]+:false$ ]] || { echo "FAIL: aggregate not green: $key1"; exit 1; }

# 🔴 #1963 —— 上面这三个是**钉死的通过数**（pin）。钉死的意图是「这个文件
# 真的跑完了，而且一个都没挂」。
#
# 之前它们是裸的 `grep -F ... >/dev/null`：一旦对不上，grep 退出码是 1，
# 而 `set -e` 立刻把脚本带走 —— **一句 FAIL 都不会打印**，磁盘上也没有任何
# 东西。这就是「L2 之后 exit1、拿不到失败断言原文」的真正成因。
#
# 现在对不上的时候：说要钉的是什么、实际报的是什么，一并打出来。
expect_file_result() {
  local file="$1" output="$2" expected="$3"
  if grep -Fq "TEST_FILE_RESULT	${file}	pass=${expected}	fail=0" "$output"; then
    return 0
  fi
  echo "FAIL: ${file} did not report pass=${expected} fail=0 in ${output}"
  local actual
  actual=$(grep -F "TEST_FILE_RESULT	${file}" "$output" | tail -1 || true)
  if [ -n "$actual" ]; then
    echo "  actual: ${actual}"
  else
    echo "  actual: (no TEST_FILE_RESULT line for ${file} — the file did not run)"
  fi
  return 1
}

for output in "$OUT1" "$OUT2" "$OUT3"; do
  expect_file_result "server/src/api-host-supervisors-fallback.test.ts" "$output" 8
  expect_file_result "server/src/uploads-http.test.ts" "$output" 15
  # 🔴 #1963 —— 钉数从 15 改成 16：#2854（watchers can see and edit a scheduled
  # task，2026-10-20）给 server/src/scheduled-tasks-http.test.ts 加了第 16 个
  # 用例。钉数没跟着改 ⇒ 断言对不上 ⇒ `set -e` 静默退出 ⇒ CI 上只剩一句
  # 「L2 之后 exit1」，失败断言原文从来没被保存过。
  #
  # 实测（同一个 main 跑 Docker 复现）：三次聚合 fail=0、bad=false，
  # 实际报的是 pass=16 fail=0 —— 业务测试一个都没挂，坏的只是这个钉数。
  #
  # 这一版只改**钉数**，不碰任何断言逻辑：期望值仍然是「这个文件跑完了、
  # 一个都没挂、且用例数与当前代码一致」。
  # 16 → 17：#3527（定时任务真删 /purge）给这个文件加了第 17 个用例；
  # #3891 跑出的实际值是 pass=17 fail=0，同样只改钉数。
  expect_file_result "server/src/scheduled-tasks-http.test.ts" "$output" 17
  ! grep -Eqi 'connection refused|ECONNREFUSED|database safety guard|FAIL_SUITE|timeout=true' "$output"
  # #2800: runFile() may retry a single file once on empty summary (same file + same dbPath),
  # emitting an identical TEST_DB_MAP line twice. Deduplicate exact (file, dbPath) pairs and
  # enforce a strict bijection: unique_pairs == unique_files == unique_dbs == reported_files.
  unique_pairs=$(grep '^TEST_DB_MAP' "$output" | sort -u | wc -l)
  unique_files=$(grep '^TEST_DB_MAP' "$output" | cut -f2 | sort -u | wc -l)
  unique_dbs=$(grep '^TEST_DB_MAP' "$output" | cut -f3 | sort -u | wc -l)
  reported_files=$(grep '^SERVER_AGGREGATE_RESULT ' "$output" | tail -1 | sed -E 's/.*"files":([0-9]+).*/\1/')
  [[ $unique_pairs -gt 0 && $unique_pairs -eq $unique_files && $unique_pairs -eq $unique_dbs && $unique_files -eq $reported_files ]] \
    || { echo "FAIL: DB map not one-to-one in $output (pairs=$unique_pairs files=$unique_files dbs=$unique_dbs reported=$reported_files)"; exit 1; }
done

STAGE=L3
echo "L3: syscall DB scope + cross-suite fixtures"
[[ $(grep -F -c "$SHARED_DB" "$TRACE1" || true) -eq 0 ]] || { echo "FAIL: inherited shared DB was opened"; exit 1; }
# Any absolute commhub.db path outside RUN1 counts (not just /tmp ones), so moving the run
# roots out of /tmp does not narrow this check.
outside=$(grep -oE '"/[^"]*commhub\.db' "$TRACE1" | tr -d '"' | grep -v "^$RUN1/" || true)
[[ -z "$outside" ]] || { echo "FAIL: DB opened outside per-file root: $outside"; exit 1; }

upload_db=$(grep -F $'TEST_DB_MAP\tserver/src/uploads-http.test.ts\t' "$OUT1" | cut -f3 | sort -u)
host_db=$(grep -F $'TEST_DB_MAP\tserver/src/api-host-supervisors-fallback.test.ts\t' "$OUT1" | cut -f3 | sort -u)
[[ -f "$upload_db" && -f "$host_db" && "$upload_db" != "$host_db" ]] || { echo "FAIL: fixture DB paths missing/not distinct"; exit 1; }
upload_shape=$(TEST638_DB="$upload_db" bun -e 'import {Database} from "bun:sqlite";const d=new Database(process.env.TEST638_DB,{readonly:true});const n=(p)=>d.query("SELECT COUNT(*) n FROM users WHERE username LIKE ?1").get(p).n;console.log(`${n("upload_admin_%")}:${n("solo_%")}`)')
host_shape=$(TEST638_DB="$host_db" bun -e 'import {Database} from "bun:sqlite";const d=new Database(process.env.TEST638_DB,{readonly:true});const n=(p)=>d.query("SELECT COUNT(*) n FROM users WHERE username LIKE ?1").get(p).n;console.log(`${n("upload_admin_%")}:${n("solo_%")}`)')
[[ "$upload_shape" =~ ^[1-9][0-9]*:0$ ]] || { echo "FAIL: upload fixture/cross-leak shape=$upload_shape"; exit 1; }
[[ "$host_shape" =~ ^0:[1-9][0-9]*$ ]] || { echo "FAIL: host fixture/cross-leak shape=$host_shape"; exit 1; }
[[ ! -e "$SHARED_DB" ]] || { echo "FAIL: shared DB exists"; exit 1; }

STAGE=L4
echo "L4: standalone real-server tests fail closed without explicit DB"
set +e
NODE_ENV=test DATABASE_URL= COMMHUB_DB= bun test server/src/uploads-http.test.ts >/tmp/test638-no-db-upload.out 2>&1; nodb1=$?
NODE_ENV=test DATABASE_URL= COMMHUB_DB= bun test server/src/api-host-supervisors-fallback.test.ts >/tmp/test638-no-db-host.out 2>&1; nodb2=$?
set -e
[[ $nodb1 -ne 0 && $nodb2 -ne 0 ]] || { echo "FAIL: naked suite accepted no DB"; exit 1; }
grep -F 'explicit_test_database_required' /tmp/test638-no-db-upload.out >/dev/null
grep -F 'explicit_test_database_required' /tmp/test638-no-db-host.out >/dev/null

STAGE=L5
echo "L5: nonzero, timeout, signal, missing summary, and spawn failure cannot greenwash"
printf '%s\n' 'import {test} from "bun:test";' 'test("nonzero",()=>{throw new Error("test638_expected_nonzero")});' > server/src/test638-nonzero.test.ts
set +e
bun run --cwd server test --file=server/src/test638-nonzero.test.ts >/tmp/test638-nonzero.out 2>&1; nonzero_rc=$?
set -e
[[ $nonzero_rc -ne 0 ]] || { echo "FAIL: nonzero child greenwashed"; exit 1; }
grep -F 'FAIL_SUITE server/src/test638-nonzero.test.ts' /tmp/test638-nonzero.out >/dev/null
rm -f -- server/src/test638-nonzero.test.ts

printf '%s\n' 'import {test} from "bun:test";' 'test("timeout",async()=>{await Bun.sleep(30000)});' > server/src/test638-timeout.test.ts
set +e
bun run --cwd server test --file=server/src/test638-timeout.test.ts --timeout-ms=200 >/tmp/test638-timeout.out 2>&1; timeout_rc=$?
set -e
[[ $timeout_rc -ne 0 ]] || { echo "FAIL: timed-out child greenwashed"; exit 1; }
grep -F 'timeout=true' /tmp/test638-timeout.out >/dev/null
rm -f -- server/src/test638-timeout.test.ts

printf '%s\n' 'import {test} from "bun:test";' 'test("signal",async()=>{await Bun.sleep(30000)});' > server/src/test638-signal.test.ts
bun run --cwd server test --file=server/src/test638-signal.test.ts >/tmp/test638-signal.out 2>&1 & signal_pid=$!
for _ in $(seq 1 100); do grep -q '^TEST_DB_MAP' /tmp/test638-signal.out 2>/dev/null && break; sleep 0.02; done
kill -TERM "$signal_pid"
set +e
wait "$signal_pid"; signal_rc=$?
set -e
[[ $signal_rc -eq 143 ]] || { echo "FAIL: signalled runner rc=$signal_rc"; exit 1; }
sleep 0.2
! ps -eo args | grep -F 'bun test server/src/test638-signal.test.ts' | grep -v grep >/dev/null
rm -f -- server/src/test638-signal.test.ts

printf '%s\n' 'process.exit(0);' > server/src/test639-missing-summary.test.ts
set +e
bun run --cwd server test --file=server/src/test639-missing-summary.test.ts >/tmp/test639-missing-summary.out 2>&1; missing_summary_rc=$?
set -e
[[ $missing_summary_rc -ne 0 ]] || { echo "FAIL: missing child summary greenwashed"; exit 1; }
grep -F $'TEST_FILE_RESULT\tserver/src/test639-missing-summary.test.ts\tpass=0\tfail=0\tskip=0' /tmp/test639-missing-summary.out >/dev/null
grep -F 'SERVER_AGGREGATE_RESULT' /tmp/test639-missing-summary.out | grep -F '"bad":true' >/dev/null
rm -f -- server/src/test639-missing-summary.test.ts

mkdir -p /tmp/test639-no-bun
set +e
PATH=/tmp/test639-no-bun /usr/local/bin/bun server/scripts/test-aggregate.ts \
  --file=server/src/db-adapter-guard.test.ts >/tmp/test639-spawn-fail.out 2>&1; spawn_fail_rc=$?
set -e
[[ $spawn_fail_rc -ne 0 ]] || { echo "FAIL: child spawn failure greenwashed"; exit 1; }
grep -F $'TEST_FILE_RESULT\tserver/src/db-adapter-guard.test.ts\tpass=0\tfail=0\tskip=0\texpects=0\texit=null' /tmp/test639-spawn-fail.out >/dev/null
grep -F 'SERVER_AGGREGATE_RESULT' /tmp/test639-spawn-fail.out | grep -F '"bad":true' >/dev/null

STAGE=L5b
echo "L5b: slug collisions fail before --file filtering"
printf '%s\n' 'import {test,expect} from "bun:test";' 'test("flat collision fixture",()=>expect(true).toBe(true));' > server/src/test639-collision.test.ts
mkdir -p server/src/test639
printf '%s\n' 'import {test,expect} from "bun:test";' 'test("nested collision fixture",()=>expect(true).toBe(true));' > server/src/test639/collision.test.ts
set +e
bun run --cwd server test --file=server/src/test639-collision.test.ts >/tmp/test639-slug-collision.out 2>&1; slug_collision_rc=$?
set -e
[[ $slug_collision_rc -ne 0 ]] || { echo "FAIL: colliding test paths shared a slug"; exit 1; }
grep -F 'test slug collision "server-src-test639-collision.test.ts"' /tmp/test639-slug-collision.out >/dev/null
grep -F 'server/src/test639-collision.test.ts' /tmp/test639-slug-collision.out >/dev/null
grep -F 'server/src/test639/collision.test.ts' /tmp/test639-slug-collision.out >/dev/null

cp server/scripts/test-aggregate.ts server/scripts/test-aggregate-mutation.ts
# #2898 —— 这一行的形参从 files 改成了 enumerated（聚合器现在先排除进程级状态文件再筛 --file）。
sed -i '/^[[:space:]]*assertUniqueSlugs(enumerated);$/d' server/scripts/test-aggregate-mutation.ts
! grep -F 'assertUniqueSlugs(enumerated);' server/scripts/test-aggregate-mutation.ts >/dev/null
set +e
bun server/scripts/test-aggregate-mutation.ts --file=server/src/test639-collision.test.ts >/tmp/test639-slug-mutation.out 2>&1; slug_mutation_rc=$?
set -e
[[ $slug_mutation_rc -eq 0 ]] || { echo "FAIL: slug-guard mutation did not bypass collision gate"; exit 1; }
grep -F $'TEST_FILE_RESULT\tserver/src/test639-collision.test.ts\tpass=1\tfail=0' /tmp/test639-slug-mutation.out >/dev/null
rm -f -- server/src/test639-collision.test.ts server/src/test639/collision.test.ts server/scripts/test-aggregate-mutation.ts
rmdir server/src/test639

STAGE=L6
echo "L6: deletion of per-file DB split is witnessed-red"
cp server/scripts/test-aggregate.ts server/scripts/test-aggregate-mutation.ts
sed -i 's/const suiteRoot = join(runRoot, slugFor(file));/const suiteRoot = join(runRoot, "shared");/' server/scripts/test-aggregate-mutation.ts
grep -F 'const suiteRoot = join(runRoot, "shared");' server/scripts/test-aggregate-mutation.ts >/dev/null
rm -rf -- /tmp/test638-mut
ANET_SERVER_TEST_ROOT=/tmp/test638-mut ANET_SERVER_TEST_KEEP_ROOT=1 \
  bun server/scripts/test-aggregate-mutation.ts \
  --file=server/src/uploads-http.test.ts \
  --file=server/src/api-host-supervisors-fallback.test.ts >/tmp/test638-mutation.out 2>&1 || true
mut_maps=$(grep '^TEST_DB_MAP' /tmp/test638-mutation.out | cut -f3 | sort -u | wc -l)
[[ $mut_maps -eq 1 ]] || { echo "FAIL: isolation mutation did not collapse DB paths"; exit 1; }
[[ "$upload_db" != "$host_db" ]] || { echo "FAIL: positive isolation precondition missing"; exit 1; }
rm -f -- server/scripts/test-aggregate-mutation.ts

echo "source_commit=$TEST639_SOURCE_COMMIT"
echo "aggregate_key=$key1"
echo "run1_db_maps=$(grep -c '^TEST_DB_MAP' "$OUT1")"
echo "cross_suite_shapes=upload[$upload_shape],host[$host_shape]"
echo "nonzero_rc=$nonzero_rc timeout_rc=$timeout_rc signal_rc=$signal_rc missing_summary_rc=$missing_summary_rc spawn_fail_rc=$spawn_fail_rc"
echo "slug_collision_rc=$slug_collision_rc slug_guard_mutation_rc=$slug_mutation_rc mutation_unique_db_paths=$mut_maps"
echo "RESULT: PASS"
