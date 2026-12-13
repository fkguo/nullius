#!/usr/bin/env python3
"""Fail-closed structural check for a scientific-data-app design kit.

It verifies that the normative documents exist, carry the required sections, contain no
unresolved placeholders, and meet a few content signals. It is deliberately structural:
passing it is necessary, not sufficient.

Exit codes: 0 = pass, 1 = fail, 2 = usage/input error.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

PLACEHOLDER = re.compile(r"\{\{|<<<|\b(?:TODO|TBD|FIXME|FILLME)\b", re.I | re.ASCII)
HEADING = re.compile(r"^(#{1,6})\s+(.*)$")
CJK = r"\u4e00-\u9fff"

# file -> required sections, each a list of accepted aliases (English / Chinese)
FILES = {
    "AGENTS.md": {
        "gate": None,
        "sections": [
            ["read order", "阅读顺序"],
            ["authority", "权威"],
            ["rules", "规则"],
        ],
    },
    "docs/00-data-atlas.md": {
        "gate": "G0",
        "sections": [
            ["scope", "范围"],
            ["tables", "表结构", "全表"],
            ["identity", "身份"],
            ["cannot provide", "不能提供", "无法提供"],
            ["verification", "核验", "验证"],
        ],
    },
    "docs/01-product-ux.md": {
        "gate": "G1",
        "sections": [
            ["primary flows", "主流程", "核心流程"],
            ["navigation", "导航"],
            ["states", "状态"],
            ["non-goals", "非目标"],
        ],
    },
    "docs/02-interface-contract.md": {
        "gate": "G2",
        "sections": [
            ["interfaces", "接口"],
            ["error", "错误"],
            ["provenance", "溯源", "来源"],
            ["invariants", "不变量", "约束"],
        ],
    },
    "docs/03-frozen-rules.md": {
        "gate": "G3",
        "sections": [
            ["layers", "分层"],
            ["rules", "规则"],
            ["partition", "分区"],
            ["fixture", "夹具"],
            ["change control", "变更控制"],
        ],
    },
    "docs/04-acceptance-matrix.md": {
        "gate": "G4",
        "sections": [
            ["real-data examples", "真实数据", "真实例"],
            ["failure states", "失败状态"],
            ["exhaustive", "穷举", "全库"],
            ["synthetic", "合成"],
        ],
    },
    "docs/05-review-record.md": {
        "gate": None,
        "optional": True,
        "sections": [
            ["scope", "范围"],
            ["findings", "发现"],
            ["dispositions", "处置"],
            ["unverified", "未验证"],
            ["convergence", "收敛"],
        ],
    },
    "docs/07-release.md": {
        "gate": "G5",
        "sections": [
            ["toolchain", "工具链"],
            ["data licensing", "数据许可"],
            ["signing", "签名"],
            ["checklist", "清单"],
        ],
    },
}


def norm(text: str) -> str:
    return re.sub(r"[^0-9a-z" + CJK + r"]+", " ", text.lower()).strip()


def sections(text: str) -> list[tuple[str, str]]:
    """Collect ATX sections. Code samples cannot supply required headings."""
    lines = re.sub(r"<!--.*?(?:-->|\Z)", "", text, flags=re.S).splitlines()
    heads = []
    fence = ""
    for index, line in enumerate(lines):
        if fence:
            if re.fullmatch(fence[0] + "{" + str(len(fence)) + ",}", line.strip()):
                fence = ""
            continue
        marker = re.match(r"^ {0,3}(`{3,}|~{3,})", line)
        if marker:
            fence = marker[1]
            continue
        if match := HEADING.match(line.strip()):
            heads.append((index, len(match[1]), norm(match[2])))
    out = []
    for i, (start, level, title) in enumerate(heads):
        if i == 0 and level == 1 and all(other > 1 for _, other, _ in heads[1:]):
            continue  # document title
        end = next((j for j, depth, _ in heads[i+1:] if depth <= level), len(lines))
        body = "\n".join(ln for ln in lines[start + 1:end] if not HEADING.match(ln.strip()))
        out.append((title, body.strip()))
    return out


def matches(heading: str, alias: str) -> bool:
    if alias.isascii():
        return f" {norm(alias)} " in f" {heading} "
    return norm(alias) in heading


def check_file(root: Path, rel: str, spec: dict) -> list[dict]:
    checks: list[dict] = []
    path = root / rel
    if not path.exists():
        checks.append({"file": rel, "check": "exists", "ok": False, "detail": "missing"})
        return checks
    checks.append({"file": rel, "check": "exists", "ok": True, "detail": str(path)})

    try:
        text = path.read_text(encoding="utf-8")
    except UnicodeDecodeError as exc:
        checks.append(
            {"file": rel, "check": "utf-8", "ok": False, "detail": str(exc)}
        )
        return checks

    found = [m for m in PLACEHOLDER.finditer(text)]
    if found:
        where = []
        for match in found[:5]:
            line_no = text[: match.start()].count("\n") + 1
            where.append(f"line {line_no}")
        checks.append(
            {
                "file": rel,
                "check": "no_placeholders",
                "ok": False,
                "detail": f"{len(found)} placeholder(s): {', '.join(where)}",
            }
        )
    else:
        checks.append(
            {"file": rel, "check": "no_placeholders", "ok": True, "detail": "clean"}
        )

    bodies = {}
    parts = sections(text)
    for aliases in spec.get("sections", []):
        hits = [body for title, body in parts if any(matches(title, alias) for alias in aliases)]
        body = "\n".join(hits).strip()
        bodies[aliases[0]] = body
        checks.append({
            "file": rel, "check": "section:" + aliases[0], "ok": bool(body),
            "detail": "present" if body else "empty section" if hits else "required heading not located",
        })

    if spec.get("gate") == "G3":
        # Only local signals. A version number or a path elsewhere is irrelevant.
        checks.append({
            "file": rel, "check": "signal:partition_count",
            "ok": bool(re.search(r"\d", bodies["partition"])),
            "detail": "Check all counts and the total against the source data.",
        })
        checks.append({
            "file": rel, "check": "signal:fixture_path",
            "ok": bool(re.search(r"[\w.-]+[/\\][\w.-]+|[\w-]+\.\w+", bodies["fixture"])),
            "detail": "Check the fixture path and reproduce the file.",
        })
    if spec.get("gate") == "G4":
        rows = [line.strip().strip("|") for line in text.splitlines()]
        has_data = any(
            "|" in rows[i-1] and "|" in rows[i+1] and re.fullmatch(r"[\s:|-]+", row)
            and "|" in row and "-" in row and bool(rows[i+1].replace("|", "").strip())
            for i, row in enumerate(rows[1:-1], start=1)
        )
        checks.append({"file": rel, "check": "signal:table_rows", "ok": has_data,
                       "detail": "Check the examples and their expected outputs in the table."})

    return checks


def required_files(gate: str) -> list[tuple[str, dict]]:
    selected: list[tuple[str, dict]] = []
    for rel, spec in FILES.items():
        spec_gate = spec.get("gate")
        if spec.get("optional"):
            continue
        if spec_gate is None:
            selected.append((rel, spec))
        elif gate == "all" or gate == spec_gate:
            selected.append((rel, spec))
    return selected


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--kit-root", required=True, type=Path)
    parser.add_argument(
        "--gate",
        default="all",
        choices=["G0", "G1", "G2", "G3", "G4", "G5", "all"],
    )
    parser.add_argument("--json", action="store_true", help="print only the JSON verdict")
    args = parser.parse_args()

    root = args.kit_root.resolve()
    if not root.is_dir():
        print(f"check_kit: not a directory: {root}", file=sys.stderr)
        return 2

    checks: list[dict] = []
    for rel, spec in required_files(args.gate):
        checks.extend(check_file(root, rel, spec))

    failed = [check for check in checks if not check["ok"]]
    payload = {
        "schema": "scientific_data_app_kit_check_v1",
        "gate": args.gate,
        "kit_root": str(root),
        "passed": not failed,
        "checks": checks,
        "failed": len(failed),
    }

    if args.json:
        print(json.dumps(payload, ensure_ascii=False, sort_keys=True, indent=2))
    else:
        current = None
        for check in checks:
            if check["file"] != current:
                current = check["file"]
                print(f"\n{current}")
            mark = "ok  " if check["ok"] else "FAIL"
            print(f"  [{mark}] {check['check']}: {check['detail']}")
        print(
            f"\nverdict: {'PASS' if not failed else 'FAIL'} "
            f"({len(checks) - len(failed)}/{len(checks)} checks, gate {args.gate})"
        )

    return 0 if not failed else 1


if __name__ == "__main__":
    raise SystemExit(main())
