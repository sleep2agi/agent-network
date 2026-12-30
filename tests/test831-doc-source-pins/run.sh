#!/usr/bin/env bash
set -euo pipefail

# 🔴 不要用 `... | sort | head -1`。本文件顶上是 `set -euo pipefail`，而 `head -1`
#    读到第一行就退出、关掉管道，上游 `sort`/`grep` 拿到 SIGPIPE → 退出码 141
#    （128+13），pipefail 把它传出来，`set -e` 直接把脚本打死。
#    这不是假设:2026-08-19 CI 上真的这么红过一次 ——
#      [L5] the four review findings each have an assertion
#      ##[error]Process completed with exit code 141
#    L1–L4 全绿，死在 L5 的第一行，而那一行只是在挑一个夹具文件。
#    🔴 它是**时序相关**的，所以平时看起来一直是绿的；红的时候和真失败长得一样
#    （同一个 job 名、同样没有断言输出），最容易被当成"哪里真的坏了"去查。
first_md_under() {
  local _list
  _list=$(find "$1" \
    -path '*/node_modules/*' -prune -o \
    -path '*/.vitepress/cache/*' -prune -o \
    -path '*/.vitepress/dist/*' -prune -o \
    -name '*.md' -print | sort)
  [ -n "$_list" ] || { echo "FAIL: $1 下一个 .md 都没有 —— 夹具取集塌了" >&2; exit 1; }
  printf '%s' "${_list%%$'\n'*}"
}

# test831 —— 文档站源码行号 pin 的下限门(见 #831)
#
# 🔴 这道门证明的是「已知失效的那批不会变多」,不是「文档站的行号引用是对的」。
#    判据的召回率实测 5/10,边界写在 scripts/check-doc-source-pins.py 头部。
#    别在别处引用这道门的绿色去论证「#831 已解决」。

ROOT=/repo
CHECK="$ROOT/scripts/check-doc-source-pins.py"
BASELINE="$ROOT/docs/doc-source-pins-baseline.txt"

SOURCE_COMMIT=${TEST831_SOURCE_COMMIT:-}
[[ "$SOURCE_COMMIT" =~ ^[0-9a-f]{40}$ ]] || {
  echo "FAIL: SOURCE_COMMIT must be one full lowercase Git SHA" >&2; exit 1; }

# 与 test798 / test812 同:验 SHA 的格式不够,任何 40 位十六进制都能过。
# 把 run.sh 在该 commit 下的 git blob 哈希传进来就地重算比对。
RUNSH_BLOB=${TEST831_RUNSH_BLOB:-}
[[ "$RUNSH_BLOB" =~ ^[0-9a-f]{40}$ ]] || {
  echo "FAIL: TEST831_RUNSH_BLOB 缺失或格式不对 —— 无法把 SOURCE_COMMIT 绑到被测字节" >&2; exit 1; }
_self="$ROOT/tests/test831-doc-source-pins/run.sh"
_actual=$( { printf 'blob %d\0' "$(wc -c < "$_self")"; cat "$_self"; } | sha1sum | cut -d' ' -f1 )
[[ "$_actual" == "$RUNSH_BLOB" ]] || {
  echo "FAIL: 镜像里的 run.sh 与 SOURCE_COMMIT=$SOURCE_COMMIT 声称的不是同一份" >&2
  echo "      期望 blob $RUNSH_BLOB,实际 $_actual" >&2; exit 1; }

echo "# test831 — doc source-pin gate (🔴 三个计数是 -eq 精确相等,不是下界;名字里的 floor 是历史遗留)"
echo "source_commit=$SOURCE_COMMIT"
echo "runsh_blob=$_actual"
echo "python=$(python3 -V 2>&1)"

