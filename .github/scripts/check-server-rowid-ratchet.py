#!/usr/bin/env python3
"""防止 `server/src` 回潮新的 SQLite 专属 `rowid` 用法（#5431 PR-1）。

## 背景

2026-11-24（#3861 / #5431）：`server/src` 中多处查询依赖 SQLite 隐式 `rowid` 打破
`created_at` 同秒/同毫秒并列。PostgreSQL 没有隐式 `rowid`，未显式补列的表在 PG
方言下会直接报 `column "rowid" does not exist`。

经 #5431 第一阶段全量审计（基于 origin/main 逐条核查），现有 `server/src/**/*.ts`
（排除 `*.test.ts` 与纯注释）中的 `rowid` 全部落在以下受控集合内：
  - **A 类（11 处）**：明确仅在 SQLite-only 分支、SQLite→PG 离线迁移源端或 PG 启动
    `ADD COLUMN IF NOT EXISTS rowid BIGSERIAL` DDL 路径中执行；
  - **B 类（11 处，6 张表）**：会在 PG 方言执行，但所涉 6 张表（`inbox`、`user_inbox`、
    `nodes`、`daemon_provider_snapshots`、`session_source_transports`、`side_chat_operations`）
    均已通过 `db.ts` / `side-thread.ts` 的 PG 启动 DDL 显式声明 `rowid BIGSERIAL`。

## 判据（三条硬门）

1. **禁止未登记文件新增 `rowid`**：非白名单 `server/src/**/*.ts`（不含 `*.test.ts`）
   非注释代码中只要出现 `rowid` / `_rowid_`（不区分大小写）即判红。
2. **锁定白名单文件上限**：白名单内各文件非注释 `rowid` 行数 `<= max_hits`（只许减少，
   不许增加）。
3. **PG `rowid BIGSERIAL` 联动校验**：静态提取 `server/src` 中所有
   `ALTER TABLE … ADD COLUMN IF NOT EXISTS rowid BIGSERIAL` 声明的表集合，要求白名单中
   声明的每一张 B 类表都必须在该集合内——防止有人删掉 PG 补列或漏补新表。

    python3 .github/scripts/check-server-rowid-ratchet.py --selftest
    python3 .github/scripts/check-server-rowid-ratchet.py
"""

from __future__ import annotations

import re
import sys
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SRC_DIR = ROOT / "server" / "src"

ROWID_RE = re.compile(r"\b_?rowid_?\b", re.IGNORECASE)

# 静态解析 PG 启动补列 DDL：
#   1) 直接语句：ALTER TABLE side_chat_operations ADD COLUMN IF NOT EXISTS rowid BIGSERIAL
#   2) 数组循环：for (const table of ["nodes", ...]) db.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS rowid BIGSERIAL`)
PG_DIRECT_DDL_RE = re.compile(
    r"ALTER\s+TABLE\s+([A-Za-z_][A-Za-z0-9_]*)\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+rowid\s+BIGSERIAL\b",
    re.IGNORECASE,
)
PG_LOOP_DDL_RE = re.compile(
    r"for\s*\(\s*const\s+([A-Za-z_][A-Za-z0-9_]*)\s+of\s*\[([^\]]+)\]\s*\)"
    r"[^\n;]*ALTER\s+TABLE\s+\$\{\1\}\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+rowid\s+BIGSERIAL\b",
    re.IGNORECASE | re.DOTALL,
)
QUOTED_IDENT_RE = re.compile(r"""['"]([A-Za-z_][A-Za-z0-9_]*)['"]""")


@dataclass(frozen=True)
class AllowEntry:
    max_hits: int
    kind: str  # "A" | "B" | "A+B"
    b_tables: tuple[str, ...]
    reason: str


