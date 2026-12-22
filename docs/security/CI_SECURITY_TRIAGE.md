# CI Security Scanning, Coverage, Ownership & Triage Baseline

This document describes the automated security scans configured in `.github/workflows/`,
the exact scope each scanner covers, known upstream blockers on `main`, and how findings
and exceptions align with [SECURITY.md](../../SECURITY.md) and `.github/CODEOWNERS`.

## 1. Configured Security Scans & Exact Coverage

| Gate | Workflow & Job | Actual Scope Analyzed | Triggers | Failure Behavior | Findings Visibility |
| --- | --- | --- | --- | --- | --- |
| **SAST (JS/TS & Actions)** | `.github/workflows/codeql.yml` (`analyze-js-ts`, `analyze-actions`) | `backend/`, `dashboard/`, `tools/mock-server/`, `.github/workflows/` | PR (`main`), push (`main`), weekly Monday 08:00 UTC | Reports alerts to GitHub Code Scanning (merge blocking depends on repository branch-protection / Code Scanning rules) | GitHub Code Scanning (Security tab) |
| **Rust Dependency Audit** | `.github/workflows/codeql.yml` (`analyze-rust`), `.github/workflows/rust.yml` | Root Rust workspace `Cargo.lock` via `cargo audit --json` + `scripts/cargo-audit-to-sarif.py` (real CVSS v3.0/v3.1 base scores when present; never invents scores) | PR (`main`), push (`main`), weekly | Fail-closed: `exit 1` on RustSec advisories, `exit 2` on tool/JSON/schema errors (no fabricated SARIF) | `$GITHUB_STEP_SUMMARY`, `rust-audit-report` artifact, Code Scanning SARIF |
| **Node Workspace Audit (Root)** | `.github/workflows/security-scan.yml` (`npm-workspace-audit`) | Root monorepo `package-lock.json` (`backend`, `dashboard`, `demo`, root deps) via `npm audit --audit-level=high --json` + `scripts/validate-npm-audit.py` | PR (`main`), push (`main`) | Fail-closed: `exit 1` on `HIGH`/`CRITICAL`, `exit 2` on missing/inconsistent JSON fields or registry errors | `$GITHUB_STEP_SUMMARY`, `npm-workspace-audit-report` artifact |
| **Node Workspace Audit (Scoped)** | `.github/workflows/backend.yml` (`audit`), `.github/workflows/dashboard.yml` (`audit`) | Locked install (`npm ci -w <workspace>`) + `npm audit --workspace=<workspace> --audit-level=high --json` + `scripts/validate-npm-audit.py` | PR (`main`) & push (`backend/**` / `dashboard/**`) | Fail-closed: `exit 1` on `HIGH`/`CRITICAL`, `exit 2` on malformed/inconsistent JSON | `$GITHUB_STEP_SUMMARY`, `npm-backend-audit-report` / `npm-dashboard-audit-report` artifact |
| **Trivy Filesystem Scan (Consolidated)** | `.github/workflows/security-scan.yml` (`trivy-fs`) | Clean checkout (no `node_modules` installed; `node_modules` skipped) scanning root `package-lock.json` and `tools/mock-server/package-lock.json` with Trivy `v0.77.0`, `scanners: vuln`, `severity: HIGH,CRITICAL`, `limit-severities-for-sarif: true` | PR (`main`), push (`main`) | Fail-closed: `exit 1` on `HIGH`/`CRITICAL` findings, `exit 2` if SARIF report is missing | `$GITHUB_STEP_SUMMARY`, `trivy-workspace-fs-sarif` artifact, Code Scanning SARIF (`trivy-workspace-fs`) |
| **Container Image Scan (Trivy)** | `.github/workflows/docker.yml` (`verify`, `publish`) | Both `linux/amd64` and `linux/arm64` images for `backend` and `dashboard` with Trivy `v0.77.0` and `limit-severities-for-sarif: true`. In `publish`, a single multi-arch OCI layout is built locally, scanned for both architectures **before** any push, and promoted by immutable SHA-256 digest via ORAS without rebuilding; local and published OCI indexes are verified with `scripts/verify-oci-manifest.py` | PR (`main`), push (`main`/tags), `workflow_dispatch` | Fail-closed: blocks image promotion on `HIGH`/`CRITICAL` (`exit 1`) or missing SARIF (`exit 2`); fails if OCI index lacks `linux/amd64` or `linux/arm64` or if published digest diverges | SARIF artifacts (always, when generated) + Code Scanning SARIF (guarded on fork PRs and file existence) |
| **Secret Scanning** | `.github/workflows/security-scan.yml` (`secretlint`, `trufflehog`) | Changed/added files (`secretlint`) and commit history range (`trufflehog`) | PR (`main`), push (`main`) | Fails workflow job on any secret finding (`verified` or `unknown`) | Workflow logs & PR check status |

