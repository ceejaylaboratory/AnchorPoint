# Production Deployment Runbook

Step-by-step guide for deploying AnchorPoint to production and rolling it back safely.
This runbook complements [`PRODUCTION_READINESS.md`](PRODUCTION_READINESS.md) (launch
gates), [`DISASTER_RECOVERY_RUNBOOK.md`](DISASTER_RECOVERY_RUNBOOK.md) (major incident
recovery), and [`SLO.md`](SLO.md) (service targets).

> Never commit secret values. All credentials are injected at deploy time from the
> approved secret manager. Secret values, keys, and full connection strings must not
> appear in Git, change tickets, chat, logs, or Terraform outputs.

## 1. Incident contacts (fill before launch)

| Role | Name / team | Contact | Escalation |
| --- | --- | --- | --- |
| Release owner | _TBD_ | _TBD_ | Owns go/no-go and rollback decision |
| On-call operator | _TBD_ | _TBD (PagerDuty service: **TBD**)_ | First responder |
| Database approver | _TBD_ | _TBD_ | RDS / Prisma migrations |
| Stellar operations owner | _TBD_ | _TBD_ | Horizon / signing keys |
| Security approver | _TBD_ | _TBD_ | KMS / IAM / secrets |
| Infrastructure / Terraform owner | _TBD_ | _TBD_ | AWS account and state access |
| Status page / comms | _TBD_ | _TBD_ | Customer-facing updates |

## 2. Prerequisites

- [ ] Change record and maintenance window approved; release commit and image tag recorded.
- [ ] CI passed for the exact commit being deployed (lint, tests, migration check, `npm audit --audit-level=high`).
- [ ] Production AWS role with MFA, remote encrypted Terraform state, and the correct AWS account/region.
- [ ] Secrets available in the production secret manager. Required names include
      `DATABASE_URL`, `REDIS_URL`, `REDIS_PASSWORD`, `STELLAR_NETWORK`, signing-key
      material, and any RPC/webhook credentials. Both `REDIS_URL` and the BullMQ
      `REDIS_HOST`/`REDIS_PORT`/`REDIS_PASSWORD`/`REDIS_DB` settings must point to the
      same Redis deployment.
- [ ] `STELLAR_NETWORK=public` and the public Stellar passphrase confirmed for mainnet.
- [ ] Backup verified: RDS automated backup / `scripts/backup.sh` output with a recent
      successful checksum and restore check.
- [ ] Rollback target known: previous image tag, previous Helm release revision, and the
      last known-good Prisma migration.

Check infrastructure drift before deploying (Terraform):

```bash
cd infra/terraform/rds && terraform init && terraform plan
cd infra/terraform/kms && terraform init && terraform plan
```

Review plans with the infrastructure owner. Do not auto-apply KMS key replacement or
deletion: destroying the CMK breaks Stellar signing-key decryption. `prevent_destroy`
is required for mainnet or an explicitly documented exception must be attached to the
change record.

## 3. Database migrations

Migrations are forward-only in production. Run them once, as a dedicated job, before
or during the deployment while traffic is still served by the previous application
version. Never run `prisma migrate dev` in production.

```bash
cd backend
npm ci
npx prisma migrate status          # confirm applied/pending migrations
npx prisma migrate deploy          # apply pending migrations
npx ts-node scripts/verify-migrations.ts
```

- Keep migrations backward-compatible with the previous release (expand first, contract later).
- Record the migration IDs applied and the database approver's sign-off in the change record.
- If a migration fails, stop the deployment. Do not manually edit migration history; follow §6.

## 4. Deploy

Set session variables (no secrets in these values):

```bash
export REGION=us-east-1
export IMAGE_TAG=<release-commit-sha>
export NS=anchorpoint-prod
export RELEASE=anchor-point
```

### 4.1 Kubernetes / Helm (primary)

```bash
helm upgrade --install "$RELEASE" ./infra/helm/anchor-point \
  --namespace "$NS" --create-namespace \
  --set image.tag="$IMAGE_TAG" \
  --atomic --timeout 10m

kubectl -n "$NS" rollout status deploy -l app.kubernetes.io/instance="$RELEASE"
```

Secrets are provided by the existing `anchorpoint-prod-secrets` Kubernetes secret;
do not pass secret values on the CLI or store them in values files.

### 4.2 Docker Compose (self-hosted fallback)

`docker-compose.prod.yml` enforces fail-closed environment validation (no default
passwords or JWT secrets), bounded JSON log rotation (`10m` × `5` compressed files
per container), `no-new-privileges`, and two-tier network isolation (`frontend`
for `proxy`/`dashboard`/`backend-*`, and an `internal: true` `backend-internal`
network for `postgres`, `redis`, and `jaeger`).

