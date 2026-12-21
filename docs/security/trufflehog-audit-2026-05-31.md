# TruffleHog Secret Scan Audit - 2026-05-31

## Scope

- Repository: `AnchorPoint`
- Issue: `#438` - Review codebase for exposed secrets (TruffleHog)
- Tool: TruffleHog `3.95.3`
- Scans:
  - `trufflehog filesystem --json --no-update .`
  - Git history of the local checkout (the machine-specific path is intentionally omitted)

## Initial Findings

- Current filesystem scan verified secrets: `0`
- Current filesystem scan unverified findings before remediation: `1`
- Git history scan verified secrets: `0`
- Git history scan unverified findings: `1`
- Detector: `Postgres`
- Location: `docker-compose.yml`

The finding was a hardcoded local PostgreSQL credential embedded in the Docker Compose database URL. It was not verified as a live secret, but it still trained deployments toward committed credentials.

## Remediation

- Replaced hardcoded Docker Compose database credentials with environment variable interpolation.
- Added a root `.env.example` with non-secret placeholders for local Compose setup.
- Kept real `.env` files ignored by Git.

## Validation

After remediation:

- `trufflehog filesystem --json --no-update .` reported `0` verified and `0` unverified findings in the current working tree.
- The history scan reported `0` verified findings and retained `1` unverified historical Postgres finding from commit `c9221b3808e38dee54559fec266c5bdf7f19453a`.

The retained historical value was not verified as live during this audit. A
secret-like history finding must still be triaged; if it may be active, revoke
it and rotate dependent credentials before considering coordinated history
cleanup. A rewrite is not a substitute for rotation and cannot erase copies
already made by clones or hosting-provider caches. See [SECURITY.md](../../SECURITY.md).
