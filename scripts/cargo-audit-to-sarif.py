#!/usr/bin/env python3
"""
Convert authentic `cargo audit --json` output into SARIF 2.1.0 and a Markdown summary.

- Never fabricates an empty SARIF on malformed/missing input: exits with code 2 on tool/parse error.
- Exits with code 1 when one or more vulnerabilities are present (after writing valid SARIF + summary).
- Exits with code 0 when `cargo audit --json` succeeded with zero vulnerabilities.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Dict, List


def severity_to_sarif_level(advisory: Dict[str, Any]) -> str:
    cvss = str(advisory.get("cvss") or "").upper()
    # CVSS 3.x base score heuristic or explicit severity field
    sev = str(advisory.get("severity") or "").lower()
    if sev in ("critical", "high"):
        return "error"
    if sev in ("medium", "moderate"):
        return "warning"
    if "CVSS:3" in cvss:
        return "error"
    return "error"


def convert(audit_data: Dict[str, Any], lockfile_uri: str = "Cargo.lock") -> tuple[Dict[str, Any], List[Dict[str, Any]]]:
    if not isinstance(audit_data, dict) or "vulnerabilities" not in audit_data:
        raise ValueError("Input JSON is not a valid cargo-audit --json report (missing 'vulnerabilities').")

    vuln_obj = audit_data.get("vulnerabilities")
    if not isinstance(vuln_obj, dict):
        raise ValueError("Invalid cargo-audit JSON: 'vulnerabilities' must be an object.")
    if "list" not in vuln_obj or not isinstance(vuln_obj["list"], list):
        raise ValueError("Invalid cargo-audit JSON: 'vulnerabilities.list' is missing or not a list.")
    if "found" not in vuln_obj or not isinstance(vuln_obj["found"], bool):
        raise ValueError("Invalid cargo-audit JSON: 'vulnerabilities.found' is missing or not a boolean.")
    if "count" not in vuln_obj or not isinstance(vuln_obj["count"], int) or isinstance(vuln_obj["count"], bool):
        raise ValueError("Invalid cargo-audit JSON: 'vulnerabilities.count' is missing or not an integer.")

    vulns = vuln_obj["list"]
    if vuln_obj["count"] != len(vulns):
        raise ValueError(f"Inconsistent cargo-audit JSON: count={vuln_obj['count']} != len(list)={len(vulns)}.")
    if vuln_obj["found"] != (len(vulns) > 0):
        raise ValueError(f"Inconsistent cargo-audit JSON: found={vuln_obj['found']} with {len(vulns)} item(s).")

    rules: Dict[str, Dict[str, Any]] = {}
    results: List[Dict[str, Any]] = []
    summary_rows: List[Dict[str, Any]] = []

    for idx, item in enumerate(vulns):
        if not isinstance(item, dict):
            raise ValueError(f"Invalid cargo-audit JSON: vulnerabilities.list[{idx}] is not an object.")
        adv = item.get("advisory")
        pkg = item.get("package")
        if not isinstance(adv, dict) or not str(adv.get("id") or "").strip():
            raise ValueError(f"Invalid cargo-audit JSON: vulnerabilities.list[{idx}].advisory.id is missing.")
        if not isinstance(pkg, dict) or not str(pkg.get("name") or "").strip():
            raise ValueError(f"Invalid cargo-audit JSON: vulnerabilities.list[{idx}].package.name is missing.")
        adv_id = str(adv["id"]).strip()
        title = str(adv.get("title") or "Rust security advisory")
        url = str(adv.get("url") or f"https://rustsec.org/advisories/{adv_id}.html")
        desc = str(adv.get("description") or title)
        pkg_name = str(pkg["name"]).strip()
        pkg_ver = str(pkg.get("version") or "unknown")
        patched = ", ".join((item.get("versions") or {}).get("patched") or []) or "none"
        level = severity_to_sarif_level(adv)

        if adv_id not in rules:
            rules[adv_id] = {
                "id": adv_id,
                "name": adv_id,
                "shortDescription": {"text": title},
                "fullDescription": {"text": desc[:1000]},
                "helpUri": url,
                "properties": {"tags": ["security", "rust", "cargo-audit"]},
            }

        results.append({
            "ruleId": adv_id,
            "level": level,
            "message": {
                "text": f"{adv_id}: {title} in crate `{pkg_name}@{pkg_ver}` (patched: {patched}). See {url}"
            },
            "locations": [
                {
                    "physicalLocation": {
                        "artifactLocation": {"uri": lockfile_uri},
                        "region": {"startLine": 1},
                    }
                }
            ],
        })
        summary_rows.append({
            "id": adv_id,
            "crate": f"{pkg_name}@{pkg_ver}",
            "title": title,
            "patched": patched,
            "url": url,
        })

    sarif = {
        "version": "2.1.0",
        "$schema": "https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json",
        "runs": [
            {
                "tool": {
                    "driver": {
                        "name": "cargo-audit",
                        "informationUri": "https://rustsec.org/",
                        "rules": list(rules.values()),
                    }
                },
                "results": results,
            }
        ],
    }
    return sarif, summary_rows


def main() -> int:
    parser = argparse.ArgumentParser(description="Convert cargo-audit --json to SARIF 2.1.0")
    parser.add_argument("--input", required=True, help="Path to cargo-audit JSON file")
    parser.add_argument("--output", required=True, help="Path to output SARIF file")
    parser.add_argument("--summary", default="", help="Optional path to append Markdown summary (e.g. $GITHUB_STEP_SUMMARY)")
    args = parser.parse_args()

    try:
        raw = Path(args.input).read_text(encoding="utf-8")
        data = json.loads(raw)
        sarif, rows = convert(data)
        Path(args.output).write_text(json.dumps(sarif, indent=2) + "\n", encoding="utf-8")
    except Exception as exc:
        print(f"ERROR: failed to convert cargo-audit report: {exc}", file=sys.stderr)
        return 2

    if args.summary:
        lines = ["### Rust Dependency Audit (`cargo-audit`)", ""]
        if not rows:
            lines.append("No known Rust vulnerabilities found.")
        else:
            lines.append(f"Found **{len(rows)}** vulnerability advisory(ies):")
            lines.append("")
            lines.append("| Advisory | Crate | Patched | Title |")
            lines.append("| --- | --- | --- | --- |")
            for r in rows:
                lines.append(f"| [{r['id']}]({r['url']}) | `{r['crate']}` | `{r['patched']}` | {r['title']} |")
        with open(args.summary, "a", encoding="utf-8") as sf:
            sf.write("\n".join(lines) + "\n\n")

    return 1 if rows else 0


if __name__ == "__main__":
    raise SystemExit(main())
