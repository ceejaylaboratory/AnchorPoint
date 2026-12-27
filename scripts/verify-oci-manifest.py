#!/usr/bin/env python3
"""
Verify that an OCI Image Index / Docker Manifest List JSON includes all required
runtime platforms (excluding BuildKit attestation manifests).

Reads raw JSON from stdin or --input and exits 0 iff every required platform
(e.g. linux/amd64, linux/arm64) is present with a valid sha256 digest.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Dict, Iterable, Set

VALID_INDEX_MEDIA_TYPES = {
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
}


def extract_runtime_platforms(manifest_index: Any) -> Set[str]:
    if not isinstance(manifest_index, dict):
        raise ValueError("OCI manifest index must be a JSON object.")

    media_type = manifest_index.get("mediaType")
    if media_type is not None and media_type not in VALID_INDEX_MEDIA_TYPES:
        raise ValueError(f"Unexpected manifest index mediaType: {media_type!r}.")

    manifests = manifest_index.get("manifests")
    if not isinstance(manifests, list) or not manifests:
        raise ValueError("OCI manifest index is missing a non-empty 'manifests' array.")

    platforms: Set[str] = set()
    for idx, desc in enumerate(manifests):
        if not isinstance(desc, dict):
            raise ValueError(f"manifests[{idx}] must be an object.")

        annotations = desc.get("annotations") or {}
        if isinstance(annotations, dict) and annotations.get("vnd.docker.reference.type") == "attestation-manifest":
            continue

        platform = desc.get("platform")
        if not isinstance(platform, dict):
            continue
        os_name = str(platform.get("os") or "").strip().lower()
        arch = str(platform.get("architecture") or "").strip().lower()
        if not os_name or not arch or os_name == "unknown" or arch == "unknown":
            continue

        digest = str(desc.get("digest") or "").strip()
        if not digest.startswith("sha256:") or len(digest) != len("sha256:") + 64:
            raise ValueError(f"manifests[{idx}] ({os_name}/{arch}) has invalid digest: {digest!r}.")

        variant = str(platform.get("variant") or "").strip().lower()
        key = f"{os_name}/{arch}/{variant}" if variant else f"{os_name}/{arch}"
        platforms.add(key)
        platforms.add(f"{os_name}/{arch}")

    return platforms


def verify_platforms(manifest_index: Any, required: Iterable[str]) -> Set[str]:
    found = extract_runtime_platforms(manifest_index)
    req_set = {p.strip().lower() for p in required if p.strip()}
    missing = sorted(req_set - found)
    if missing:
        raise ValueError(
            f"OCI manifest index is missing required platform(s): {', '.join(missing)} "
            f"(found: {', '.join(sorted(found)) or 'none'})."
        )
    return found


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify OCI image index platforms")
    parser.add_argument("--input", default="-", help="Path to raw manifest index JSON, or '-' for stdin")
    parser.add_argument(
        "--require",
        action="append",
        dest="required",
        default=[],
        help="Required platform in os/arch format (repeatable; defaults to linux/amd64 and linux/arm64)",
    )
    args = parser.parse_args()
    required = args.required or ["linux/amd64", "linux/arm64"]

    try:
        raw = sys.stdin.read() if args.input == "-" else Path(args.input).read_text(encoding="utf-8")
        if not raw.strip():
            raise ValueError("Empty manifest index input.")
        data = json.loads(raw)
        found = verify_platforms(data, required)
    except Exception as exc:
        print(f"::error::OCI manifest verification failed: {exc}", file=sys.stderr)
        return 1

    print(f"Verified OCI manifest index platforms: {', '.join(sorted(found))}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