# 2026-11-30 #5431 逐条审计白名单（只许收缩，不许静默扩张）。
ALLOWLIST: dict[str, AllowEntry] = {
    "server/src/db.ts": AllowEntry(
        max_hits=4,
        kind="A+B",
        b_tables=("inbox",),
        reason="A: 2 SQLite-only task_terminal_events backfill + 1 PG BIGSERIAL DDL; B: 1 inbox ORDER BY rowid",
    ),
    "server/src/retention.ts": AllowEntry(
        max_hits=2,
        kind="A",
        b_tables=(),
        reason="A: SQLite-only batched retention delete (db.dialect !== 'sqlite' returns early)",
    ),
    "server/src/migrate-sqlite-to-pg.ts": AllowEntry(
        max_hits=7,
        kind="A",
        b_tables=(),
        reason="A: offline SQLite->PG migrator reading implicit SQLite rowid into PG rowid BIGSERIAL (lines 201/202 have 2 matches each)",
    ),
    "server/src/side-thread.ts": AllowEntry(
        max_hits=2,
        kind="A+B",
        b_tables=("side_chat_operations",),
        reason="A: 1 PG BIGSERIAL DDL; B: 1 side_chat_operations ORDER BY created_at,rowid",
    ),
    "server/src/human-inbox.ts": AllowEntry(
        max_hits=3,
        kind="B",
        b_tables=("inbox",),
        reason="B: inbox FIFO keyset cursor (PG rowid BIGSERIAL in db.ts)",
    ),
    "server/src/human-dm.ts": AllowEntry(
        max_hits=1,
        kind="B",
        b_tables=("user_inbox",),
        reason="B: user_inbox DM thread tie-breaker (PG rowid BIGSERIAL in db.ts)",
    ),
    "server/src/tools.ts": AllowEntry(
        max_hits=2,
        kind="B",
        b_tables=("inbox", "nodes"),
        reason="B: inbox get_inbox FIFO + nodes alias tie-breaker (PG rowid BIGSERIAL in db.ts)",
    ),
    "server/src/server.ts": AllowEntry(
        max_hits=2,
        kind="B",
        b_tables=("daemon_provider_snapshots",),
        reason="B: daemon_provider_snapshots GET/POST provider-selection tie-breaker (PG rowid BIGSERIAL in db.ts)",
    ),
    "server/src/session-source-transport.ts": AllowEntry(
        max_hits=1,
        kind="B",
        b_tables=("session_source_transports",),
        reason="B: session_source_transports daemon FIFO poll (PG rowid BIGSERIAL in db.ts)",
    ),
}


def strip_ts_comments(source: str) -> str:
    """剥离 TS 源码中的 `//` 与 `/* ... */` 注释，保留换行数与字符串/模板字面量内容。"""
    out: list[str] = []
    i = 0
    n = len(source)
    state = "normal"  # normal | line_comment | block_comment | single | double | template

    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""

        if state == "normal":
            if ch == "/" and nxt == "/":
                state = "line_comment"
                i += 2
                continue
            if ch == "/" and nxt == "*":
                state = "block_comment"
                out.append(" ")
                i += 2
                continue
            if ch == "'":
                state = "single"
                out.append(ch)
                i += 1
                continue
            if ch == '"':
                state = "double"
                out.append(ch)
                i += 1
                continue
            if ch == "`":
                state = "template"
                out.append(ch)
                i += 1
                continue
            out.append(ch)
            i += 1
        elif state == "line_comment":
            if ch == "\n":
                out.append("\n")
                state = "normal"
            i += 1
        elif state == "block_comment":
            if ch == "*" and nxt == "/":
                state = "normal"
                i += 2
                continue
            if ch == "\n":
                out.append("\n")
            i += 1
        elif state == "single":
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(source[i + 1])
                i += 2
                continue
            if ch == "'" or ch == "\n":
                state = "normal"
            i += 1
        elif state == "double":
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(source[i + 1])
                i += 2
                continue
            if ch == '"' or ch == "\n":
                state = "normal"
            i += 1
        elif state == "template":
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(source[i + 1])
                i += 2
                continue
            if ch == "`":
                state = "normal"
            i += 1

    return "".join(out)


