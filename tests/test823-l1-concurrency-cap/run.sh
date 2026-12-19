#!/usr/bin/env bash
# test823 — scripts/qa.sh 的 L1 并发上限闸门
#
# 这道闸门的失效方向是 fail-open:QA_L1_MAX_PAR 拿到非数字时,bash 在算术
# 上下文里把它当 0,而 0 的语义恰好是「不限」—— 于是一个笔误会静默恢复
# 无上限运行。无上限时实测宿主 load1 顶到 58(8 核,同时跑着生产 hub、
# dashboard 与约 200 个 session),所以这条不是形式主义。
#
# 🔴 本套件跑的是**真的 scripts/qa.sh**,不是逻辑副本。
#    做法:把 `docker` 换成 PATH 上的桩。qa.sh 的 dockerrun() 是
#    `bash -c "$*"`,所以它会解析到桩;真实的闸门代码原样执行。
#    在副本上测只能证明副本自洽 —— 那正是本仓反复栽过的坑。
#
# 峰值用**事件流**算,不用采样:每次桩调用写下精确的 START / END 纳秒
# 时间戳,事后排序求最大重叠。采样会漏掉峰值,事件流不会。
#
# ── #1333（Vincent 精简测试的下一片）────────────────────────────────────
# 只缩小本套件对**真实 qa.sh** 的**输入规模**：用 QA_L1_ONLY 圈**固定 6 个已登记
# 套件**，仍然走原调度器与 docker/npm 桩；**判据一条不改**（非法值回退 / 08 十进制 /
# 默认值 / 0 逃生门 / 失败 rc / 成功-失败对照）。qa.sh 本身、并发默认值、超时与
# 套件登记都不在本片范围内。
set -uo pipefail

ROOT=/workspace
SRC=${TEST823_SOURCE_COMMIT:-}
[[ "$SRC" =~ ^[0-9a-f]{40}$ ]] || { echo "FAIL: TEST823_SOURCE_COMMIT 必须是一个完整的小写 SHA(收到 '${SRC}')" >&2; exit 1; }

# 🔴 光验格式不够 —— 任何 40 位十六进制都能通过,而报告里那个 SHA 可能
#    根本不含镜像里被测的文件。这正是 #801 上那条 P1 说的病,我建这个
#    套件时原样犯了一遍。
#    做法:构建时把 run.sh 在该 commit 下的 git blob 哈希作为 build-arg
#    传进来,这里就地重算镜像内文件的 blob 哈希并比对。git blob 哈希 =
#    sha1("blob <len>\0" + 内容),不需要容器里装 git。
EXPECT=${TEST823_RUNSH_BLOB:-}
[[ "$EXPECT" =~ ^[0-9a-f]{40}$ ]] || { echo "FAIL: TEST823_RUNSH_BLOB 缺失或格式不对 —— 无法把 SOURCE_COMMIT 绑到被测字节" >&2; exit 1; }
self=/workspace/run.sh
actual=$( { printf 'blob %d\0' "$(wc -c < "$self")"; cat "$self"; } | sha1sum | cut -d" " -f1 )
if [[ "$actual" != "$EXPECT" ]]; then
  echo "FAIL: 镜像里的 run.sh 与 SOURCE_COMMIT=$SRC 声称的不是同一份" >&2
  echo "      期望 blob $EXPECT,实际 $actual" >&2
  exit 1
fi

# ── #1333 固定输入规模（6 个已登记套件）─────────────────────────────────
#
# 🔴 数量必须**足够区分 cap=2 与 0(不限)**：桩的每条 run 睡 1.2s，6 条在 cap=2 下
#    峰值 ≤ 2，而在 0(不限)下明显 > 2 —— 下面 `zero` 用例的「峰值 > 2」断言正是靠
#    这个分辨力。所以不能把条数压到 3（那样两种配置都可能给出同一峰值）。
# 🔴 选择一旦失效（名字没有 qa.l1 标记即未登记、或空集合）**必须明确失败**：
#    qa.sh 对未登记名字会 exit 2，而下面的 sel_check 会因「实际跑到的套件数」
#    对不上而判红 —— 两条路都不会变成「空集合报绿」。
T823_ONLY=${T823_ONLY:-"test1627-test-margin test823-l1-concurrency-cap test612-start-admission test674-binding-generation test703-codex-turn-receipts test710-late-task-replies"}
T823_ONLY_COUNT=$(printf '%s\n' $T823_ONLY | wc -l | tr -d ' ')
if [[ "$T823_ONLY_COUNT" -lt 4 ]]; then
  echo "FAIL: T823_ONLY 至少 4 个套件（数量不足无法区分 cap=2 与「不限」）" >&2
  exit 1
