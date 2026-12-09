#!/usr/bin/env python3
"""节点版本分布 + 升级清单（只读）。

2026-10-31 —— 为什么需要它：

「182 条因共享会话忙未提交」这件事，卡上一度写成「某几台老节点没升级」。
实际读下来是 **57/62 台 agent-node 都在 .166 之前** —— 不是坏节点，是升级没铺开。
而这条读数有一个**分母陷阱**：

    sessions.version 把两个产品族放在同一列：
      2.5.0-preview.*    ← agent-node
      1.20.12-alpha.*    ← 另一条产品线
    直接对整列做「< 2.5.0-preview.166」会把 alpha 也数进去（我第一次就数成了 81 台）。

⇒ 所以本脚本**先分族，再比较**。跨族比较没有意义，而它看起来完全正常。

用法：
    python3 scripts/report-node-versions.py [--db PATH] [--since 2026-10-29]
                                            [--min-preview 166] [--json]

只读：以 SQLite `mode=ro` 打开，不建表、不写库。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
from collections import Counter

AGENT_NODE_RE = re.compile(r"^(2)\.(\d+)\.(\d+)(?:-preview\.(\d+))?$")
DESKTOP_ALPHA_RE = re.compile(r"^1\.20\.12-alpha\.(\d+)$")

# SemVer 2.0.0 §11 排序键：(major, minor, patch, is_stable, preview_num)
# 同 core 时正式版 (is_stable=1) 恒大于任何 preview (is_stable=0)。
VersionRank = tuple[int, int, int, int, int]


def classify(version: str) -> tuple[str, VersionRank | None]:
    """→ (族名, SemVer 排序键)。认不出的族给 ("other", None) —— 不猜。"""
    v = (version or "").strip()
    m = AGENT_NODE_RE.match(v)
    if m:
        major, minor, patch = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if m.group(4) is None:
            return "agent-node", (major, minor, patch, 1, 0)
        return "agent-node", (major, minor, patch, 0, int(m.group(4)))
    m = DESKTOP_ALPHA_RE.match(v)
    if m:
        return "desktop-alpha", (1, 20, 12, 0, int(m.group(1)))
    return "other", None


def selftest() -> int:
    checks = [
        ("2.5.0-preview.166 -> agent-node", classify("2.5.0-preview.166") == ("agent-node", (2, 5, 0, 0, 166))),
        ("2.5.0 -> agent-node (stable)", classify("2.5.0") == ("agent-node", (2, 5, 0, 1, 0))),
        ("2.5.1 -> agent-node (stable)", classify("2.5.1") == ("agent-node", (2, 5, 1, 1, 0))),
        ("2.5.0 > 2.5.0-preview.999", classify("2.5.0")[1] > classify("2.5.0-preview.999")[1]),  # type: ignore[operator]
        ("2.5.1 > 2.5.0", classify("2.5.1")[1] > classify("2.5.0")[1]),  # type: ignore[operator]
        ("2.5.0 >= min_preview(166)", classify("2.5.0")[1] >= (2, 5, 0, 0, 166)),  # type: ignore[operator]
        ("2.4.9 < min_preview(166)", classify("2.4.9")[1] < (2, 5, 0, 0, 166)),  # type: ignore[operator]
        ("desktop-alpha stays separate", classify("1.20.12-alpha.5") == ("desktop-alpha", (1, 20, 12, 0, 5))),
        ("unknown stays other", classify("0.0.0-custom") == ("other", None)),
    ]
    bad = [name for name, ok in checks if not ok]
    for name, ok in checks:
        print(f"  {'ok  ' if ok else 'FAIL'} {name}")
    print(f"selftest: {len(checks) - len(bad)}/{len(checks)} ok")
    return 1 if bad else 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--selftest", action="store_true")
    ap.add_argument("--db", default=os.path.expanduser("~/.commhub/commhub.db"))
    ap.add_argument("--since", default="2026-10-29", help="只看这个时刻之后还活着的 session")
    ap.add_argument("--min-preview", type=int, default=166,
                    help="agent-node 的最低可接受 2.5.0-preview 序号（正式版 2.5.0+ 恒满足）")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    if args.selftest:
        return selftest()

    if not os.path.exists(args.db):
        print(f"✗ 找不到 {args.db}", file=sys.stderr)
        return 2

    con = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
    rows = list(con.execute(
        "SELECT alias, version, last_seen_at FROM sessions "
        "WHERE coalesce(version,'') <> '' AND coalesce(last_seen_at,'') >= ?",
        (args.since,),
    ))
    con.close()

    min_rank: VersionRank = (2, 5, 0, 0, args.min_preview)
    fam_counts: Counter[str] = Counter()
    an_rows: list[tuple[str, str, VersionRank | None, str]] = []
    for alias, version, seen in rows:
        fam, rank = classify(version or "")
        fam_counts[fam] += 1
        if fam == "agent-node":
            an_rows.append((alias, version or "", rank, seen or ""))

    old = sorted((r for r in an_rows if (r[2] is None or r[2] < min_rank)),
                 key=lambda r: (r[2] is not None, r[2] or (0, 0, 0, 0, -1)))
    new = sorted((r for r in an_rows if r[2] is not None and r[2] >= min_rank),
                 key=lambda r: r[2] or (0, 0, 0, 0, 0), reverse=True)

    if args.json:
        print(json.dumps({
            "families": dict(fam_counts),
            "agent_node_total": len(an_rows),
            "below_min": [{"alias": a, "version": v} for a, v, _, _ in old],
            "at_or_above_min": [{"alias": a, "version": v} for a, v, _, _ in new],
        }, ensure_ascii=False, indent=1))
        return 0

    print(f"库：{args.db}")
    print(f"活跃 session：{len(rows)} 条（since {args.since}）")
    if not rows:
        # 0 条不等于「没有节点」：最常见的原因是 --db 指到了另一个库
        #（本机节点自己的 HOME 下也有一个 .commhub），或 --since 太新。
        print("⚠ 读到 0 条 —— 先确认上面这个库是不是你要的那个；"
              "「0 条」与「没有节点」在输出上同形。", file=sys.stderr)
    print("按产品族拆分（**跨族版本号不可比**）：")
    for fam, n in fam_counts.most_common():
        print(f"  {fam:16s} {n}")
    print()
    print(f"agent-node {len(an_rows)} 台：< preview.{args.min_preview} = {len(old)}，"
          f">= preview.{args.min_preview} = {len(new)}")
    if old:
        print("\n需要升级（按版本分组）：")
        for ver, n in Counter(v for _, v, _, _ in old).most_common():
            print(f"  {ver:24s} {n} 台")
    if new:
        print("\n已在门槛之上：")
        for alias, ver, _, _ in new:
            print(f"  {alias}  {ver}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
