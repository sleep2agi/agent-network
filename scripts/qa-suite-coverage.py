#!/usr/bin/env python3
"""对照套件名的文字引用与仓库的实际登记规则。

原有统计只看 tests/*/run.sh 的目录名是否出现在工作流或 scripts/qa.sh。
保留 gap、cited_in_neither 和 --fail-on-gap 的口径，方便对照旧报告。
文字搜索会漏掉由 qa.l1 标记发现的套件，也会命中注释和路径过滤器。

registration 复用 .github/scripts/check-test-suite-registration.py，覆盖
Dockerfile 等其他入口，列出未登记、豁免与同时登记又豁免的目录。
两种统计都不能代替某次 CI 的运行日志。处理建议见 docs/qa/suite-triage.md。

    python3 scripts/qa-suite-coverage.py
    python3 scripts/qa-suite-coverage.py --json
    python3 scripts/qa-suite-coverage.py --selftest
    python3 scripts/qa-suite-coverage.py --fail-on-gap
"""
from __future__ import annotations

import argparse
import json
import re
import runpy
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TESTS = ROOT / "tests"
WORKFLOWS = ROOT / ".github" / "workflows"
QA_SH = ROOT / "scripts" / "qa.sh"


def suite_dirs() -> list[str]:
    """有 run.sh 的套件目录。没有 run.sh 的（纯 Dockerfile/文档）不算套件。"""
    return sorted(p.parent.name for p in TESTS.glob("*/run.sh"))


def cited(name: str, text: str) -> bool:
    # 词边界匹配：避免 test1 命中 test10 / test100
    return re.search(rf"(?<![\w.-]){re.escape(name)}(?![\w.-])", text) is not None


GATE = Path(".github/scripts/check-test-suite-registration.py")


def registration(dirs: list[str], gap: list[str], root: Path = ROOT) -> dict:
    # Use exactly the same suite domain, marker and registration rules as lint.
    gate = runpy.run_path(str(root / GATE))
    tests = root / "tests"
    suites = gate["suites"]()
    blob = gate["registration_blob"]()
    baseline = gate["load_baseline"]()
    if not suites or not blob or not baseline:
        raise ValueError("missing suite inventory, registration source or baseline")
    groups = gate["classify"](suites, blob, tests, baseline)
    l1 = [name for name in suites if (tests / name / "qa.l1").is_file()]
    # Give each text-only gap one disposition, even when two markers coexist.
    missing = set(gap)
    registered = set(groups["registered"])
    by_status = {
        "l1": sorted(missing.intersection(l1)),
        "other_registration": sorted((missing & registered).difference(l1)),
        "exempt_only": sorted((missing - registered).intersection(groups["exempt"])),
        "unassigned": sorted(missing.intersection(groups["orphans"])),
    }
    if sum(map(len, by_status.values())) != len(gap):
        raise ValueError("text-only gap did not reconcile with the suite inventory")
    return {
        "suite_dirs": len(suites),
        "registered": len(groups["registered"]),
        "exempt": len(groups["exempt"]),
        "also_exempt": sorted(set(groups["registered"]) & set(groups["exempt"])),
        "l1": l1,
        "gap_by_status": by_status,
        "without_run_sh": sorted(set(suites) - set(dirs)),
        "unassigned": groups["orphans"],
        "new": groups["new"],
    }


def selftest() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / GATE).parent.mkdir(parents=True)
        shutil.copyfile(ROOT / GATE, root / GATE)
        (root / "scripts").mkdir()
        (root / "scripts/qa.sh").write_text("run test-current")
        (root / "docs").mkdir()
        (root / "docs/test-suite-orphan-baseline.txt").write_text("test-old\n")
        names = ["test-marked", "test-optout", "test-current", "test-old", "test-new"]
        for name in names:
            entry = root / "tests" / name / "run.sh"
            entry.parent.mkdir(parents=True)
            entry.touch()
        docker = root / "tests/test-docker"
        docker.mkdir()
        (docker / "Dockerfile").touch()
        (docker / "qa.l1").touch()
        for name in ("test-optout", "test-marked"):
            (root / "tests" / name / "NOT-IN-CI.md").touch()
        (root / "tests/test-marked/qa.l1").touch()
        gap = [name for name in names if name != "test-current"]
        stats = registration(names, gap, root)
        assert stats["gap_by_status"] == {
            "l1": ["test-marked"], "other_registration": [],
            "exempt_only": ["test-optout"], "unassigned": ["test-new", "test-old"],
        }
        assert stats["also_exempt"] == ["test-marked"]
        assert stats["without_run_sh"] == ["test-docker"]
        assert stats["new"] == ["test-new"]
        (docker / "qa.l1").unlink()
        assert registration(names, gap, root)["new"] == ["test-docker", "test-new"]
    print("PASS suite registration and text-only gap reconciliation")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--fail-on-gap", action="store_true")
    ap.add_argument("--selftest", action="store_true")
    args = ap.parse_args()
    if args.selftest:
        return selftest()

    dirs = suite_dirs()
    if not dirs:
        print("no suite dirs found — wrong cwd?", file=sys.stderr)
        return 2

    wf_text = "\n".join(p.read_text() for p in sorted(WORKFLOWS.glob("*.yml")))
    qa_text = QA_SH.read_text() if QA_SH.exists() else ""

    # 动态全量遍历会推翻本脚本的结论，先检查
    dynamic = re.search(r"for\s+\w+\s+in\s+[^\n]*tests/\*", qa_text + wf_text)

    in_wf = [d for d in dirs if cited(d, wf_text)]
    in_qa = [d for d in dirs if cited(d, qa_text)]
    gap = sorted(set(dirs) - set(in_wf) - set(in_qa))
    try:
        stats = registration(dirs, gap)
    except (OSError, ValueError) as exc:
        print(f"cannot read registration: {exc}", file=sys.stderr)
        return 2

    result = {
        "suite_dirs": len(dirs),
        "cited_in_workflows": len(in_wf),
        "cited_in_qa_sh": len(in_qa),
        "cited_in_neither": len(gap),
        "gap": gap,
        "registration": stats,
        "dynamic_globbing_detected": bool(dynamic),
    }

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"suite dirs            {len(dirs)}")
        print(f"cited in workflows    {len(in_wf)}")
        print(f"cited in scripts/qa.sh {len(in_qa)}")
        print(f"cited in neither      {len(gap)}")
        by_status = stats["gap_by_status"]
        print(f"其中 L1 标记 {len(by_status['l1'])}，其他登记 {len(by_status['other_registration'])}，"
              f"仅豁免 {len(by_status['exempt_only'])}，未登记 {len(by_status['unassigned'])}。")
        if dynamic:
            print("\n⚠️  检测到动态全量遍历（for … in tests/*）—— 上面的 'cited in neither' 不再成立")
        print(f"\n登记口径共 {stats['suite_dirs']} 个套件，其中 {len(stats['l1'])} 个有 qa.l1 标记。")
        print(f"登记 {stats['registered']}，豁免 {stats['exempt']}，两项重叠 {len(stats['also_exempt'])}。")
        if stats["also_exempt"]:
            print("需复核双重登记", ", ".join(stats["also_exempt"]))
        print(f"未登记 {len(stats['unassigned'])}，其中基线外新增 {len(stats['new'])}。")
        for d in stats["unassigned"]:
            print(f"  {d}")

    if args.fail_on_gap and gap:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