fi
T823_SEL=${T823_SEL:-/tmp/t823-selection.txt}
: > "$T823_SEL"

BIN=/tmp/t823-bin
EV=/tmp/t823-events
mkdir -p "$BIN"

# ── docker 桩 ────────────────────────────────────────────────────────────
# build 是同步的,run 是后台的 —— 只有 run 会重叠。两者都记事件,
# 这样如果哪天 build 也被后台化,峰值会立刻反映出来。
cat > "$BIN/docker" <<'STUB'
#!/usr/bin/env bash
# build 是同步的、run 是后台的 —— 只有 run 会重叠。若两者同样耗时,
# run 之间几乎不重叠,峰值恒为 1,高上限下断言就失去分辨力(第一版如此)。
# 所以 build 尽量快,run 拉长,让并发真正显现出来。
# 只有真正的 `docker run` 才记事件。任何其它子命令(build/ps/rmi…)
# 都不该计入并发峰值 —— 否则峰值会被无关调用抬高,断言就不再是在测闸门。
[ "${1:-}" = "run" ] || exit 0
if [[ -n "${T823_ARGS:-}" ]]; then
  printf '%s\n' "$*" > "$T823_ARGS"
  exit 0
fi
printf 'S %s %s\n' "$(date +%s%N)" "$$" >> "$T823_EV"
sleep 1.2
printf 'E %s %s\n' "$(date +%s%N)" "$$" >> "$T823_EV"
# #1599 —— 让桩能按需失败。qa.sh 的「失败套件也要有 rc」那条断言需要一个
# 真的非零 docker run,而不是一个逻辑副本。
exit "${T823_RUN_RC:-0}"
STUB
chmod +x "$BIN/docker"

# npm 也要桩:qa.sh 会跑 `npm view … dist-tags.preview` 做 registry 快照。
# 容器是 --network none,真 npm 会一直等 DNS/连接超时,而不是快速失败 ——
# 第一版就是这么跑成超时的。桩掉它,让被测的闸门成为唯一的耗时来源。
cat > "$BIN/npm" <<'NPMSTUB'
#!/usr/bin/env bash
echo "0.0.0-stub"
exit 0
NPMSTUB
chmod +x "$BIN/npm"

export PATH="$BIN:$PATH"
export T823_EV="$EV"

peak() {                      # 从事件流算最大重叠
  sort -k2,2n "$1" | awk '
    $1=="S" { c++; if (c>m) m=c }
    $1=="E" { c-- }
    END     { print m+0 }'
}

nproc_val=$(nproc 2>/dev/null || echo 4)
fails=0
report=/tmp/report-test823.txt
: > "$report"

say() { echo "$*" | tee -a "$report"; }

say "# test823 — L1 concurrency cap gate"
say "source_commit=$SRC"
say "nproc=$nproc_val"
say ""

# 🔴 #1627 —— 每个用例各自的耗时,写进文件而不是变量。
#
#    起因:`L1-TIMING v1` 的第一份数据显示本套件是 L1 里最慢的一个
#    (119–120s,占 total 的 13.3%)。而本套件跑的是**真的 qa.sh --l1**,
#    也就是每次都遍历当时的**全部**套件 —— `run_case` 被调 5 次,
#    （#1333 起改为固定 6 个套件的 QA_L1_ONLY 子集：判据不变，规模不再随
#      L1_TESTS 增长而线性放大）,原注释保留如下:
#    所以 **L1 每加一个套件,这里要多跑它 5 遍**。
#    那个「每套件约 +1.8s」的边际成本此前是**从总数反推的估计**,不是实测。
#    这几行让它变成实测。
#
#    ⚠️ 为什么写文件而不是数组:`run_case` 的返回值走 stdout
#    (调用方 `IFS='|' read -r p eff warned <<< "$(run_case …)"`),
#    所以它是在**命令替换的子 shell** 里跑的 —— 子 shell 里 `ARR+=(…)` 的
#    修改出了子 shell 就没了。实测:数组写法拿到长度 0,文件写法拿到 1 行。
#    (同族:退出码穿过管道那一类 —— 都是「看起来执行了,作用域不对」。)
T823_TIMING=${T823_TIMING:-/tmp/t823-timing.txt}
: > "$T823_TIMING"

