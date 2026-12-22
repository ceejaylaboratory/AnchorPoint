# CI Security Scanning, Ownership & Triage Baseline

This document summarizes the automated security scans configured in `.github/workflows/`,
how HIGH/CRITICAL findings are surfaced, and how exceptions and triage follow the
repository's existing [SECURITY.md](../../SECURITY.md) and `.github/CODEOWNERS` policies.

## 1. Configured Security Scans

| Gate | Workflow | Triggers | Failure Behavior | Findings Visibility |
| --- | --- | --- | --- | --- |
| **SAST (JS/TS & Actions)** | `.github/workflows/codeql.yml` | PR (`main`), push (`main`), weekly Monday 08:00 UTC | Reports alerts to GitHub Code Scanning (blocking depends on repository branch-protection / Code Scanning rules) | GitHub Code Scanning (Security tab) |
| **Rust Dependency Audit** | `.github/workflows/codeql.yml` (`analyze-rust`), `.github/workflows/rust.yml` | PR (`main`), push (`main`), weekly | Fails workflow job on RustSec advisories (`exit 1`) or tool/parse errors (`exit 2`) | `$GITHUB_STEP_SUMMARY`, `rust-audit-report` artifact, Code Scanning SARIF |
| **Node Workspace Audit** | `.github/workflows/security-scan.yml` (`npm-workspace-audit`), `backend.yml`, `dashboard.yml` | PR (`main`), push (`main`) | Fails workflow job on `HIGH` or `CRITICAL` (`npm audit --audit-level=high`) | `$GITHUB_STEP_SUMMARY`, `npm-workspace-audit-report` artifact |
| **Container Image Scan (Trivy)** | `.github/workflows/docker.yml` | PR (`main`), push (`main`/tags) | Fails workflow job on `HIGH` or `CRITICAL` (`exit-code: 1`) | SARIF artifact (always, including fork PRs) + Code Scanning SARIF |
| **Secret Scanning** | `.github/workflows/security-scan.yml` (`secretlint`, `trufflehog`) | PR (`main`), push (`main`) | Fails workflow job on any secret finding (`verified` or `unknown`) | Workflow logs & PR check status |

> **Fork PR note**: Fork pull requests run with read-only `GITHUB_TOKEN` permissions and
> never use `pull_request_target` on untrusted code. Code Scanning SARIF uploads are
> skipped on fork PRs to avoid 403 failures, while workflow artifacts and step summaries
> remain available for reviewer triage.

## 2. Ownership

Ownership follows the existing `.github/CODEOWNERS` rules in this repository:

- **Workflows (`.github/workflows/`), `.github/CODEOWNERS`, `.env.example`**: `@org/maintainers` and `@org/security-team`
- **Application, contract, and infrastructure paths**: owners defined in `.github/CODEOWNERS`
- **Private vulnerability reports**: follow [SECURITY.md](../../SECURITY.md) (GitHub Security Advisories; maintainers aim to acknowledge private reports within 5 business days as stated in `SECURITY.md`)

## 3. Triage & Exception Process

1. **Prioritize Critical and High advisories** ahead of routine dependency updates (per `SECURITY.md`).
2. **Remediate first**:
   - JS/TS dependencies: upgrade the package or add a targeted `overrides` entry in root `package.json` and update `package-lock.json`.
   - Rust dependencies: update the affected crate in `Cargo.toml` and verify with `cargo audit`.
   - Container images: update the pinned base image digest or rebuild with patched OS packages.
   - Secret leaks: revoke/rotate the exposed credential immediately and remove it from commit history.
3. **Time-boxed exceptions (only when no fix exists)**:
   - Never disable a scanner globally or emit empty fallback reports.
   - Use `.trivyignore` (for Trivy) or `.secretlintignore` (for verified secretlint false positives), including in the same commit or PR (per `SECURITY.md`):
     1. The vulnerability ID and affected package/image.
     2. Why it cannot be patched yet (e.g., no fixed release or unreachable transitive exposure).
     3. A tracking issue link and an explicit review/expiry date.
4. **Scanner reliability baseline**:
   - `analyze-rust` uses `scripts/cargo-audit-to-sarif.py` to convert authentic `cargo audit --json` output into SARIF 2.1.0 and explicitly distinguishes tool/JSON errors (`exit 2`, no SARIF written) from advisories (`exit 1`).
