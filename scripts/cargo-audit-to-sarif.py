#!/usr/bin/env python3
"""
Convert authentic `cargo audit --json` output into SARIF 2.1.0 and a Markdown summary.

- Never fabricates an empty SARIF on malformed/missing input: exits with code 2 on tool/parse error.
- Computes real CVSS v3.0 / v3.1 base scores from official advisory CVSS vectors when present
  (never invents numeric scores when no valid CVSS vector is supplied).
- Exits with code 1 when one or more vulnerabilities are present (after writing valid SARIF + summary).
- Exits with code 0 when `cargo audit --json` succeeded with zero vulnerabilities.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

_CVSS3_AV = {"N": 0.85, "A": 0.62, "L": 0.55, "P": 0.20}
_CVSS3_AC = {"L": 0.77, "H": 0.44}
_CVSS3_PR_U = {"N": 0.85, "L": 0.62, "H": 0.27}
_CVSS3_PR_C = {"N": 0.85, "L": 0.68, "H": 0.50}
_CVSS3_UI = {"N": 0.85, "R": 0.62}
_CVSS3_CIA = {"H": 0.56, "L": 0.22, "N": 0.00}


def _roundup_cvss31(val: float) -> float:
    """FIRST.org CVSS v3.1 Roundup function."""
    int_input = round(val * 100000)
    if (int_input % 10000) == 0:
        return int_input / 100000.0
    return (math.floor(int_input / 10000) + 1) / 10.0


def parse_cvss3_base_score(vector: Any) -> Optional[float]:
    """Return the FIRST.org CVSS v3.0/v3.1 base score (0.0-10.0), or None if absent/invalid."""
    if not isinstance(vector, str):
        return None
    vec = vector.strip().upper()
    if not (vec.startswith("CVSS:3.0/") or vec.startswith("CVSS:3.1/")):
        return None
    parts = vec.split("/")[1:]
    metrics: Dict[str, str] = {}
    for p in parts:
        if ":" not in p:
            continue
        k, v = p.split(":", 1)
        metrics[k] = v

    scope = metrics.get("S")
    if scope not in ("U", "C"):
        return None
    try:
        av = _CVSS3_AV[metrics["AV"]]
        ac = _CVSS3_AC[metrics["AC"]]
        pr = (_CVSS3_PR_C if scope == "C" else _CVSS3_PR_U)[metrics["PR"]]
        ui = _CVSS3_UI[metrics["UI"]]
        c = _CVSS3_CIA[metrics["C"]]
        i = _CVSS3_CIA[metrics["I"]]
        a = _CVSS3_CIA[metrics["A"]]
    except KeyError:
        return None

    iss = 1.0 - ((1.0 - c) * (1.0 - i) * (1.0 - a))
    if scope == "U":
        impact = 6.42 * iss
    else:
        impact = 7.52 * (iss - 0.029) - 3.25 * ((iss - 0.02) ** 15)

    if impact <= 0.0:
        return 0.0

    exploitability = 8.22 * av * ac * pr * ui
    if scope == "U":
        raw = min(impact + exploitability, 10.0)
    else:
        raw = min(1.08 * (impact + exploitability), 10.0)

    if vec.startswith("CVSS:3.0/"):
        return math.ceil(raw * 10.0 - 1e-12) / 10.0
    return _roundup_cvss31(raw)


def classify_advisory(advisory: Dict[str, Any]) -> Tuple[str, str, Optional[float]]:
    """
    Return (sarif_level, severity_label, numeric_cvss_score_or_None).

    Uses real CVSS v3 base score when present; otherwise falls back to explicit
    advisory severity text without inventing a numeric score.
    """
    score = parse_cvss3_base_score(advisory.get("cvss"))
    if score is not None:
        if score >= 9.0:
            return "error", f"critical ({score:.1f})", score
        if score >= 7.0:
            return "error", f"high ({score:.1f})", score
        if score >= 4.0:
            return "warning", f"medium ({score:.1f})", score
        if score > 0.0:
            return "note", f"low ({score:.1f})", score
        return "note", "none (0.0)", score

    sev = str(advisory.get("severity") or "").strip().lower()
    if sev in ("critical", "high"):
        return "error", sev, None
    if sev in ("medium", "moderate"):
        return "warning", sev, None
    if sev in ("low", "informational", "info", "none"):
        return "note", sev, None
    return "warning", "unknown", None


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
        level, sev_label, cvss_score = classify_advisory(adv)

        if adv_id not in rules:
            rule_props: Dict[str, Any] = {"tags": ["security", "rust", "cargo-audit"]}
            if cvss_score is not None:
                rule_props["security-severity"] = f"{cvss_score:.1f}"
            rules[adv_id] = {
                "id": adv_id,
                "name": adv_id,
                "shortDescription": {"text": title},
                "fullDescription": {"text": desc[:1000]},
                "helpUri": url,
                "properties": rule_props,
            }

        results.append({
            "ruleId": adv_id,
            "level": level,
            "message": {
                "text": f"{adv_id} [{sev_label}]: {title} in crate `{pkg_name}@{pkg_ver}` (patched: {patched}). See {url}"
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
            "severity": sev_label,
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
            lines.append("| Advisory | Severity | Crate | Patched | Title |")
            lines.append("| --- | --- | --- | --- | --- |")
            for r in rows:
                lines.append(
                    f"| [{r['id']}]({r['url']}) | `{r['severity']}` | `{r['crate']}` | `{r['patched']}` | {r['title']} |"
                )
        with open(args.summary, "a", encoding="utf-8") as sf:
            sf.write("\n".join(lines) + "\n\n")

    return 1 if rows else 0


if __name__ == "__main__":
    raise SystemExit(main())
