#!/usr/bin/env python3
"""
Validate authentic `npm audit --audit-level=high --json` output and append a Markdown summary.

Exit codes:
  0: Valid, internally consistent report with zero HIGH/CRITICAL vulnerabilities and npm audit exit 0.
  1: Valid, internally consistent report containing one or more HIGH/CRITICAL vulnerabilities.
  2: Missing/malformed JSON, npm/registry error object, missing required numeric fields,
     inconsistent totals vs. vulnerabilities map, or exit-code/report mismatch.
     Never reports a clean pass on incomplete or corrupted output.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Tuple

SEVERITIES = ("info", "low", "moderate", "high", "critical")
REQUIRED_META_FIELDS = (*SEVERITIES, "total")


def _require_non_negative_int(obj: Dict[str, Any], key: str, context: str) -> int:
    if key not in obj:
        raise ValueError(f"Missing required field '{context}.{key}'.")
    val = obj[key]
    if isinstance(val, bool) or not isinstance(val, int):
        raise ValueError(f"Field '{context}.{key}' must be an integer, got {type(val).__name__}.")
    if val < 0:
        raise ValueError(f"Field '{context}.{key}' must be >= 0, got {val}.")
    return val


def validate_report(data: Any, audit_exit_code: int) -> Tuple[Dict[str, int], List[Tuple[str, str, Any]]]:
    if not isinstance(data, dict):
        raise ValueError("npm audit output root must be a JSON object.")
    if "error" in data:
        raise ValueError(f"npm audit returned an error object: {data['error']!r}")

    metadata = data.get("metadata")
    if not isinstance(metadata, dict):
        raise ValueError("Missing or invalid 'metadata' object in npm audit JSON.")
    meta_vulns = metadata.get("vulnerabilities")
    if not isinstance(meta_vulns, dict):
        raise ValueError("Missing or invalid 'metadata.vulnerabilities' object in npm audit JSON.")

    vulns = data.get("vulnerabilities")
    if not isinstance(vulns, dict):
        raise ValueError("Missing or invalid 'vulnerabilities' object in npm audit JSON.")

    counts: Dict[str, int] = {}
    for field in REQUIRED_META_FIELDS:
        counts[field] = _require_non_negative_int(meta_vulns, field, "metadata.vulnerabilities")

    summed = sum(counts[s] for s in SEVERITIES)
    if summed != counts["total"]:
        raise ValueError(
            f"Inconsistent metadata.vulnerabilities: sum({SEVERITIES})={summed} != total={counts['total']}."
        )

    observed: Dict[str, int] = {s: 0 for s in SEVERITIES}
    high_critical: List[Tuple[str, str, Any]] = []

    for pkg_name, entry in vulns.items():
        if not isinstance(entry, dict):
            raise ValueError(f"Invalid entry in vulnerabilities[{pkg_name!r}]: expected object.")
        sev = entry.get("severity")
        if not isinstance(sev, str) or sev.lower() not in observed:
            raise ValueError(
                f"Invalid or missing severity for vulnerabilities[{pkg_name!r}]: {sev!r}."
            )
        sev_l = sev.lower()
        observed[sev_l] += 1
        if sev_l in ("high", "critical"):
            high_critical.append((pkg_name, sev_l, entry.get("fixAvailable")))

    if len(vulns) != counts["total"]:
        raise ValueError(
            f"Inconsistent npm audit report: len(vulnerabilities)={len(vulns)} != metadata.vulnerabilities.total={counts['total']}."
        )

    for sev in SEVERITIES:
        if observed[sev] != counts[sev]:
            raise ValueError(
                f"Inconsistent npm audit report for severity '{sev}': "
                f"vulnerabilities map has {observed[sev]}, metadata reports {counts[sev]}."
            )

    hc_count = counts["high"] + counts["critical"]
    if hc_count > 0 and audit_exit_code == 0:
        raise ValueError(
            f"Inconsistent exit status: npm audit exited 0 despite {hc_count} HIGH/CRITICAL vulnerabilities."
        )
    if hc_count == 0 and audit_exit_code != 0:
        raise ValueError(
            f"npm audit exited with code {audit_exit_code} despite 0 HIGH/CRITICAL vulnerabilities in JSON."
        )

    return counts, sorted(high_critical, key=lambda x: (0 if x[1] == "critical" else 1, x[0]))


def main() -> int:
    parser = argparse.ArgumentParser(description="Strictly validate npm audit --json output")
    parser.add_argument("--input", required=True, help="Path to npm audit JSON output")
    parser.add_argument("--audit-exit-code", required=True, type=int, help="Raw exit code of npm audit")
    parser.add_argument("--scope", default="Workspace", help="Human-readable scope label for summary")
    parser.add_argument("--summary", default="", help="Optional path to append Markdown summary")
    args = parser.parse_args()

    input_path = Path(args.input)
    if not input_path.is_file() or input_path.stat().st_size == 0:
        print(
            f"::error::npm audit ({args.scope}) failed to produce non-empty JSON at {args.input} "
            f"(raw exit code {args.audit_exit_code}).",
            file=sys.stderr,
        )
        return 2

    try:
        data = json.loads(input_path.read_text(encoding="utf-8"))
        counts, hc_rows = validate_report(data, args.audit_exit_code)
    except Exception as exc:
        print(f"::error::npm audit ({args.scope}) report validation failed: {exc}", file=sys.stderr)
        return 2

    lines = [
        f"### {args.scope} Dependency Audit (`npm audit --audit-level=high`)",
        "",
        f"- **Total:** {counts['total']}",
        f"- **Critical:** {counts['critical']}",
        f"- **High:** {counts['high']}",
        f"- **Moderate:** {counts['moderate']}",
        f"- **Low:** {counts['low']}",
        f"- **Info:** {counts['info']}",
        "",
    ]
    if hc_rows:
        lines.append("| Package | Severity | Fix Available |")
        lines.append("| --- | --- | --- |")
        for pkg_name, sev, fix_avail in hc_rows:
            lines.append(f"| `{pkg_name}` | **{sev}** | `{fix_avail}` |")
    else:
        lines.append("No HIGH or CRITICAL vulnerabilities reported.")

    if args.summary:
        with open(args.summary, "a", encoding="utf-8") as sf:
            sf.write("\n".join(lines) + "\n\n")

    if counts["high"] + counts["critical"] > 0:
        print(
            f"::error::npm audit ({args.scope}) found {counts['critical']} CRITICAL and "
            f"{counts['high']} HIGH vulnerabilities (total {counts['total']}).",
            file=sys.stderr,
        )
        return 1

    print(
        f"npm audit ({args.scope}) passed HIGH/CRITICAL gate "
        f"(total={counts['total']}, moderate={counts['moderate']}, low={counts['low']}, info={counts['info']})."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