run_case() {                  # $1=用例名 $2=QA_L1_MAX_PAR 取值(空=不设)
  local name=$1 val=${2-}
  local _t0; _t0=$(date +%s%N)
  : > "$EV"
  local out=/tmp/t823-$name.log
  if [[ -n "${val:-}" || "${2+set}" == "set" ]]; then
    QA_L1_ONLY="$T823_ONLY" QA_L1_MAX_PAR="$val" bash "$ROOT/scripts/qa.sh" --l1 > "$out" 2>&1 || true
  else
    QA_L1_ONLY="$T823_ONLY" bash "$ROOT/scripts/qa.sh" --l1 > "$out" 2>&1 || true
  fi
  # #1333 —— 记下**本轮实际跑到几个套件**，供 sel_check 断「选择没失效」。
  #   写文件而不是变量：run_case 是在命令替换的子 shell 里跑的（见上面 T823_TIMING 那段）。
  printf '%s=%s\n' "$name" "$(grep -c '^· L1 done' "$out" 2>/dev/null || echo 0)" >> "$T823_SEL"
  local p; p=$(peak "$EV")
  # 只取 `= ` 之后那个数。原来用 grep -oE '[0-9]+' 会先命中 "L1" 里的 1 ——
  # 判据没在已知输入上校准过,于是四个用例全部报 1。
  local eff; eff=$(sed -n 's/.*L1 并发上限 = \([0-9][0-9]*\).*/\1/p' "$out" | head -1)
  [[ -n "$eff" ]] || eff="?"
  local warned=0; grep -q '不是非负整数' "$out" && warned=1
  printf '%s=%sms\n' "$name" "$(( ($(date +%s%N) - _t0) / 1000000 ))" >> "$T823_TIMING"
  echo "$p|$eff|$warned"
}

check() {                     # $1=用例 $2=实测 $3=期望 $4=说明
  if [[ "$2" == "$3" ]]; then say "  ok   $1: $4 (= $2)"
  else say "  FAIL $1: $4 —— 期望 $3,实测 $2"; fails=$((fails+1)); fi
}

# #1333 —— 「选择没失效」的守卫：本轮实际跑到的套件数必须等于固定子集大小。
# 空集合、名字写错（qa.sh 对未登记名字 exit 2）、或 --l1 根本没跑到 L1，
# 都会让计数对不上 ⇒ 明确红，而不是「0 个套件也 ALL PASS」。
sel_check() {                 # $1=用例名
  local got; got=$(sed -n "s/^$1=//p" "$T823_SEL" | tail -1)
  if [[ "${got:-0}" -eq "$T823_ONLY_COUNT" ]]; then
    say "  ok   $1: 本轮实际跑到 ${got}/${T823_ONLY_COUNT} 个套件（选择未失效）"
  else
    say "  FAIL $1: 选择失效 —— 实际只跑到 ${got:-0} 个套件（期望 ${T823_ONLY_COUNT}）；空集合/未登记名字都必须明确失败"
    fails=$((fails+1))
  fi
}

say "## 用例"

IFS='|' read -r p eff warned <<< "$(run_case cap2 2)"
say "- cap=2      峰值=$p 生效值=$eff 告警=$warned"
sel_check cap2
check cap2 "$eff" 2 "生效上限"
[[ "$p" -le 2 && "$p" -ge 1 ]] && say "  ok   cap2: 峰值 $p ≤ 2" || { say "  FAIL cap2: 峰值 $p 超过上限 2"; fails=$((fails+1)); }

# ── #1599 —— 失败的套件必须也能报出 rc ────────────────────────────────
#
# 🔴 缺陷:qa.sh 第 17 行是 `set -euo pipefail`,而它原来写的是
#        dockerrun "docker run --rm anet-$t" > … 2>&1
#        _rc=$?
#    `docker run` 一旦非零,**子 shell 在第一行就被 set -e 打死** ——
#    `_rc=$?`、TSV 落盘、`· L1 done … rc=%s` 一行都不会执行。
#    于是 `rc=%s` 这个占位符**只在 rc=0 时才打得出来**:它只在不需要它的时候工作。
#    实测(run 33301710195):67 行 `L1 done` **rc 全是 0**,而真正失败的那个套件
#    **一行都没有**。
#
# 两向:先证明失败时能拿到非零 rc,再证明成功时仍是 0(否则一个恒打 rc=1
# 的实现也能过第一条)。
say ""
say "## #1599 失败套件的 rc"