fail() { echo "FAIL: $*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# L0 — 分母。镜像里没有 .git,checker 走的是目录遍历那条路径。
#      这里把它实际扫到的数字打出来并与预期比对 —— 否则「扫到 0 个文件」和
#      「0 个坏 pin」打印出来是同一片绿。
# ---------------------------------------------------------------------------
echo "[L0] denominator"
out=$(python3 "$CHECK" "$ROOT")
printf '%s\n' "$out" | sed 's/^/  /'

mode=$(printf '%s' "$out" | sed -nE 's/^listing_mode=(.*)$/\1/p')
files=$(printf '%s' "$out" | sed -nE 's/^site_scanned_doc_files=([0-9]+)$/\1/p')
uniq=$(printf '%s' "$out" | sed -nE 's/^site_unique_pins=([0-9]+)$/\1/p')
occ=$(printf '%s' "$out" | sed -nE 's/^site_pin_occurrences=([0-9]+)$/\1/p')
broken=$(printf '%s' "$out" | sed -nE 's/^broken_pins=([0-9]+)$/\1/p')

[[ "$mode" == "walk" ]] || fail "镜像里应当走目录遍历,实际 listing_mode=$mode"
[[ "${files:-0}" -gt 0 ]]  || fail "扫到 0 个文档文件 —— 分母塌了"
[[ "${uniq:-0}" -gt 0 ]]   || fail "扫到 0 个 pin —— 分母塌了"

# 容器内遍历得到的数字必须与仓库里 git ls-files 得到的一致,否则容器内外
# 扫的范围分叉,「容器里绿」就推不出「仓库里绿」。这两个数是写死的预期值,
# 变了要人来确认是真变了还是扫漏了。
# 这三个数随 #831 的符号锚点改造逐批下降:106/70/141 → 106/53/107 → 106/27/53
# → 106/18/35 → 106/15/35。
# mcp-tools.md 中英两版各 17 处 `[源码 ↗]` 行号链接换成了「文件链接 + grep 提示」。
# 这道断言本来就是设计成"变了要人确认"的:那次变化是逐条核过的(17/17 原本
# 都指错,漂移 35–1194 行),不是扫漏。
#
# 2026-08-18:18 → 15。这次不是符号锚点改造,是 changelog 里三条引用**钉了提交**
# (#851 的 cli.ts#L61 / cli.ts#L2589,#834 的 server/src/index.ts#L253),
# 于是它们从 unique_pins 挪进了 pins_on_immutable_ref。逐条核过:
#
#     immutable: agent-network/bin/cli.ts#L61     -> 2 个文件(中/英 changelog)
#     immutable: agent-network/bin/cli.ts#L2589   -> 2 个文件
#     immutable: server/src/index.ts#L253         -> 2 个文件
#
# 正好 3 条,18 - 3 = 15。`occ` 仍是 35(钉提交不减少"出现次数",只改变引用形式),
# `files` 仍是 106 —— **只有一个数变了,而且变的原因能逐条指出来**。这正是这道
# 断言想逼出来的动作:数字变了要有人说清是进展还是扫漏,而不是把它改宽。
#
# 2026-08-30:files 125 → 127,`uniq`/`occ` 不变。新增 troubleshooting 两页
# (`node-stuck-lifecycle.md` 中英各一)。逐条核过:
#
#     git diff --name-only --diff-filter=A origin/main...HEAD -- 'docs-site/docs/**/*.md'
#       docs-site/docs/troubleshooting/node-stuck-lifecycle.md
#       docs-site/docs/en/troubleshooting/node-stuck-lifecycle.md
#     grep -c '#L[0-9]' <这两个文件>   →   0 / 0
#
# 两页都**没有**源码行号锚点,所以只有分母 +2,`uniq`(11)与 `occ`(28)一个没动 ——
# 与 origin/main 上实测的 125/11/28 相比,**只有一个数变了,且变的原因能指名道姓**。
# 🔴 方向也对:分母**变大**是"多了两个被扫的文件",不是覆盖面缩小。
# 若哪天这三个数往**小**里走,那才是要停下来查的那种变化。

# 2026-08-18(第二次):15 → 11,35 → 28。#810 把 docs-site 中英两版 api/rest.md 里
# 4 个唯一 pin 的 `#L` 锚点去掉了(链接保留,只是不再钉行号),逐条数得出来:
#
#     server/src/tools.ts#L521   ×2(中/英)
#     server/src/tools.ts#L571   ×2
#     server/src/tools.ts#L286   ×2
#     server/src/auth.ts#L184    ×1
#     ─────────────────────────────
#     唯一 4 个,出现 7 处
#
# 15 − 4 = 11,35 − 7 = 28,`files` 仍 106。**加回来的锚点数是 0**(diff 的 `+` 侧
# 一个 `#L` 都没有),所以这是净减少,不是"挪了个位置"。
#
# 2026-08-19:106 → 108。新增两个文档文件:
#     docs-site/docs/guide/app-shells.md
#     docs-site/docs/en/guide/app-shells.md
# **只有 `files` 变了**,`uniq` 仍 11、`occ` 仍 28 —— 因为这两页一个 `#L` 都没有
# (它们指向的是另一个仓的目录与命令,不是本仓某个文件的某一行)。
# 这道断言正是这么用的:**加文档要把分母显式抬上来,而不能让它自己长**;
# 三个数里只动了该动的那一个,另外两个不变本身就是证据。
#
# 2026-08-19:108 → 110。新增两个文档文件:
#     docs-site/docs/troubleshooting/is-this-node-alive.md
#     docs-site/docs/en/troubleshooting/is-this-node-alive.md
# 又是**只有 `files` 变了**,`uniq` 仍 11、`occ` 仍 28。CI 上这道门实测报的是
# `FAIL: 预期扫 108 个文档文件(= git ls-files 的结果),实际 110` ——
# 它不是被绕过的,是先红了我才来抬这个数,顺序是对的。
#
# 2026-08-25:110 → 111。新增恢复事务证据文件:
#     docs/tests/report-test1178-codex-upgrade-recovery.txt
# 它没有新增源码行号 pin，所以仍然只有 files 增加，uniq=11、occ=28 不变。
#
# 2026-08-26:111 → 119。公共 SkillHub 新增 4 个 reviewed seed skills,
# 每个版本包含一个 SKILL.md 与一个 metadata.json:
#     docs-site/docs/public/skillhub/skills/content-search-before-pr/1.0.0/SKILL.md
#     docs-site/docs/public/skillhub/skills/content-search-before-pr/1.0.0/metadata.json
#     docs-site/docs/public/skillhub/skills/invariant-denominator-check/1.0.0/SKILL.md
#     docs-site/docs/public/skillhub/skills/invariant-denominator-check/1.0.0/metadata.json
#     docs-site/docs/public/skillhub/skills/stop-chain-discipline/1.0.0/SKILL.md
#     docs-site/docs/public/skillhub/skills/stop-chain-discipline/1.0.0/metadata.json
#     docs-site/docs/public/skillhub/skills/witnessed-red-regression-gate/1.0.0/SKILL.md
#     docs-site/docs/public/skillhub/skills/witnessed-red-regression-gate/1.0.0/metadata.json
# 这些是 public catalog 的源文件,不是 .vitepress/dist 构建产物;所以分母应抬升。
#
# 抬的是**分母**(119 > 111),覆盖面变大不是变小。反过来那种「把数改小让门变绿」
# 的动作要当红线看:分母变小意味着有文件被移出取集,而假绿和真绿的输出逐字相同。
#
# 2026-08-28:119 → 121。新增支持矩阵(中英各一份):
#     docs-site/docs/guide/support-matrix.md
#     docs-site/docs/en/guide/support-matrix.md
# 又是**只有 `files` 变了**,`uniq` 仍 11、`occ` 不变 —— 三个数里只动了该动的那一个。
# CI 上先红("预期扫 119 …,实际 121")我才来抬,顺序是对的:
# 🔴 **先让它红,再抬分母**。反过来(先抬数再加文件)等于让门永远追不上,
#    而那种「把数改小让门变绿」的动作按本文件已有的红线看待。
# 2026-08-29:121 → 123。grok-tui 使用指南首次入库(中英各一份):
#     docs-site/docs/guide/grok-tui.md
#     docs-site/docs/en/guide/grok-tui.md
# 仍然**只有 `files` 变了**,`uniq` 仍 11、`occ` 仍 28(两页都没有 #L 源码行号 pin)。
# CI 上先红("预期扫 121 …,实际 123")我才来抬,顺序是对的。
# 2026-08-29:123 → 125。Codex TUI 安全重启 runbook 首次入库(中英各一份):
#     docs-site/docs/troubleshooting/codex-tui-node-restart.md
#     docs-site/docs/en/troubleshooting/codex-tui-node-restart.md
#   抬分母(123 → 125),覆盖面变大;CI 先红("预期扫 123,实际 125")才来抬,顺序对。
# 2026-08-30:uniq 11 → 9,occ 28 → 24。files 仍 127。与 2026-08-18(第二次)#810
#   同一类改造:把**指错代码的**行号锚点换成符号锚点(链接保留,不再钉行号)。
#   逐条数得出来 —— 2 个唯一 pin × 中英各一份 = 4 处出现:
#
#     server/src/db.ts#L94    ×2(docs-site/docs/{,en/}guide/dashboard.md)
#     server/src/db.ts#L201   ×2(docs-site/docs/{,en/}api/rest.md)
#
#   🔴 这两条**在 main 上就一直指错**,不是本次改动弄坏的:
#     · L94 被 dashboard.md 说成「tasks 的 8 个状态」,实际是 sessions 表
#       ALTER 列表结尾的 `]) {` —— 一直被 baseline 豁免着,所以没人看见。
#     · L201 被 rest.md 说成「audit_log 表 schema」,而 audit_log 实际在
#       main 的第 737 行 —— 差 500 多行。
#   🔴 更要紧的是 L201 差点**因为错误的原因变绿**:#1459 P1 移除两个索引之后,
#      L201 恰好落到一行 `CREATE INDEX ... idx_inbox_from` 上 —— 仍是错的代码,
#      但不再是空行/括号,而 broken 判据只看「是不是 trivial 行」。
#      门会绿,文档继续说谎。所以这次是**根治**(去行号)而不是重新校准行号。
#
#   ⚠️ 分母确实变小了(9/24 < 11/28)。按本文件的规矩这是"要停下来查"的方向,
#      所以理由写在上面:换掉的 4 处**全部指向错误代码**,用 4 个假锚换 2 个
#      drift-proof 的符号锚。`broken_pins` 与 origin/main 持平(都是 1,即那条基线)。
#
# 2026-08-30:files 127 → 129。新增 Codex TUI 安全重启 runbook(中英各一份):
#     docs-site/docs/guide/codex-tui-safe-restart.md
#     docs-site/docs/en/guide/codex-tui-safe-restart.md
# 仍然**只有 `files` 变了**,`uniq` 仍 9、`occ` 仍 24(两页都没有 #L 源码行号 pin)。
# CI 上先红("预期扫 127 …,实际 129")才来抬分母,顺序是对的。
#
# 2026-08-30:files 129 → 131。新增一条 public skillhub skill(#1540):
#     docs-site/docs/public/skillhub/skills/prove-the-fix-executed/1.0.0/SKILL.md
#     docs-site/docs/public/skillhub/skills/prove-the-fix-executed/1.0.0/metadata.json
#   🔴 **是 +2 不是 +1**:`check-doc-source-pins.py` 的 `SCANNED_SUFFIXES` 是
#   (.md .ts .tsx .js .json .vue) —— **.json 也算文档文件**。我第一次看到 +2 时
#   以为哪里多算了(只加了一个 .md),是去读那个常量才对上的。**别按"我加了几个 .md"推。**
#   `uniq` 仍 9、`occ` 仍 24(新加的 skill 里没有 #L 源码行号 pin)。
#   catalog.json 由 scripts/build-public-skillhub.mjs 生成,不是手改。
# 2026-08-31:files 131 → 133。新增「anet doctor 的输出怎么读」(中英各一份):
#     docs-site/docs/troubleshooting/reading-anet-doctor.md
#     docs-site/docs/en/troubleshooting/reading-anet-doctor.md
#   这次是 +2 = 两个 .md,与上一条那个「+2 其实是 1 个 .md + 1 个 .json」不同 ——
#   上面那条警告仍然成立,只是这次恰好按 .md 数也对。**不要因为这次对了就回去按 .md 推。**
#   `uniq` 仍 9、`occ` 仍 24:CI 只报了 files 那一条(「预期扫 131 …,实际 133」),
#   另两条没红 —— 这比我自己去数两页里有没有 #L pin 更可靠。
#   顺带记一笔:按 `SCANNED_SUFFIXES` 在 docs+docs-site 下自己数是 392 → 394,
#   与门的 131 → 133 **绝对值不同(门的扫描面更窄),但增量一致都是 +2**。
#   能确认的是增量,不是绝对值 —— 绝对值以门的输出为准。
# 2026-09-07:files 133 → 135。新增「桌面应用」指南(中英各一份):
#     docs-site/docs/guide/desktop-app.md
#     docs-site/docs/en/guide/desktop-app.md
#   +2 = 两个 .md(同 08-31 那次的形状;上面「别按 .md 数推」的警告仍成立)。
#   `uniq` 仍 9、`occ` 仍 24:CI(#1841 首轮)只报了 files 那一条(「预期扫 133 …,实际 135」)。
#
# 🔴 下面三条是 `-eq`(精确相等),**不是下界** —— job 名里的 "floor" 会误导。
#    新增/删除文档都会让 files 变,必须回来按实际值更新,并写清变的是哪个数、为什么。
# 2026-09-14:files 135 → 137。首页英雄区新增两个主题组件(HeroNetwork.vue / HeroLive.vue,#1868),
#   git ls-files 把它们算进 docs-site 文件集;pin 计数不变。
# 2026-09-23:files 137 → 139。新增 DSH 节点预览页 docs-site/docs/guide/dsh.md 与 en/guide/dsh.md(#1970);
#   两页不含源码行号 pin,uniq/occ 不变。CI 先红(「预期扫 137 …,实际 139」)才来抬。
# 2026-09-25:files 139 → 111。文档站瘦身第 3 步合并了 14 组重复/过短页面(中英各 14 页,共 28 个 .md):
#   ecosystem、skillhub/contribute、grok-copresence、grok-tui(→ 新 guide/grok,+1)、codex-tui-safe-restart、
#   troubleshooting/codex-tui-node-restart、app-shells、troubleshooting/node-stuck-lifecycle、
#   troubleshooting/case-feishu-silent-deny、troubleshooting/remote-node-cli-login、guide/versioning、preview/index、
#   faq、concepts/tokens、concepts/roles(15 删 + 1 增 = 净 −14/语言)。这些页都不含源码行号 pin,uniq/occ 不变。
# 2026-09-25:files 111 → 105,uniq 9 → 8,occ 24 → 22。文档站瘦身第 4 步:windows、deploy/docker、
#   one-shot-install 并入新的 guide/install(中英各 −3 +1),deploy/npm(中英)移出站点到
#   docs/sdk/npm-packages-and-sdk.{zh,en}.md(开发者参考)。唯一减少的 pin 是 npm 页里的
#   agent-network/src/client.ts#L262(中英各 1 处,2 处出现、1 个唯一 pin)—— 它随页面搬进 docs/,
#   由 `check-doc-symbol-pins.py .`(docs/ 那一侧)继续看着,不是丢失。
# 2026-09-25:files 105 → 103。文档站瘦身第 5 步:concepts/vendor-adapters 并入 guide/multi-model,
#   guide/sdk-deep-dive 移到 docs/sdk/(中英各 −2);deploy/daemon 拆出 deploy/keep-alive(中英各 +1)。
#   这几页都不含源码行号 pin,uniq/occ 不变。
# 2026-09-25:files 103 → 107。文档站瘦身第 6 步:api/rest.md 拆成 rest / rest-data / rest-admin 三页
#   (中英各 +2)。rest 页里的源码行号 pin 随段落原样搬进新文件,uniq/occ 仍是 8/22 —— 判定数没有减少。
# 2026-09-29:files 107 → 109。新增任务页(中英各一份):
#     docs-site/docs/guide/tasks.md
#     docs-site/docs/en/guide/tasks.md
#   两页都没有 #L 源码行号 pin(grep -c '#L[0-9]' → 0 / 0)。uniq 仍 8、occ 仍 22。
#   本地 checker:scanned_doc_files=109,unique_pins=8,pin_occurrences=22。
#   CI 先红(doc source-pin floor,预期 107)才来抬,顺序是对的。
# 2026-09-29:files 109 → 111。新增节点运行日志页(中英各一份):
#     docs-site/docs/guide/node-run-logs.md
#     docs-site/docs/en/guide/node-run-logs.md
#   两页都没有 #L 源码行号 pin。uniq 仍 8、occ 仍 22。
# 2026-09-29:files 111 → 113。新增定时任务页(中英各一份):
#     docs-site/docs/guide/schedules.md
#     docs-site/docs/en/guide/schedules.md
#   两页都没有 #L 源码行号 pin。uniq 仍 8、occ 仍 22。
# 2026-09-30:files 113 → 117。新增任务标签、多用户与权限(中英各一份):
#     docs-site/docs/guide/task-tags.md
#     docs-site/docs/en/guide/task-tags.md
#     docs-site/docs/guide/multi-user.md
#     docs-site/docs/en/guide/multi-user.md
#   四页都没有 #L 源码行号 pin。uniq 仍 7、occ 仍 20(#2097 已把 uniq/occ 收到 7/20)。
# 2026-09-30:files 117 → 119。新增 Hub 迁移页(中英各一份):
#     docs-site/docs/deploy/hub-migration.md
#     docs-site/docs/en/deploy/hub-migration.md
#   两页都没有 #L 源码行号 pin。uniq 仍 6、occ 仍 18。
#
# 2026-10-04:119 → 121。新增两个文档文件（#516 第 3 片，复制节点）:
#     docs-site/docs/guide/copy-node.md
#     docs-site/docs/en/guide/copy-node.md
# 只动分母；uniq / occ 是否变化以本套件在该提交上的实跑为准。
# 2026-10-04:121 → 123。新增 Codex 节点速查页（#532，中英各一份）:
#     docs-site/docs/guide/codex-cheatsheet.md
#     docs-site/docs/en/guide/codex-cheatsheet.md
#   两页都没有 #L 源码行号 pin。本套件先在该提交上红("预期扫 121 …,实际 123")才来抬。
# 2026-10-10:123 → 126。下载页入库(中英各一份)加一个主题组件:
#     docs-site/docs/download.md
#     docs-site/docs/en/download.md
#     docs-site/docs/.vitepress/theme/components/DownloadCatalog.vue
#   三页都没有 #L 源码行号 pin。本地 checker:scanned_doc_files=126,
#   unique_pins=2,pin_occurrences=10。CI 先红("预期扫 123 …,实际 126")才来抬。
# 2026-10-11:126 → 128。新增 OpenCode V2 指南页(中英各一份):
#     docs-site/docs/guide/opencode.md
#     docs-site/docs/en/guide/opencode.md
#   两页都没有 #L 源码行号 pin(grep -c '#L[0-9]' → 0 / 0)。
#   git ls-tree 相对 origin/main 只多这两个被扫后缀文件,没有删除。
#   本地 checker:scanned_doc_files=128,unique_pins=2,pin_occurrences=10。
#   CI 先红("预期扫 126 …,实际 128")才来抬。
# 2026-10-11:128 → 130。新增独立 anet 二进制说明页(中英各一份):
#     docs-site/docs/guide/standalone-binary.md
#     docs-site/docs/en/guide/standalone-binary.md
#   两页都没有 #L 源码行号 pin(grep 计数 #L → 0 / 0)。
#   本地 checker:scanned_doc_files=130,unique_pins=2,pin_occurrences=10。
#   CI 先红("预期扫 128 …,实际 130")才来抬。
# 2026-10-21:130 → 132。新增隐私政策页(中英各一份):
#     docs-site/docs/privacy.md
#     docs-site/docs/en/privacy.md
#   两页都没有 #L 源码行号 pin(grep 计数 #L → 0 / 0)。
#   本地 checker:scanned_doc_files=132,unique_pins=2,pin_occurrences=10,broken_pins=0。
#   CI 先红("预期扫 130 …,实际 132")才来抬。
# 2026-11-10:132 → 134。新首页的两个主题组件(#3453):
#     docs-site/docs/.vitepress/theme/components/HomeFx.vue
#     docs-site/docs/.vitepress/theme/components/HomeRuntimes.vue
#   两个文件都没有 #L 源码行号 pin(grep -c '#L[0-9]' → 0 / 0)。
#   本地 checker:scanned_doc_files=134,unique_pins=4,broken_pins=0。
#   CI 先红("预期扫 132 …,实际 134")才来抬。
# 2026-12-12:134 → 139。官网升级(#6132,PR #4176)新增 2 个企业页 + 3 个首页/企业页组件:
#     docs-site/docs/enterprise.md
#     docs-site/docs/en/enterprise.md
#     docs-site/docs/.vitepress/theme/components/HeroInteractiveDemo.vue
#     docs-site/docs/.vitepress/theme/components/HomeComparison.vue
#     docs-site/docs/.vitepress/theme/components/EnterprisePage.vue
#   5 个文件均不含 #L 源码行号 pin(uniq 仍 3、occ 仍 12、broken_pins 仍 0)。
#   CI 先红("预期扫 134 …,实际 139")才按实际值抬。
# 2026-12-14 PR #4263 新增 docs-site/docs/.vitepress/theme/LazyMermaid.ts。
# git 与 Docker 都扫描 140 个文件。仍是 3 个唯一锚点、12 次引用、0 个失效。
# 2026-12-15 PR #4326 新增 docs-site/docs/.vitepress/theme/components/WindowsFileCheck.vue。
# git ls-files 和 Docker 都扫描 141 个文件。新组件没有源码行号锚点。
# 2026-12-17 PR #4363 新增 docs-site/docs/.vitepress/theme/components/HubAddress.vue。
# git ls-files 与 Docker 同为 142 个文件，3 个唯一锚点，0 个失效。
# 2026-12-20 #6533 新增交互式模拟点击教学 6 个文件(docs/{,en/}tour.md、InteractiveTourPage.vue、
# tour/{TourActConvert.vue,TourStage.vue,tourData.ts})，均不含 #L 源码行号锚点:142 + 6 = 148，
# uniq 仍 3、occ 仍 12、broken_pins 仍 0。
# 首页新增 HomeRouting.vue。按 SCANNED_SUFFIXES 核对 Git 清单，148 → 149。
# 组件只绘制设备和连线，没有新增源码行号引用，唯一 pin 和出现次数仍为 3 和 12。
# 2026-12-26 PR #4597 拆出 tour/TourChat.vue、TourCreate.vue 和 useTour.ts。
# Git 清单和容器遍历均为 152 个文件，仍有 3 个唯一锚点、12 次引用、0 个失效。
# Cloud Hub 快速部署指南新增中英文各一页，没有新增源码行号锚点。
# 2026-12-31 PR #4743（#32）新增中英文 2027 共建页及组件 3 个文件（contributor.md、en/contributor.md、Contributor2027.vue），
# 均不含 #L 源码行号锚点：154 + 3 = 157，uniq 仍 3、occ 仍 12、broken_pins 仍 0。CI 先红（预期 154、实际 157）后抬分母。
# 2027-01-01 PR #4775（#43）新增中英文专题页 6 个文件（guide/{ai-assistant,hub-migration,secrets}.md 与 en/guide/ 对应 3 页），
# 均不含 #L 源码行号锚点：157 + 6 = 163，uniq 仍 3、occ 仍 12、broken_pins 仍 0。CI 先红（预期 157、实际 163）后抬分母。
# 2027-01-01 PR #4711（#7022）新增应用案例中英文页面与共享组件 3 个文件（cases.md、en/cases.md、UseCases.vue），
# 均不含 #L 源码行号锚点：163 + 3 = 166，uniq 仍 3、occ 仍 12、broken_pins 仍 0。
[[ "$files" -eq 166 ]] || fail "预期扫 166 个文档文件(= git ls-files 的结果),实际 $files"
# #2097: dashboard.md 中英两处 logAudit 行号链接改为文件 + 函数定位。
# 同一个 db.ts pin 减 1，两处引用减 2；没有减少扫描文件或放宽基线。
# 登录会话 PR:api/rest.md 中英两处 `auth.ts:209-199`(#L209)行号链接改为 `auth.ts login()` 函数定位 ——
# 那一行被本 PR 在 register() 里加的一行挤漂(check-doc-source-pins 报 trivial-line)。
# 同一个 auth.ts pin 减 1,两处引用减 2;没有减少扫描文件或放宽基线。
# #833: auth.ts getUserNetworks/listTokens/revokeToken/changePassword 的
# L447/L487/L540/L651 改为文件链接 + 原有函数定位；中英各四处。
# 唯一 pin 6-4=2，出现次数 18-8=10；123 个扫描文件和基线不变。
# 2026-10-29:uniq 2 → 4,occ 10 → 14,files 不变(132)。#1720 给 guide/agent-node 的环境变量
#   优先级一节补了源码行号锚点:中文 3 处(表行 #L42 + #L155、正文 #L155)、英文 1 处(正文 #L155)。
#   两个新的唯一 pin 都是 agent-node/src/node-secrets.ts(#L42 nodeSecretsPath、#L155 loadNodeSecrets);
#   为此 test831 的镜像也补了 `COPY agent-node /repo/agent-node`,否则它们被判 missing-file。
# 2026-11-26:uniq 4 → 3,occ 14 → 12。#3896 在 push.ts 顶部加了一行 import,KEEPALIVE_MS 从 L87 挪到 L88,
#   api/rest-data(中英各 1 处)的 `push.ts#L87` 成了失效 trivial-line pin。链接文字本来就写着符号名
#   `KEEPALIVE_MS`,所以去掉行号锚点、只链文件 —— 唯一 pin −1、出现 −2,files 不变。
[[ "$uniq"  -eq 3  ]] || fail "预期 3 个唯一 pin,实际 $uniq"
[[ "$occ"   -eq 12 ]] || fail "预期 12 处原始出现,实际 $occ"
echo "  OK  walk 路径与 git 路径给出同一份清单($files 文件 / $uniq 唯一 pin / $occ 处)"

# ---------------------------------------------------------------------------
# L1 — 干净树上必须绿
# ---------------------------------------------------------------------------
echo "[L1] clean tree passes"
python3 "$CHECK" "$ROOT" >/dev/null || fail "干净树上这道门就红了"
echo "  OK rc=0  broken_pins=$broken(全部在基线里)"

# ---------------------------------------------------------------------------
# L2 — witnessed-red ①:新增一个坏 pin,必须红,且红在「新的失效 pin」上
# ---------------------------------------------------------------------------
# #852: exercise docs/ independently. A working docs-site/ scan can mask a
# missing docs/ copy, a listing regression, or a skipped source directory.
echo "[L1b] repo docs must detect an out-of-range link"
repo_doc=$(first_md_under "$ROOT/docs")
cp "$repo_doc" /tmp/repo-doc.bak
printf '\n[bogus](https://github.com/sleep2agi/agent-network/blob/main/channel/commhub-channel.ts#L99999)\n' >> "$repo_doc"
rc=0
repo_mut=$(python3 "$CHECK" "$ROOT" 2>&1) || rc=$?
cp /tmp/repo-doc.bak "$repo_doc"
[[ "$rc" -eq 1 && "$repo_mut" == *channel/commhub-channel.ts#L99999* && "$repo_mut" == *line-out-of-range* ]] \
  || fail "docs/ 失效链接未被正确检出"
python3 "$CHECK" "$ROOT" >/dev/null || fail "docs/ 复原后未通过"
echo "  MUTATION_RED repo-docs-out-of-range rc=$rc"

echo "[L2] witnessed-red: a NEW broken pin must turn it red"
VICTIM=$(first_md_under "$ROOT/docs-site")
[[ -n "$VICTIM" ]] || fail "找不到可用于变异的文档"
cp "$VICTIM" /tmp/victim.bak
before=$(sha256sum "$VICTIM" | cut -d' ' -f1)
# 指向一个必然越界的行号 —— server/src/index.ts 在 main 上只有十几行。
printf '\n[bogus](https://github.com/sleep2agi/agent-network/blob/main/server/src/index.ts#L99999)\n' >> "$VICTIM"
after=$(sha256sum "$VICTIM" | cut -d' ' -f1)
[[ "$before" != "$after" ]] || fail "变异是字节 no-op"

set +e
mut=$(python3 "$CHECK" "$ROOT" 2>&1); rc=$?
set -e
cp /tmp/victim.bak "$VICTIM"
[[ "$rc" -ne 0 ]] || fail "新增坏 pin 之后这道门仍然绿"
printf '%s' "$mut" | grep -qF "个新的失效 pin" \
  || fail "红了,但不是红在「新的失效 pin」上:$(printf '%s' "$mut" | head -3)"
printf '%s' "$mut" | grep -qF "line-out-of-range" \
  || fail "红了,但没有把类别判成 line-out-of-range"
echo "  MUTATION_RED new-out-of-range-pin rc=$rc"

# 复原后必须回绿 —— 不然上面那个红可能是变异之外的东西造成的
python3 "$CHECK" "$ROOT" >/dev/null || fail "复原之后没有回绿,说明 L2 的红不止来自变异"
echo "  复原后回绿 ✓"

# ---------------------------------------------------------------------------
# L3 — witnessed-red ②:基线里塞一条并不失效的条目,必须红。
#      这一条守的是「基线只许缩小」:没有它,基线会慢慢变成坟场。
# ---------------------------------------------------------------------------
echo "[L3] witnessed-red: a baseline entry whose link no longer exists must turn it red"
cp "$BASELINE" /tmp/baseline.bak
printf 'server/src/auth.ts#L1\n' >> "$BASELINE"
set +e
mut2=$(python3 "$CHECK" "$ROOT" 2>&1); rc2=$?
set -e
cp /tmp/baseline.bak "$BASELINE"
[[ "$rc2" -ne 0 ]] || fail "基线里混进一条不失效的条目,门却是绿的"
# 注意文案:#843 的审查之后,判据改成「引用还在不在文档里」,不再是
# 「判据还标不标它」。塞进去的 auth.ts#L1 任何文档都没引用,所以走这条。
printf '%s' "$mut2" | grep -qF "对应的引用已经不在文档里了" \
  || fail "红了,但不是红在「基线条目对应的引用已不在文档里」上:$(printf '%s' "$mut2" | head -3)"
echo "  MUTATION_RED stale-baseline-entry rc=$rc2"

python3 "$CHECK" "$ROOT" >/dev/null || fail "复原基线后没有回绿"
echo "  复原后回绿 ✓"

# ---------------------------------------------------------------------------
# L4 — 判据的边界要能被别人看见,而不是只写在源码注释里。
#      #831 里已人工确认失效、但这套机械判据抓不到的那几条,必须仍然判不出来。
#      这条断言存在的意义是:哪天有人"改进"了判据,这里会红,提醒他去更新
#      文档里那个 5/10 的召回率数字,而不是让边界悄悄漂移。
# ---------------------------------------------------------------------------
echo "[L4] the known blind spots are still blind (so the documented recall stays honest)"
blind_ok=0
for pin in "server/src/tools.ts#L286" "server/src/tools.ts#L646" "server/src/tools.ts#L911"; do
  path=${pin%%#*}; line=${pin##*#L}
  if grep -qxF "$pin" "$BASELINE"; then
    fail "$pin 出现在基线里 —— 它本应是判据抓不到的那一类,边界变了"
  fi
  [[ -f "$ROOT/$path" ]] || fail "$path 不在镜像里"
  blind_ok=$((blind_ok+1))
done
echo "  OK  $blind_ok 条已知盲区仍未被判据覆盖(与文档里 5/10 的召回率一致)"

# ---------------------------------------------------------------------------
# L5 — #843 审查提的四条,各自一个断言。修了判据却没有断言,等于没修。
#      每条都用"注入 → 期望的红/绿 → 复原 → 回绿"的形状。
# ---------------------------------------------------------------------------
echo "[L5] the four review findings each have an assertion"
VICTIM2=$(first_md_under "$ROOT/docs-site")
cp "$VICTIM2" /tmp/victim2.bak
restore2() { cp /tmp/victim2.bak "$VICTIM2"; }

# ① 钉了不可变 SHA 的引用不属于这道门 —— 注入一个"在 HEAD 上必然越界"的 SHA pin,
#    门必须**仍然绿**(它管的是会漂的 main 引用,不是历史链接)。
#
# 🔴 断言的是**增量**,不是绝对值。原来这里写死 `pins_on_immutable_ref=1`,
#    那只在「仓里一条钉 SHA 的引用都没有」时成立 —— 写下它的时候确实成立,
#    所以它当时是对的。2026-08-18 之后仓里有 6 条(#851 三条 ×2 语言、#834
#    一条 ×2 语言),注入第 7 条,写死的 1 就红了 —— 而红的原因是**别人按这
#    道门的建议把行号 pin 钉成了提交**,也就是它自己想要的进展。
#
#    一个「只有在某个背景事实恰好为 0 时才成立」的断言,和一个正确的断言,
#    在当时的输出上完全一样。所以先量基线,再断言恰好 +1。
base_imm=$(python3 "$CHECK" "$ROOT" 2>/dev/null | sed -nE 's/^pins_on_immutable_ref=([0-9]+)$/\1/p')
[[ -n "$base_imm" ]] || fail "① 拿不到注入前的 pins_on_immutable_ref 基线"
printf '\n[sha](https://github.com/sleep2agi/agent-network/blob/0123456789abcdef0123456789abcdef01234567/server/src/index.ts#L99999)\n' >> "$VICTIM2"
set +e; out5=$(python3 "$CHECK" "$ROOT" 2>&1); rc5=$?; set -e
restore2
[[ "$rc5" -eq 0 ]] || fail "① 钉 SHA 的引用被当成漂移失效了(rc=$rc5)—— 那会惩罚按本工具建议做出的修改"
after_imm=$(printf '%s' "$out5" | sed -nE 's/^pins_on_immutable_ref=([0-9]+)$/\1/p')
[[ "$after_imm" -eq $((base_imm + 1)) ]] \
  || fail "① 钉 SHA 的引用没有被单独计数:注入前 $base_imm,注入后 $after_imm(应为 $((base_imm + 1)))"
echo "  ① 不可变 ref 被排除且单独计数(${base_imm} → ${after_imm}),门仍绿"

# ② #L0 必须判成越界。第一版只挡上界,content[-1] 会读到最后一行。
printf '\n[zero](https://github.com/sleep2agi/agent-network/blob/main/server/src/db.ts#L0)\n' >> "$VICTIM2"
set +e; out6=$(python3 "$CHECK" "$ROOT" 2>&1); rc6=$?; set -e
restore2
[[ "$rc6" -ne 0 ]] || fail "② #L0 没被判成失效 —— 行号是 1-based,0 会读到最后一行"
printf '%s' "$out6" | grep -q "line-out-of-range" || fail "② #L0 红了但类别不是 line-out-of-range"
echo "  ② #L0 判为 line-out-of-range rc=$rc6"

# ④ 路径穿越:仓库外的文件不能被当成健康锚点。
printf '\n[esc](https://github.com/sleep2agi/agent-network/blob/main/../../etc/passwd#L1)\n' >> "$VICTIM2"
set +e; out7=$(python3 "$CHECK" "$ROOT" 2>&1); rc7=$?; set -e
restore2
[[ "$rc7" -ne 0 ]] || fail "④ ../../etc/passwd 被判成健康锚点了"
printf '%s' "$out7" | grep -q "path-escapes-repo" || fail "④ 红了但类别不是 path-escapes-repo"
echo "  ④ 仓库外路径判为 path-escapes-repo rc=$rc7"

# ③ 基线语义:条目只在"文档里那个引用没了"时才该删。
#    造法:把一条基线条目对应的引用留在文档里,但让判据标不出它 ——
#    直接往基线里塞一条指向非平凡行、且文档里确实引用着的 pin。
#    期望:不红(它没消失),但要出现 drifted 警告。
DRIFT_PIN=$(python3 - "$ROOT" <<'PYX'
import re,sys,pathlib
root=pathlib.Path(sys.argv[1])
PIN=re.compile(r"blob/main/([^\s)#\"']+)#L(\d+)")
base={l.strip() for l in (root/'docs/doc-source-pins-baseline.txt').read_text(encoding='utf-8').splitlines()
      if l.strip() and not l.lstrip().startswith('#')}
for f in (root/'docs-site').rglob('*.md'):
    for m in PIN.finditer(f.read_text(encoding='utf-8')):
        k=f"{m.group(1)}#L{m.group(2)}"
        if k not in base:
            print(k); sys.exit(0)
PYX
)
[[ -n "$DRIFT_PIN" ]] || fail "③ 找不到一个「文档引用着但不在基线里」的 pin 来造场景"
cp "$BASELINE" /tmp/baseline2.bak
printf '%s\n' "$DRIFT_PIN" >> "$BASELINE"
set +e; out8=$(python3 "$CHECK" "$ROOT" 2>&1); rc8=$?; set -e
cp /tmp/baseline2.bak "$BASELINE"
[[ "$rc8" -eq 0 ]] || fail "③ 引用仍在文档里、只是判据标不出来,不该红(rc=$rc8):$(printf '%s' "$out8" | head -3)"
printf '%s' "$out8" | grep -qF "仍被文档引用" \
  || fail "③ 没有给出 drifted 警告 —— 这条会被悄悄当成'修好了'"
echo "  ③ 引用仍在文档里时不判为可删,并给出 drifted 警告(pin=$DRIFT_PIN)"

python3 "$CHECK" "$ROOT" >/dev/null || fail "L5 复原之后没有回绿"
echo "  复原后回绿 ✓"

# ---------------------------------------------------------------------------
# L6 — 符号锚点是否落在它声称的那个 tool 段。
#
#      #831 把行号锚点换成了「文件链接 + 可 grep 的串」,解决了行号会漂,却引入
#      一个更隐蔽的失效:**锚串确实存在,只是落在别的 tool 段**。「锚串存在」
#      这个检查放行不了它。#845 里连着出了两例,都不是靠工具发现的:
#        reassign_task 段 → 锚到 send_message / cancel_task 里的串
#        broadcast    段 → 锚到 "ack_inbox"
#      第一例我自己抓到就改了、没做全量审计,于是第二例由审查者发现。
#      这一层就是那次审计固化下来的 —— 一次性脚本抓到的错,下次还会漏。
# ---------------------------------------------------------------------------
echo "[L6] symbol anchors land in the tool section they claim"
SYMCHECK="$ROOT/scripts/check-mcp-tool-anchor-sections.py"
[[ -f "$SYMCHECK" ]] || fail "L6 的脚本不在镜像里:$SYMCHECK"
out9=$(python3 "$SYMCHECK" "$ROOT") || fail "干净树上 L6 就红了:$(printf '%s' "$out9" | tail -4)"
printf '%s\n' "$out9" | sed 's/^/  /'
anch=$(printf '%s' "$out9" | sed -nE 's/^anchors_checked=([0-9]+)$/\1/p')
regs=$(printf '%s' "$out9" | sed -nE 's/^tool_registrations=([0-9]+)$/\1/p')
[[ "${anch:-0}" -gt 0 ]] || fail "L6 一条锚串都没检查到 —— 分母塌了"
[[ "${regs:-0}" -gt 0 ]] || fail "L6 没解析出任何 tool 注册点 —— 分母塌了"

# witnessed-red:把 #845 里真实发生过的那个错重新注入 —— broadcast 段的参数表
# 锚到 "ack_inbox"。必须红,且红在 broadcast 那一行上。
# grep -m1 自己就在第一处匹配后退出，不需要 head 去关管道（见顶部 SIGPIPE 说明）。
BC=$(grep -n -m1 '^#\{2,4\} \?`\?broadcast`\?$' "$ROOT/docs-site/docs/api/mcp-tools.md" | cut -d: -f1)
[[ -n "$BC" ]] || fail "找不到 broadcast 章节,无法造 L6 的变异"
cp "$ROOT/docs-site/docs/api/mcp-tools.md" /tmp/mcp.bak
python3 - "$ROOT/docs-site/docs/api/mcp-tools.md" "$BC" <<'PYX'
import sys, pathlib
path, start = pathlib.Path(sys.argv[1]), int(sys.argv[2])
lines = path.read_text(encoding="utf-8").split("\n")
# 在 broadcast 章节里插一条锚到 ack_inbox 的引用 —— 这正是 #845 的原错
lines.insert(start, '参数（verify [`tools.ts`](https://github.com/sleep2agi/agent-network/blob/main/server/src/tools.ts) 搜 `"ack_inbox"`）：')
path.write_text("\n".join(lines), encoding="utf-8")
PYX
set +e; out10=$(python3 "$SYMCHECK" "$ROOT" 2>&1); rc10=$?; set -e
cp /tmp/mcp.bak "$ROOT/docs-site/docs/api/mcp-tools.md"
[[ "$rc10" -ne 0 ]] || fail "把 broadcast 的锚串写成 \"ack_inbox\" 之后 L6 仍然绿"
printf '%s' "$out10" | grep -qF "MISMATCH" || fail "L6 红了但没打出 MISMATCH"
printf '%s' "$out10" | grep -q "broadcast" || fail "L6 红了但没指出是 broadcast 那条"
echo "  MUTATION_RED broadcast-anchored-to-ack-inbox rc=$rc10"

python3 "$SYMCHECK" "$ROOT" >/dev/null || fail "L6 复原之后没有回绿"
echo "  复原后回绿 ✓  (anchors_checked=$anch, tool_registrations=$regs)"

# ---------------------------------------------------------------------------
# L7 — --write-baseline 只许缩小。
#
#      起因:#810 / #834 这类 PR 会让基线里某些条目对应的引用消失,门于是红在
#      「请从基线里删掉」。让人手工数该删哪几条,是把一个机械操作交给记忆力。
#      加了 --write-baseline 之后,那一步变成一条命令。
#
#      但这个开关天然危险:它离「一键把门变绿」只差一个条件判断。所以这一层
#      两个方向都要断言 —— 该删的时候要删得对,不该写的时候要拒绝。
# ---------------------------------------------------------------------------
echo "[L7] --write-baseline shrinks only"
cp "$BASELINE" /tmp/bl7.bak
VICTIM3=$(first_md_under "$ROOT/docs-site")
cp "$VICTIM3" /tmp/v7.bak

# ① 干净树上无事可做
out11=$(python3 "$CHECK" "$ROOT" --write-baseline) || fail "干净树上 --write-baseline 竟然非零"
printf '%s' "$out11" | grep -qF "基线已经是最新的" \
  || fail "干净树上应报「基线已经是最新的」,实际:$(printf '%s' "$out11" | tail -3)"
cmp -s "$BASELINE" /tmp/bl7.bak || fail "① 干净树上它却改写了基线"
echo "  ① 干净树:不改写,报「已是最新」"

# ② 出现新失效时必须拒绝写 —— 这是这个开关最危险的方向
printf '\n[l7](https://github.com/sleep2agi/agent-network/blob/main/server/src/index.ts#L99999)\n' >> "$VICTIM3"
set +e; out12=$(python3 "$CHECK" "$ROOT" --write-baseline 2>&1); rc12=$?; set -e
cp /tmp/v7.bak "$VICTIM3"
[[ "$rc12" -ne 0 ]] || fail "② 有新失效 pin 时 --write-baseline 竟然成功了"
printf '%s' "$out12" | grep -qF "拒绝写基线" || fail "② 红了但不是红在「拒绝写基线」上"
cmp -s "$BASELINE" /tmp/bl7.bak || fail "② 它拒绝了,却还是把基线写了"
echo "  MUTATION_RED write-baseline-refuses-new-failure rc=$rc12"

# ③ 引用消失时要删对,并保留表头注释
# 🔴 `grep -c` 在计数为 0 时退出码是 1,而这一段 set -e 是开着的
# ⇒ `VAR=$(grep -c …)` 会**静默**终止整个脚本(没有任何 FAIL 输出)。
# 而计数为 0 恰恰是这道门**清干净了**才会出现的状态 —— 又一次「门赢了自己就坏」。
#
# 🔴 场景**自己造,不借用当时基线里恰好有的条目**。
#    原来这里写 `target = base[0]` —— 于是 2026-08-30 基线被清空(#1502 那批文档
#    引用改成符号锚、最后一条失效 pin 随之消失)之后,这一步直接
#    `IndexError: list index out of range`,整个套件红,**而被测的行为完全正常**。
#    一个"门赢了自己就坏"的新变种:这次坏的不是判据,是判据的**夹具依赖**了
#    一个会归零的外部状态。现在造一条只属于本层的合成条目,基线空不空都能跑。
BL_BEFORE=$(grep -cv '^\s*#\|^\s*$' "$BASELINE" || true)
SYNTH_PIN='server/src/index.ts#L99999'
printf '\n[l7-synth](https://github.com/sleep2agi/agent-network/blob/main/%s)\n' "$SYNTH_PIN" >> "$VICTIM3"
printf '%s\n' "$SYNTH_PIN" >> "$BASELINE"
# 先确认这个"已知失效但已在基线里"的状态是绿的 —— 否则下面那步转绿说明不了什么。
python3 "$CHECK" "$ROOT" >/dev/null || fail "③ 造场景之后门就该是绿的(失效 pin 在基线里)"
# 现在让引用消失:基线里那条就成了该删的残留。
cp /tmp/v7.bak "$VICTIM3"
echo "    (造场景:合成 pin $SYNTH_PIN 进基线,再让文档里的引用消失)"
out13=$(python3 "$CHECK" "$ROOT" --write-baseline) || fail "③ 有该删的条目时 --write-baseline 却非零"
printf '%s' "$out13" | grep -qF "已改写基线" || fail "③ 没报告改写"
BL_AFTER=$(grep -cv '^\s*#\|^\s*$' "$BASELINE" || true)
# 造场景时往基线加了 1 条,所以此处的比较基准是 BL_BEFORE+1。
[[ "$BL_AFTER" -eq "$BL_BEFORE" ]] \
  || fail "③ 基线没有把合成的那条删掉(造场景前 $BL_BEFORE,加 1 条之后应删回 $BL_BEFORE,实际 $BL_AFTER)"
head -1 "$BASELINE" | grep -q '^#' || fail "③ 改写把表头注释弄丢了"
python3 "$CHECK" "$ROOT" >/dev/null || fail "③ 改写之后门没有转绿"
echo "  ③ 引用消失时删对了($BL_BEFORE → +1 合成条目 → $BL_AFTER),表头保留,门转绿"

# 复原:文档与基线都还原
cd "$ROOT" && git status >/dev/null 2>&1 || true
python3 - "$ROOT" <<'PYX'
import sys, pathlib
root = pathlib.Path(sys.argv[1])
FAKE = "0123456789abcdef0123456789abcdef01234567"
listing = root/'.l7-touched'
files = [pathlib.Path(p) for p in listing.read_text(encoding='utf-8').split("\n") if p.strip()] if listing.exists() else []
for f in files:
    t = f.read_text(encoding='utf-8')
    f.write_text(t.replace(f"blob/{FAKE}/", "blob/main/"), encoding='utf-8')
if listing.exists():
    listing.unlink()
# 断言复原彻底:合成 SHA 在整个 docs-site 里必须一个都不剩。
left = [str(f) for f in (root/'docs-site').rglob('*.md') if FAKE in f.read_text(encoding='utf-8')]
if left:
    raise SystemExit(f"L7 复原不彻底,合成 SHA 仍残留于: {left}")
PYX
cp /tmp/bl7.bak "$BASELINE"
python3 "$CHECK" "$ROOT" >/dev/null || fail "L7 复原之后没有回绿"
echo "  复原后回绿 ✓"

# ---------------------------------------------------------------------------
# L8 — mcp-tools.md 的索引必须列全 tools.ts 注册的每一个 tool
#
# 与 L6 判据不同,不要合并:L6 管「锚串落在对的 tool 段」,L8 管「一个都没漏」。
# 一份索引可以每条锚点都正确、同时漏掉 27 个工具 —— 2026-08-26 实测就是这样
# (注册 44 个、文档写 17 个、还点名了一个代码里不存在的 update_provider)。
# 漏写不会让任何东西变红,读者只是不知道有这个能力;app#173 就是这么来的。
# ---------------------------------------------------------------------------
echo "[L8] the tool index lists every registered tool"
COVCHECK="$ROOT/scripts/check-mcp-tool-index-coverage.py"
[[ -f "$COVCHECK" ]] || fail "L8 的脚本不在镜像里:$COVCHECK"
outc=$(python3 "$COVCHECK" "$ROOT") || fail "干净树上 L8 就红了:$(printf '%s' "$outc" | tail -4)"
printf '%s\n' "$outc" | sed 's/^/  /'
regs8=$(printf '%s' "$outc" | sed -nE 's/^tool_registrations=([0-9]+)$/\1/p')
[[ "${regs8:-0}" -gt 0 ]] || fail "L8 没解析出任何 tool 注册点 —— 分母塌了"

# witnessed-red:代码新增一个 tool 而文档没跟上,必须红。这是这道门唯一要防的事,
# 所以在这里真造一次,而不是相信它"应该会红"。
cp "$ROOT/server/src/tools.ts" /tmp/l8-tools.bak
python3 - "$ROOT" <<'PYX'
import sys, pathlib
p = pathlib.Path(sys.argv[1])/'server'/'src'/'tools.ts'
t = p.read_text(encoding='utf-8')
needle = 'server.tool('
assert t.count(needle) > 0, "L8 变异找不到注册点"
p.write_text(t.replace(needle, 'server.tool(\n    "l8_probe_tool",\n    "probe",\n    {},\n    async () => ({}),\n  );\n  server.tool(', 1), encoding='utf-8')
PYX
if python3 "$COVCHECK" "$ROOT" >/dev/null 2>&1; then
  cp /tmp/l8-tools.bak "$ROOT/server/src/tools.ts"
  fail "L8 变异存活:新注册的 tool 没写进索引,门却是绿的"
fi
echo "  MUTATION_RED new-tool-not-in-index rc=1"
cp /tmp/l8-tools.bak "$ROOT/server/src/tools.ts"
python3 "$COVCHECK" "$ROOT" >/dev/null || fail "L8 复原之后没有回绿"
echo "  复原后回绿 ✓"

# witnessed-red(#471):用 server.registerTool( 注册的新 tool 也必须被收进来。
# 原来的正则只认 server.tool(,于是 registerTool 注册的工具(严格 schema 的那几个)结构上看不见 ——
# 上面那条变异证明不了这条路。
cp "$ROOT/server/src/tools.ts" /tmp/l8-tools.bak
python3 - "$ROOT" <<'PYX'
import sys, pathlib
p = pathlib.Path(sys.argv[1])/'server'/'src'/'tools.ts'
t = p.read_text(encoding='utf-8')
needle = 'server.registerTool('
assert t.count(needle) > 0, "L8 变异找不到 registerTool 注册点"
p.write_text(t.replace(needle, 'server.registerTool(\n    "l8_probe_registertool",\n    { description: "probe" },\n    async () => ({}),\n  );\n  server.registerTool(', 1), encoding='utf-8')
PYX
if python3 "$COVCHECK" "$ROOT" >/dev/null 2>&1; then
  cp /tmp/l8-tools.bak "$ROOT/server/src/tools.ts"
  fail "L8 变异存活:registerTool 注册的新 tool 没写进索引,门却是绿的"
fi
echo "  MUTATION_RED new-registertool-not-in-index rc=1"
cp /tmp/l8-tools.bak "$ROOT/server/src/tools.ts"
python3 "$COVCHECK" "$ROOT" >/dev/null || fail "L8 复原之后没有回绿(registerTool)"
echo "  复原后回绿 ✓"

echo "RESULT: PASS"