def find_rowid_lines(source: str) -> list[tuple[int, str]]:
    """返回源码中所有非注释命中 `rowid` 的 (1-based 行号, 原行文本)，同一行命中多次按次数计。"""
    raw_lines = source.splitlines()
    stripped_lines = strip_ts_comments(source).splitlines()
    hits: list[tuple[int, str]] = []
    for idx, clean_line in enumerate(stripped_lines):
        matches = ROWID_RE.findall(clean_line)
        if matches:
            raw_text = raw_lines[idx].strip() if idx < len(raw_lines) else clean_line.strip()
            for _ in matches:
                hits.append((idx + 1, raw_text))
    return hits


def extract_pg_rowid_tables(files: dict[str, str]) -> set[str]:
    """从源码非注释内容中静态提取 PG 启动 DDL 显式声明了 `rowid BIGSERIAL` 的表名集合。"""
    tables: set[str] = set()
    for text in files.values():
        clean = strip_ts_comments(text)
        for m in PG_DIRECT_DDL_RE.finditer(clean):
            tables.add(m.group(1))
        for m in PG_LOOP_DDL_RE.finditer(clean):
            for ident in QUOTED_IDENT_RE.findall(m.group(2)):
                tables.add(ident)
    return tables


@dataclass
class CheckResult:
    errors: list[str]
    notices: list[str]
    file_hits: dict[str, list[tuple[int, str]]]
    pg_rowid_tables: set[str]

    @property
    def ok(self) -> bool:
        return len(self.errors) == 0


def evaluate(
    files: dict[str, str],
    allowlist: dict[str, AllowEntry] = ALLOWLIST,
) -> CheckResult:
    errors: list[str] = []
    notices: list[str] = []
    file_hits: dict[str, list[tuple[int, str]]] = {}

    for rel_path, content in sorted(files.items()):
        hits = find_rowid_lines(content)
        if hits:
            file_hits[rel_path] = hits

    # 1. 检查未在白名单中的文件
    for rel_path, hits in sorted(file_hits.items()):
        if rel_path not in allowlist:
            locs = ", ".join(f"{rel_path}:{ln}" for ln, _ in hits)
            errors.append(
                f"unallowlisted rowid usage in {rel_path} ({len(hits)} line(s)): {locs} — "
                "PostgreSQL has no implicit rowid; use an explicit PK/sequence column, guard "
                "behind db.dialect === 'sqlite', or register a PG rowid BIGSERIAL column + update allowlist."
            )

    # 2. 检查白名单内文件是否超出上限（减少则提示收缩）
    for rel_path, entry in sorted(allowlist.items()):
        hits = file_hits.get(rel_path, [])
        if len(hits) > entry.max_hits:
            locs = ", ".join(f"{rel_path}:{ln}" for ln, _ in hits)
            errors.append(
                f"rowid count grew in {rel_path}: found {len(hits)} > max {entry.max_hits} ({locs}). "
                "Do not add new implicit rowid queries without explicit PG compatibility review (#5431)."
            )
        elif len(hits) < entry.max_hits:
            notices.append(
                f"{rel_path}: rowid lines shrank ({len(hits)} < cap {entry.max_hits}) — "
                "consider tightening ALLOWLIST in check-server-rowid-ratchet.py."
            )

    # 3. 静态联动校验：所有声明为 B 类的表必须出现在 PG `ADD COLUMN IF NOT EXISTS rowid BIGSERIAL` 中
    pg_tables = extract_pg_rowid_tables(files)
    required_b_tables: dict[str, list[str]] = {}
    for rel_path, entry in sorted(allowlist.items()):
        # 若该文件里已经把 B 类 rowid 全部清零（0 命中），不阻断删列；只要仍有命中就强制联动校验。
        if entry.b_tables and len(file_hits.get(rel_path, [])) > 0:
            for tbl in entry.b_tables:
                required_b_tables.setdefault(tbl, []).append(rel_path)

    for tbl, refs in sorted(required_b_tables.items()):
        if tbl not in pg_tables:
            errors.append(
                f"B-class rowid table '{tbl}' (used by {', '.join(refs)}) is missing from "
                "PostgreSQL `ALTER TABLE ... ADD COLUMN IF NOT EXISTS rowid BIGSERIAL` declarations."
            )

    return CheckResult(
        errors=errors,
        notices=notices,
        file_hits=file_hits,
        pg_rowid_tables=pg_tables,
    )