Required environment variables (populate `.env` from your secret manager; never
commit `.env` and never print resolved secrets with `docker compose config`):

| Variable | Required | Purpose |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | Yes | PostgreSQL password — use URL-safe chars (`A-Za-z0-9._~-`) only; do not percent-encode (passed raw to Postgres and interpolated into `DATABASE_URL`) |
| `REDIS_PASSWORD` | Yes | Redis password — use URL-safe chars (`A-Za-z0-9._~-`) only; do not percent-encode (used by `redis-server`, `REDISCLI_AUTH`, `REDIS_URL`, and BullMQ) |
| `JWT_SECRET` | Yes | Backend JWT signing secret (minimum 32 random characters) |
| `SEP24_INTERACTIVE_URL_JWT_SECRET` | Yes | SEP-24 interactive URL signing secret |
| `STELLAR_NETWORK_PASSPHRASE` | Yes | Stellar network passphrase (`Public Global Stellar Network ; September 2015` for mainnet) |
| `PRODUCTION_CORS_ORIGINS` | Yes | Comma-separated allowed dashboard/client origins (avoid `*` in production) |
| `POSTGRES_USER` / `POSTGRES_DB` | Optional | Defaults to `anchorpoint` |

```bash
cp .env.example .env              # populate from the secret manager; .env is gitignored
docker compose -f docker-compose.prod.yml config --quiet   # validate without printing secrets
docker compose -f docker-compose.prod.yml pull
docker compose -f docker-compose.prod.yml up -d --remove-orphans
docker compose -f docker-compose.prod.yml ps

# Optional profiles:
#   Monitoring (Jaeger on internal network):
#     docker compose -f docker-compose.prod.yml --profile monitoring up -d
#   One-shot smoke test (exits when finished, restart: "no"):
#     docker compose -f docker-compose.prod.yml --profile smoke run --rm smoke-test
```

## 5. Health checks and smoke tests

Do not mark the deployment complete until every check passes.

### 5.1 Health checks

```bash
# Kubernetes
kubectl -n "$NS" get pods -l app.kubernetes.io/instance="$RELEASE"
kubectl -n "$NS" port-forward svc/anchor-point-backend 3002:3002 &
curl -fsS http://localhost:3002/health/live   # process liveness
curl -fsS http://localhost:3002/health        # readiness incl. dependencies

# Docker Compose
curl -fsS http://localhost:3002/health/live
curl -fsS http://localhost:3002/health
curl -fsS http://localhost/health             # dashboard via proxy
```

Confirm `databasePool`, Redis, and any external RPC status in the readiness payload are
healthy, and that Prometheus is scraping `PROMETHEUS_METRICS_PORT=9464` without errors.

### 5.2 Smoke tests

1. Load the public dashboard and confirm branding and assets render over HTTPS.
2. Fetch `/.well-known/stellar.toml` and confirm CORS headers and supported assets.
3. Complete a SEP-10 challenge: authenticate with a test wallet and receive a JWT.
4. Start a SEP-24 deposit and withdrawal interactive flow in test mode; confirm the
   URL returned by the backend opens and KYC steps load.
5. Confirm one transaction appears in transaction history with the expected status.
6. Verify no new `error` / `fatal` log entries or alerts fired during the smoke window.

Record results and the release commit/image tag in the change record.

## 6. Rollback

### 6.1 Application rollback

Kubernetes:

```bash
helm history "$RELEASE" -n "$NS"
helm rollback "$RELEASE" <last-good-revision> -n "$NS" --wait --timeout 10m
kubectl -n "$NS" rollout status deploy -l app.kubernetes.io/instance="$RELEASE"
```

Docker Compose: redeploy the previous image tag/branch recorded in the change record,
then rerun §5. Do not delete volumes or databases during an application rollback.

### 6.2 Database rollback

- Prefer forward fixes for applied migrations. If a rollback is essential, use the
  generated script (`npm run migrate:rollback` in `backend`) only after the database
  approver verifies it against the applied migration and a restored backup.
- For data corruption, restore the last verified backup / RDS point-in-time snapshot
  into a staging database first, validate, then follow
  [`DISASTER_RECOVERY_RUNBOOK.md`](DISASTER_RECOVERY_RUNBOOK.md).
- Coordinate any Stellar signing-key rotation with the Stellar operations owner before
  rolling back releases that changed key handling.

### 6.3 After rollback

- Rerun health checks and smoke tests (§5).
- Page the incident contacts in §1 and keep the change record updated.
- Open an incident report; do not retry the deployment until the root cause is understood.