> **Fork PR note**: Fork pull requests run with read-only `GITHUB_TOKEN` permissions and
> never use `pull_request_target` on untrusted code. Code Scanning SARIF uploads are
> skipped on fork PRs to avoid 403 failures, while workflow artifacts and step summaries
> remain available for reviewer triage.

## 2. Known Pre-existing Upstream Blockers on `main`

The security workflows are intentionally fail-closed and surface pre-existing repository issues rather than masking them:

1. **Rust workspace manifest (`Cargo.toml`)**: Root `Cargo.toml` lists `"tests/e2e"` as a workspace member, but `tests/e2e/Cargo.toml` does not exist on `main` and no `Cargo.lock` is committed. As a result, `cargo generate-lockfile` fails (`exit 101`) in `analyze-rust` until upstream fixes the Rust workspace manifest or commits a valid `Cargo.lock`.
2. **Pre-existing npm dependency vulnerabilities**: Root `package-lock.json` currently carries `HIGH` and `CRITICAL` advisories across workspace packages (which intentionally fail `npm-workspace-audit`, `trivy-fs`, and scoped workspace `audit` jobs until upgraded upstream).
3. **Pre-existing application build errors**: Unrelated TypeScript/Prisma/ESLint merge errors on `main` prevent `backend` and `dashboard` Docker images from completing build stages before Trivy image scanning (tracked separately from `#1823`).

## 3. Ownership & `.github/CODEOWNERS` Limitations

- `.github/CODEOWNERS` currently references team handles such as `@org/maintainers`, `@org/security-team`, `@org/backend-team`, `@org/dashboard-team`, `@org/contracts-team`, `@org/infra-team`, and `@org/docs-team`.
- **Important limitation**: These `@org/*` entries are unverified placeholder handles (not confirmed active GitHub teams in `ceejaylaboratory`), and lines 84–86 of `.github/CODEOWNERS` on `main` contain pre-existing trailing malformed markup. Maintainers should replace the placeholder handles with real GitHub usernames/teams and clean `.github/CODEOWNERS` before relying on automatic CODEOWNERS review assignment.
- For private vulnerability reporting, follow [SECURITY.md](../../SECURITY.md) (GitHub Security Advisories; maintainers aim to acknowledge private reports within 5 business days as stated in `SECURITY.md`).

## 4. Triage & Exception Process

1. **Prioritize Critical and High advisories** ahead of routine dependency updates (per `SECURITY.md`).
2. **Remediate first**:
   - JS/TS dependencies: upgrade the package or add a targeted `overrides` entry in root `package.json` and update `package-lock.json`.
   - Rust dependencies: update the affected crate in `Cargo.toml`, regenerate `Cargo.lock`, and verify with `cargo audit`.
   - Container images: update the pinned base image digest or rebuild with patched OS packages.
   - Secret leaks: revoke/rotate the exposed credential immediately and remove it from commit history.
3. **Time-boxed exceptions (only when no fix exists)**:
   - Never disable a scanner globally, unset severity filters, or emit empty fallback SARIF reports.
   - Use `.trivyignore` (for Trivy) or `.secretlintignore` (for verified secretlint false positives), including in the same commit or PR (per `SECURITY.md`):
     1. The vulnerability ID and affected package/image.
     2. Why it cannot be patched yet (e.g., no fixed release or unreachable transitive exposure).
     3. A tracking issue link and an explicit review/expiry date.