def read_sources(src_dir: Path = SRC_DIR, root: Path = ROOT) -> dict[str, str]:
    if not src_dir.is_dir():
        return {}
    return {
        p.relative_to(root).as_posix(): p.read_text(encoding="utf-8", errors="replace")
        for p in sorted(src_dir.rglob("*.ts"))
        if not p.name.endswith(".test.ts")
    }


def selftest() -> int:
    fails = 0

    def check(label: str, got: object, want: object) -> None:
        nonlocal fails
        if got != want:
            print(f"  ✗ {label}: got {got!r}, want {want!r}")
            fails += 1
        else:
            print(f"  ✓ {label}")

    print("selftest — 注释剥离与字面量保护")
    check(
        "忽略 // 单行注释里的 rowid",
        find_rowid_lines("// ORDER BY rowid\nconst x = 1;\n"),
        [],
    )
    check(
        "忽略 /* ... */ 块注释（含多行）里的 rowid 且保留行号",
        find_rowid_lines("/*\n ORDER BY rowid\n*/\nconst q = 'ORDER BY rowid';\n"),
        [(4, "const q = 'ORDER BY rowid';")],
    )
    check(
        "字符串/模板字面量中含 // 时不误把后续 rowid 当注释吞掉",
        find_rowid_lines("const q = `SELECT 'http://x', rowid FROM t`;\n"),
        [(1, "const q = `SELECT 'http://x', rowid FROM t`;")],
    )
    check(
        "大小写不敏感匹配 ROWID 与 _rowid_",
        [ln for ln, _ in find_rowid_lines("const a = 'ORDER BY ROWID';\nconst b = 'SELECT _rowid_ FROM t';\n")],
        [1, 2],
    )

    print("selftest — 白名单与 PG BIGSERIAL 联动判据")
    mini_allow = {
        "server/src/db.ts": AllowEntry(2, "A", (), "sqlite + pg ddl"),
        "server/src/mod.ts": AllowEntry(1, "B", ("inbox",), "pg query"),
        "server/src/side.ts": AllowEntry(2, "A+B", ("side_ops",), "ddl + query"),
    }
    valid_files = {
        "server/src/db.ts": (
            'if (db.dialect === "sqlite") db.get("SELECT MAX(rowid) FROM tasks");\n'
            'if (db.dialect === "postgres") { for (const table of ["inbox"]) '
            'db.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS rowid BIGSERIAL`); }\n'
        ),
        "server/src/mod.ts": (
            "// comment mentioning rowid should be ignored\n"
            'const sql = "SELECT * FROM inbox ORDER BY created_at, rowid";\n'
        ),
        "server/src/side.ts": (
            'if (db.dialect === "postgres") db.exec("ALTER TABLE side_ops ADD COLUMN IF NOT EXISTS rowid BIGSERIAL");\n'
            'const sql = "SELECT * FROM side_ops ORDER BY created_at, rowid";\n'
        ),
        "server/src/clean.ts": "// rowid in comment only\nexport const ok = true;\n",
    }
    r_ok = evaluate(valid_files, mini_allow)
    check("合法白名单 + PG BIGSERIAL 完整 ⇒ 通过", r_ok.ok, True)
    check("静态提取出全部 PG rowid BIGSERIAL 表", r_ok.pg_rowid_tables, {"inbox", "side_ops"})

    # 负例 1：未入白名单的新文件出现 rowid ⇒ 必判红
    bad_new_file = {**valid_files, "server/src/new-feature.ts": 'db.all("SELECT * FROM foo ORDER BY rowid");\n'}
    r_new = evaluate(bad_new_file, mini_allow)
    check("🔴 新增未登记文件的 rowid ⇒ 判红", r_new.ok, False)
    check("报错点名新文件", any("new-feature.ts:1" in e for e in r_new.errors), True)

    # 负例 2：白名单文件内新增超上限的 rowid（含同一行追加第二处）⇒ 必判红
    bad_grew = {
        **valid_files,
        "server/src/mod.ts": (
            'const a = "SELECT * FROM inbox ORDER BY rowid";\n'
            'const b = "SELECT * FROM tasks ORDER BY rowid";\n'
        ),
    }
    r_grew = evaluate(bad_grew, mini_allow)
    check("🔴 白名单文件 rowid 超上限 ⇒ 判红", r_grew.ok, False)
    check("报错说明超上限", any("found 2 > max 1" in e for e in r_grew.errors), True)

    bad_same_line = {
        **valid_files,
        "server/src/mod.ts": 'const a = "SELECT * FROM inbox ORDER BY rowid"; const b = "SELECT * FROM tasks ORDER BY rowid";\n',
    }
    r_same_line = evaluate(bad_same_line, mini_allow)
    check("🔴 同一行追加第二处 rowid 不能绕过上限 ⇒ 判红", r_same_line.ok, False)

    # 负例 3：B 类表未进 PG rowid BIGSERIAL 集合 ⇒ 必判红
    bad_missing_pg = {
        **valid_files,
        "server/src/db.ts": 'if (db.dialect === "sqlite") db.get("SELECT MAX(rowid) FROM tasks");\n',
    }
    r_missing = evaluate(bad_missing_pg, mini_allow)
    check("🔴 B 类表缺失 PG rowid BIGSERIAL 声明 ⇒ 判红", r_missing.ok, False)
    check("报错点名缺失表 inbox", any("'inbox'" in e and "missing" in e for e in r_missing.errors), True)

    # 负例 4：直接 DDL 声明被注释掉 ⇒ 不算已声明，必判红
    bad_commented_ddl = {
        **valid_files,
        "server/src/side.ts": (
            '// db.exec("ALTER TABLE side_ops ADD COLUMN IF NOT EXISTS rowid BIGSERIAL");\n'
            'const sql = "SELECT * FROM side_ops ORDER BY created_at, rowid";\n'
        ),
    }
    r_commented = evaluate(bad_commented_ddl, mini_allow)
    check("🔴 被注释掉的 PG BIGSERIAL DDL 不算数 ⇒ 判红", r_commented.ok, False)

    # 正例：白名单文件内 rowid 减少 ⇒ 通过并给收缩提示
    shrank_files = {**valid_files, "server/src/mod.ts": "export const cleaned = true;\n"}
    r_shrank = evaluate(shrank_files, mini_allow)
    check("白名单文件 rowid 减少 ⇒ 通过且提示收缩", (r_shrank.ok, len(r_shrank.notices) > 0), (True, True))

    print(f"\nselftest: {'PASS' if fails == 0 else f'FAIL ({fails})'}")
    return 1 if fails else 0


def run() -> int:
    files = read_sources()
    if not files:
        print(f"::error::no non-test .ts files found under {SRC_DIR} — scope regression, refusing to pass", file=sys.stderr)
        return 2

    res = evaluate(files)
    total_hits = sum(len(v) for v in res.file_hits.values())
    total_cap = sum(e.max_hits for e in ALLOWLIST.values())
    print(
        f"server-rowid-ratchet: scanned {len(files)} file(s); "
        f"non-comment rowid occurrences = {total_hits} (cap {total_cap}); "
        f"PG rowid BIGSERIAL tables = {sorted(res.pg_rowid_tables)}"
    )

    for notice in res.notices:
        print(f"::notice::{notice}")
    for err in res.errors:
        print(f"::error::{err}")

    return 1 if not res.ok else 0


def main() -> int:
    if "--selftest" in sys.argv:
        return selftest()
    return run()


if __name__ == "__main__":
    sys.exit(main())