T823_RUN_RC=7 run_case failrc 2 >/dev/null
sel_check failrc
_fail_out=/tmp/t823-failrc.log
_rc_seen=$(sed -n 's/.*· L1 done .* rc=\([0-9][0-9]*\).*/\1/p' "$_fail_out" | sort -u | tr '\n' ',')
say "- docker run 恒返回 7 时,打印出的 rc 集合 = ${_rc_seen:-（一个 L1 done 都没有）}"
check failrc_nonzero "$_rc_seen" "7," "失败套件必须打出非零 rc"

_ok_out=/tmp/t823-cap2.log
_rc_ok=$(sed -n 's/.*· L1 done .* rc=\([0-9][0-9]*\).*/\1/p' "$_ok_out" | sort -u | tr '\n' ',')
say "- 正常情况下打印出的 rc 集合 = ${_rc_ok:-（无）}"
check failrc_zero "$_rc_ok" "0," "成功套件仍然是 0(否则恒非零的实现也能过上一条)"

IFS='|' read -r p eff warned <<< "$(run_case bad two)"
say "- 非法值 two  峰值=$p 生效值=$eff 告警=$warned"
sel_check bad
check bad_warn "$warned" 1 "必须告警"
check bad_eff  "$eff" "$nproc_val" "退回默认(不是静默不限)"

IFS='|' read -r p eff warned <<< "$(run_case octal 08)"
say "- 前导零 08   峰值=$p 生效值=$eff 告警=$warned"
sel_check octal
check octal_eff "$eff" 8 "按十进制解释,不是八进制报错/不限"

IFS='|' read -r p eff warned <<< "$(run_case zero 0)"
say "- 0(不限)   峰值=$p 生效值=$eff 告警=$warned"
sel_check zero
check zero_eff "$eff" 0 "0 保留为「不限」的逃生口"
# 只断言"生效值是 0"不够 —— 那只证明它被这么解析,没证明它真的放开了并发。
# 拿 cap=2 的峰值当对照:不限时必须明显更高。
if [[ "$p" -gt 2 ]]; then say "  ok   zero_conc: 不限时峰值 $p > cap2 的 2,确实放开了并发"
else say "  FAIL zero_conc: 不限时峰值只有 $p,与 cap=2 无区别 —— 「不限」没有被验证"; fails=$((fails+1)); fi

say ""
# #861. Exercise the real runner with an isolated suite and the same Docker stub.
test_args() (
  set -eu
  local tmp
  tmp=$(mktemp -d)
  mkdir -p "$tmp/scripts" "$tmp/tests/isolated"
  cp "$ROOT/scripts/qa.sh" "$tmp/scripts/"
  touch "$tmp/tests/isolated/qa.l1" "$tmp/tests/isolated/Dockerfile"
  cd "$tmp"
  export QA_L1_ONLY=isolated T823_ARGS="$tmp/forwarded"
  printf '%s\n' --init --cpus=2 --network=none --memory=512m >tests/isolated/docker-run.args
  bash scripts/qa.sh --l1 >"$tmp/valid" 2>&1
  grep -Fxq 'run --rm --init --cpus=2 --network=none --memory=512m anet-isolated' "$T823_ARGS"
  for invalid in '--network=host' '--cpus=2 --network=host'; do
    : >"$T823_ARGS"
    printf '%s\n' "$invalid" >tests/isolated/docker-run.args
    if bash scripts/qa.sh --l1 >"$tmp/denied" 2>&1; then exit 1; fi
    grep -q 'bad docker-run.args flag' "$tmp/denied"
    test ! -s "$T823_ARGS"
  done
)
test_args
check isolated_args "$?" 0 "only supported isolation and resource flags reach the Docker runner"

say "failures=$fails"
if [[ "$fails" -eq 0 ]]; then say "RESULT: PASS"; else say "RESULT: FAIL"; fi
cat "$report"
# 🔴 #1627 —— 一行固定格式的汇总,和 scripts/qa.sh 的 `L1-TIMING v1` 同族:
#    让「本套件为什么是 L1 里最慢的」可以跨 run 直接 grep,而不必翻日志。
#    格式一旦定下别改字段顺序 —— 改了,之前所有 run 的日志就对不上了(所以带 v1)。
#      gh api …/jobs/<id>/logs | grep -o 'T823-TIMING v1 .*'
if [[ -s "$T823_TIMING" ]]; then
  _cases=$(tr '\n' ',' < "$T823_TIMING" | sed 's/,$//')
  _sum=$(sed 's/[^=]*=//; s/ms$//' "$T823_TIMING" | awk '{s+=$1} END{print s+0}')
  echo "T823-TIMING v1 cases=$(wc -l < "$T823_TIMING" | tr -d ' ') totalMs=${_sum} ${_cases}"
fi

[[ "$fails" -eq 0 ]]
