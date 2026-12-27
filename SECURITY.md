# Security policy

## Supported versions

Security fixes are applied to the default branch (`main`). Release tags, when
published, receive fixes only for the latest minor line.

## Reporting a vulnerability

Please do not open a public GitHub issue for a suspected vulnerability. The
security issue template in `.github/ISSUE_TEMPLATE` routes reporters to the
private channel below rather than to public issues.

1. Open a private report with [GitHub Security Advisories](https://github.com/ceejaylaboratory/AnchorPoint/security/advisories/new).
2. Include the affected component (dashboard, backend, contracts, or infra), steps to reproduce, and impact.
3. Allow maintainers a reasonable window to confirm and patch before any public disclosure. We aim to acknowledge reports within 5 business days.

If you cannot use GitHub advisories, email the maintainers listed on the repository and encrypt the message with the PGP key below.

## PGP keys

Email reports must be encrypted. Use the PGP key published on the repository security advisories page (the same key maintainers use to sign advisory updates):

| Contact | Purpose | Key |
| --- | --- | --- |
| GitHub Security Advisories | Preferred reporting channel | Transport is encrypted by GitHub; no separate key is required |
| Repository maintainers | Fallback email reports | Encrypt to the PGP key linked from the maintainer profile on [ceejaylaboratory/AnchorPoint](https://github.com/ceejaylaboratory/AnchorPoint) before sending |

Confirm the fingerprint against a key already published by a maintainer. Do not trust a fingerprint pasted into an issue comment.

Do not send exploit proof-of-concept material to public channels. Maintainers
will coordinate a fix, credit the reporter unless anonymity is requested, and
publish an advisory after a patch is available.

## Automated vulnerability scanning

CI runs automated SAST, dependency, container, and secret gates on pull requests
and `main` (see [docs/security/CI_SECURITY_TRIAGE.md](docs/security/CI_SECURITY_TRIAGE.md)
for the complete gate matrix, ownership, and triage workflow):

- **`npm audit --audit-level=high`** in `security-scan.yml` (root monorepo) and in
  the `audit` jobs of `backend-audit.yml` and `dashboard.yml` (scoped workspaces with locked
  installs) fails the build when a dependency has a High or Critical advisory or when
  audit JSON output is incomplete/inconsistent.
- **Trivy** scans the monorepo lockfiles (`security-scan.yml` `trivy-fs`), `backend/`
  (`backend-audit.yml`), and built container images for both `linux/amd64` and `linux/arm64`
  in `docker.yml` (before pushing production tags on `main`/tags, and against locally built
  images on pull requests) with `severity: HIGH,CRITICAL` and `limit-severities-for-sarif: true`,
  failing on any HIGH or CRITICAL finding. Findings are archived as workflow artifacts
  and uploaded as SARIF to the repository's Code Scanning dashboard when permitted.

## Vulnerability exception handling

A finding may only be suppressed when no patched version is available and the
exposure is acceptable. Suppressions are time-boxed and must be reviewed.

- **Trivy (container images and filesystem scans):** add the finding ID (for
  example `CVE-2024-12345`) to `.trivyignore` at the repository root (read by
  both container image scans and the consolidated monorepo filesystem scan).
- **npm audit:** prefer upgrading via `npm audit fix` or a targeted
  `overrides` entry in `package.json`. If the advisory cannot be remediated,
  document the rationale in the pull request and track an issue to remove the
  exception once a fix ships.

Every exception must include, in the same commit or pull request:

1. The vulnerability ID and affected package/image.
2. Why it cannot be patched yet (e.g. no fixed release, transitive-only
   exposure not reachable at runtime).
3. A follow-up issue link and an intended review/expiry date.

Exceptions without a tracking issue or review date will be rejected in review.

## Dependency update policy

Dependency updates are automated with Dependabot (see `.github/dependabot.yml`).

- **Security updates are prioritized.** Dependabot security updates and
  Critical/High advisories are triaged promptly and treated as urgent work,
  ahead of routine dependency bumps. Critical advisories should be patched or
  mitigated as soon as a fixed release is available.
- **Safe patch updates may be auto-merged.** Patch-level updates that pass all
  required CI checks (including the `npm audit` and Trivy gates above) and
  touch no security-sensitive paths may be auto-merged.
- **Major and minor updates require maintainer review.** These are grouped by
  ecosystem and scheduled on a regular cadence; they are never auto-merged.
- **Security-sensitive updates always require review.** Any update touching
  auth, key management, contracts, or infrastructure paths requires review by
  the owners listed in `.github/CODEOWNERS`, regardless of semver level.

## Secrets and leaked credentials

- Never commit credentials or paste them into issues, pull requests, chat, or
  shell commands that may be saved in history. Use an untracked `.env` for local
  development, GitHub Actions secrets for CI, and the approved secret manager
  for deployed services. Keep credentials least-privileged and rotate them.
- Repository administration scripts use the GitHub CLI authentication store.
  Authenticate with `gh auth login` and verify with `gh auth status`; do not
  embed a personal access token in a script or its invocation.
- If a credential is exposed, treat it as compromised: revoke it at its
  issuer immediately, rotate any dependent credentials, and review audit logs
  for misuse. Then remove it from the working tree and scan both the tree and
  incoming history. Report incidents privately using the vulnerability
  reporting process above; do not quote the credential in a public report.
- Removing a value or force-pushing does not revoke it or erase copies from
  clones, forks, caches, or provider logs. Coordinate any history rewrite with
  maintainers after revocation; use `git-filter-repo` only when needed, and
  notify collaborators to replace affected clones. History rewriting is
  cleanup, never incident containment.

Secret scanning is enforced by `.husky/pre-commit` for staged files and by
`.github/workflows/security-scan.yml` for the complete working tree and the
incoming pull-request commit history. Use `npm run lint:secrets` to scan the
current tree manually. Any confirmed false-positive exception must be narrow
and documented in `.secretlintignore`.

## Review requirements for security-sensitive paths

Paths covering authentication, key management, smart contracts, and
infrastructure are protected by `.github/CODEOWNERS`. Changes to these paths
require approval from the listed code owners before merge, and security
reviewers should be involved for any change that alters trust boundaries,
secret handling, or deployment configuration.
