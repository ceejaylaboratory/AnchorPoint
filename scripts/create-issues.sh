#!/usr/bin/env bash
# create-issues.sh — Create 120 GitHub issues for AnchorPoint production readiness
# Usage: bash scripts/create-issues.sh

set -euo pipefail

OWNER="ceejaylaboratory"
REPO="AnchorPoint"
TOKEN="${GITHUB_TOKEN:-}"
API="https://api.github.com/repos/${OWNER}/${REPO}"
AUTH_HEADER="Authorization: token ${TOKEN}"

create_issue() {
  local title="$1"
  local body="$2"
  local labels="$3"   # comma-separated: "bug,backend"

  # Build JSON label array
  local label_json
  label_json=$(echo "$labels" | tr ',' '\n' | jq -R . | jq -s .)

  local payload
  payload=$(jq -n \
    --arg title "$title" \
    --arg body "$body" \
    --argjson labels "$label_json" \
    '{title: $title, body: $body, labels: $labels}')

  local response
  response=$(curl -s -w "\n%{http_code}" -X POST \
    -H "$AUTH_HEADER" \
    -H "Accept: application/vnd.github+json" \
    -H "Content-Type: application/json" \
    "$API/issues" \
    -d "$payload")

  local http_code
  http_code=$(echo "$response" | tail -1)
  local body_resp
  body_resp=$(echo "$response" | head -n -1)

  if [[ "$http_code" == "201" ]]; then
    local issue_number
    issue_number=$(echo "$body_resp" | jq -r '.number')
    echo "✅ Created issue #${issue_number}: ${title}"
  else
    echo "❌ Failed (HTTP ${http_code}): ${title}"
    echo "   Response: $(echo "$body_resp" | jq -r '.message // .')"
  fi

  # Avoid secondary rate limit (max ~10 req/min for issue creation)
  sleep 2
}

echo "🚀 Creating 120 GitHub issues for AnchorPoint..."
echo "   Repo: ${OWNER}/${REPO}"
echo ""

# ─────────────────────────────────────────────
# CATEGORY 1: BACKEND / SERVER-SIDE (Issues 1-35)
# ─────────────────────────────────────────────

create_issue \
  "feat(backend): implement SEP-6 deposit and withdrawal status webhook callbacks" \
  "## Overview
AnchorPoint's SEP-6 flow currently submits transactions but does not dispatch webhook callbacks to the \`stellar.toml\`-configured callback URL when a deposit or withdrawal changes status. This is required for production SEP-6 compliance.

## Acceptance Criteria
- [ ] On every SEP-6 transaction status change (\`pending_external\`, \`completed\`, \`error\`, etc.) the backend fires a POST to the callback URL defined in the transaction record.
- [ ] Retries with exponential back-off (max 5 attempts) if the callback server returns a non-2xx response.
- [ ] Idempotency key is included in every callback payload.
- [ ] Failing callbacks are logged and a \`WebhookDeliveryFailure\` alert is emitted.
- [ ] Unit tests cover successful delivery, retry exhaustion, and idempotency key generation.

## How to Attempt
1. **Branch**: \`git checkout -b feat/sep6-deposit-withdrawal-webhooks\`
2. Extend \`backend/src/services/webhook.service.ts\` (already exists) to support SEP-6 events.
3. Call the webhook dispatcher from the SEP-6 status-update path in \`backend/src/api/controllers/sep6.controller.ts\`.
4. Add retry logic backed by \`backend/src/services/webhookRetry.queue.ts\`.
5. **Commit style**: \`feat(backend): add SEP-6 status change webhook callbacks\`
6. Open a PR targeting \`main\` with title \`feat: SEP-6 deposit/withdrawal webhook callbacks\`.

## References
- Existing webhook service: \`backend/src/services/webhook.service.ts\`
- SEP-6 route: \`backend/src/api/routes/sep6.route.ts\`
- SEP-6 spec: https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0006.md" \
  "enhancement,backend,sep-6,good first issue"

create_issue \
  "feat(backend): add pagination to GET /api/transactions endpoint" \
  "## Overview
The \`GET /api/transactions\` endpoint currently returns all records for an account without server-side pagination. For production use with high transaction volumes this causes memory and performance problems.

## Acceptance Criteria
- [ ] Endpoint accepts \`page\` and \`limit\` query params (defaults: \`page=1\`, \`limit=25\`, max: \`limit=100\`).
- [ ] Response body includes \`{ data, total, page, limit, totalPages }\` metadata.
- [ ] Prisma query uses \`skip\`/\`take\` so the DB does the pagination work.
- [ ] Input is validated and returns 400 for non-integer or out-of-range values.
- [ ] Existing tests updated; add tests for boundary conditions (empty page, last page, over-limit).

## How to Attempt
1. **Branch**: \`git checkout -b feat/transactions-pagination\`
2. Edit \`backend/src/api/controllers/transactions.controller.ts\`.
3. Update Swagger annotations in the same file.
4. **Commit style**: \`feat(backend): add cursor-based pagination to transactions endpoint\`
5. PR title: \`feat: paginate GET /api/transactions\`" \
  "enhancement,backend,performance,good first issue"

create_issue \
  "feat(backend): implement rate-limiting per API key on all /api/* routes" \
  "## Overview
The current dynamic rate limiter (\`backend/src/api/middleware/\`) applies limits per IP address. Production anchors require per-API-key rate limits so that one abusive key cannot exhaust capacity for other clients.

## Acceptance Criteria
- [ ] Middleware reads the \`X-Api-Key\` header (or JWT sub) and applies a separate Redis counter per key.
- [ ] Default limits configurable via environment variable (\`API_KEY_RATE_LIMIT_REQUESTS\`, \`API_KEY_RATE_LIMIT_WINDOW_MS\`).
- [ ] Response headers include \`X-RateLimit-Limit\`, \`X-RateLimit-Remaining\`, \`X-RateLimit-Reset\`.
- [ ] Returns 429 with a \`Retry-After\` header when limit is exceeded.
- [ ] Unit test validates key isolation: two different keys each get their own bucket.

## How to Attempt
1. **Branch**: \`git checkout -b feat/per-api-key-rate-limiting\`
2. Extend \`backend/src/api/middleware/\` — see existing rate limiter patterns.
3. Use \`backend/src/lib/redis.ts\` for the counter store.
4. **Commit style**: \`feat(backend): add per-API-key rate limiting middleware\`
5. PR title: \`feat: per-API-key rate limiting\`" \
  "enhancement,backend,security,performance"

create_issue \
  "feat(backend): add SEP-38 price quote expiry and auto-invalidation" \
  "## Overview
SEP-38 quotes stored in the database do not expire server-side. The \`Quote\` model has a \`expiresAt\` field but no background job enforces it. Expired quotes should be rejected at the use site and cleaned up periodically.

## Acceptance Criteria
- [ ] \`/sep38/quote\` endpoint rejects quotes whose \`expiresAt\` is in the past with HTTP 422 and a clear message.
- [ ] New BullMQ scheduler job \`quote-expiry.scheduler.ts\` runs every 5 minutes and marks expired quotes.
- [ ] Scheduler is registered in \`backend/src/index.ts\`.
- [ ] Unit tests cover rejection of expired quote and scheduler sweep logic.

## How to Attempt
1. **Branch**: \`git checkout -b feat/sep38-quote-expiry\`
2. Modify \`backend/src/services/sep38.service.ts\`.
3. Add scheduler in \`backend/src/workers/quote-expiry.scheduler.ts\`.
4. **Commit style**: \`feat(backend): enforce SEP-38 quote expiry and add cleanup scheduler\`" \
  "enhancement,backend,sep-38"

create_issue \
  "feat(backend): persist Soroban contract events to database via event-indexer" \
  "## Overview
\`event-indexer.service.ts\` polls Soroban RPC for events and logs them, but the \`ContractEvent\` Prisma model is defined without a complete write path. Events must be persisted so the dashboard event log viewer and admin analytics work on real data.

## Acceptance Criteria
- [ ] \`event-indexer.service.ts\` upserts polled events into the \`ContractEvent\` table using the event ledger sequence + topic hash as a unique key.
- [ ] Service handles RPC pagination cursor correctly (stores last-seen cursor in Redis).
- [ ] \`GET /api/events\` route returns paginated events from the database.
- [ ] Integration test seeds mock events and verifies DB upsert.

## How to Attempt
1. **Branch**: \`git checkout -b feat/persist-soroban-events\`
2. Extend \`backend/src/services/event-indexer.service.ts\`.
3. Leverage \`backend/src/lib/prisma.ts\` for DB writes.
4. **Commit style**: \`feat(backend): persist contract events to DB in event indexer\`" \
  "enhancement,backend,soroban"

create_issue \
  "feat(backend): implement JWT refresh token rotation" \
  "## Overview
The current auth flow issues a single JWT with no refresh token. When the JWT expires users are logged out. For production, implement a refresh token mechanism with rotation to prevent replay attacks.

## Acceptance Criteria
- [ ] \`POST /sep10/auth\` response includes both \`access_token\` (15 min TTL) and \`refresh_token\` (7 day TTL).
- [ ] \`POST /auth/refresh\` accepts a valid refresh token and returns a new access/refresh pair; old refresh token is invalidated.
- [ ] Refresh tokens stored hashed in Redis (or DB) with TTL.
- [ ] Reuse of a rotated (invalidated) refresh token triggers a security alert and invalidates the entire session family.
- [ ] Tests cover refresh, rotation, and reuse detection.

## How to Attempt
1. **Branch**: \`git checkout -b feat/jwt-refresh-token-rotation\`
2. Modify \`backend/src/services/auth.service.ts\`.
3. Add route in \`backend/src/api/routes/auth.route.ts\`.
4. **Commit style**: \`feat(backend): implement JWT refresh token rotation\`" \
  "enhancement,backend,security,authentication"

create_issue \
  "feat(backend): add idempotency key support to SEP-31 transaction creation" \
  "## Overview
SEP-31 \`POST /sep31/transactions\` has no idempotency protection. Duplicate calls with identical parameters (network retry or client bug) create duplicate transactions. The spec recommends idempotency keys.

## Acceptance Criteria
- [ ] Endpoint reads \`Idempotency-Key\` header.
- [ ] If a matching key is found in cache, return the original response with HTTP 200 (not 201).
- [ ] Keys expire after 24 hours.
- [ ] Missing key is accepted (backward compatible) but logged.
- [ ] Unit tests verify idempotent replay and expiry.

## How to Attempt
1. **Branch**: \`git checkout -b feat/sep31-idempotency\`
2. Extend \`backend/src/services/idempotentWebhook.service.ts\` or create a generic idempotency middleware.
3. Apply to \`backend/src/sep31/sep31.service.ts\`.
4. **Commit style**: \`feat(backend): add idempotency key support to SEP-31 transactions\`" \
  "enhancement,backend,sep-31"

create_issue \
  "feat(backend): add multi-region Redis failover support" \
  "## Overview
The Redis client (\`backend/src/lib/redis.ts\`) connects to a single instance. For production multi-region deployments the client should support Sentinel or Cluster mode with automatic failover.

## Acceptance Criteria
- [ ] \`REDIS_MODE\` env var selects \`single\` (default), \`sentinel\`, or \`cluster\`.
- [ ] Sentinel mode reads \`REDIS_SENTINELS\` (JSON array) and \`REDIS_MASTER_NAME\`.
- [ ] Cluster mode reads \`REDIS_CLUSTER_NODES\` (JSON array).
- [ ] Reconnection strategy uses exponential backoff.
- [ ] All existing Redis-dependent unit tests still pass.

## How to Attempt
1. **Branch**: \`git checkout -b feat/redis-sentinel-cluster\`
2. Refactor \`backend/src/lib/redis.ts\` using \`ioredis\` Sentinel/Cluster APIs.
3. Update env validation in \`backend/src/config/env.ts\`.
4. **Commit style**: \`feat(backend): add Redis Sentinel and Cluster failover support\`" \
  "enhancement,backend,infrastructure,performance"

create_issue \
  "feat(backend): implement hot wallet balance threshold alerts" \
  "## Overview
\`hot-wallet-monitor.service.ts\` tracks balances but the alerting path only logs a warning. Production requires real alerts to be dispatched via notification channels (email, SMS, push) when balances drop below configurable thresholds.

## Acceptance Criteria
- [ ] \`LOW_BALANCE_THRESHOLD_XLM\` env var sets the alert threshold (default: 100 XLM).
- [ ] Alert dispatched via \`notification.service.ts\` on first breach, then every 30 min until resolved.
- [ ] Alert resolves and sends an \`all-clear\` notification when balance recovers above 110% of threshold.
- [ ] Metrics counter \`hot_wallet_low_balance_alerts_total\` incremented on each dispatch.
- [ ] Unit test verifies alert dispatch at threshold and suppression between intervals.

## How to Attempt
1. **Branch**: \`git checkout -b feat/hot-wallet-threshold-alerts\`
2. Modify \`backend/src/services/hot-wallet-monitor.service.ts\`.
3. **Commit style**: \`feat(backend): dispatch hot wallet low-balance alerts via notification service\`" \
  "enhancement,backend,monitoring"

create_issue \
  "feat(backend): add database connection pooling configuration" \
  "## Overview
Prisma uses default connection pool settings. Under production load the pool can exhaust, causing 503 errors. The pool size should be configurable and health-checked.

## Acceptance Criteria
- [ ] \`DATABASE_POOL_SIZE\` env var controls Prisma's \`connection_limit\` (default: 10).
- [ ] \`DATABASE_POOL_TIMEOUT_MS\` env var sets acquisition timeout (default: 5000).
- [ ] Prometheus gauge \`db_pool_connections_active\` exposed.
- [ ] \`/health\` endpoint includes pool utilization.
- [ ] README updated with production pool sizing guidance.

## How to Attempt
1. **Branch**: \`git checkout -b feat/db-connection-pooling\`
2. Update \`backend/src/lib/prisma.ts\` and \`backend/src/config/env.ts\`.
3. **Commit style**: \`feat(backend): add configurable database connection pooling\`" \
  "enhancement,backend,performance,database"

create_issue \
  "feat(backend): implement structured audit log for admin actions" \
  "## Overview
Admin actions (user management, config changes, fee adjustments) are currently stored in \`AdminConfigAuditLog\` but the schema lacks actor IP, user-agent, and result fields. For compliance, audit logs need to be tamper-evident and exportable.

## Acceptance Criteria
- [ ] \`AdminConfigAuditLog\` Prisma model gains \`ipAddress\`, \`userAgent\`, \`result\` (success/failure) fields.
- [ ] Migration provided.
- [ ] All admin controller actions write a structured audit entry via \`admin-audit.service.ts\`.
- [ ] \`GET /api/admin/audit-log\` endpoint supports date range filtering.
- [ ] Audit entries are append-only (no update/delete on the model).

## How to Attempt
1. **Branch**: \`git checkout -b feat/admin-structured-audit-log\`
2. Add migration: \`cd backend && npm run prisma:migrate -- --name add_audit_log_fields\`
3. Update \`backend/src/services/admin-audit.service.ts\`.
4. **Commit style**: \`feat(backend): add structured audit log fields and admin endpoints\`" \
  "enhancement,backend,security,compliance"

create_issue \
  "feat(backend): add SEP-12 KYC document encryption at rest" \
  "## Overview
KYC documents uploaded via SEP-12 are stored in S3/GCS/local without encryption beyond the storage provider's default. For GDPR/FinCEN compliance, documents must be encrypted at the application layer using the existing KMS service.

## Acceptance Criteria
- [ ] Documents encrypted with AES-256-GCM using a KMS-derived key before upload to storage.
- [ ] Decryption happens transparently in the download path.
- [ ] Existing plain-text documents can be migrated via a one-time script.
- [ ] KMS key rotation (\`key-rotation.service.ts\`) re-encrypts all stored documents.
- [ ] Unit tests for encrypt/decrypt round-trip.

## How to Attempt
1. **Branch**: \`git checkout -b feat/kyc-document-encryption-at-rest\`
2. Integrate \`backend/src/lib/kms.ts\` into \`backend/src/services/upload-store.service.ts\`.
3. **Commit style**: \`feat(backend): encrypt KYC documents at rest using KMS\`" \
  "enhancement,backend,security,kyc"

create_issue \
  "feat(backend): implement graceful shutdown for worker processes" \
  "## Overview
Worker processes (\`contract-queue.worker.ts\`, \`recurring-payments.worker.ts\`) do not handle \`SIGTERM\`/\`SIGINT\`. During Kubernetes rolling deploys in-flight jobs are killed mid-execution, causing orphaned transactions.

## Acceptance Criteria
- [ ] Each worker registers \`SIGTERM\` and \`SIGINT\` handlers.
- [ ] On signal: stop accepting new jobs, finish the current job, then call \`worker.close()\`.
- [ ] Graceful shutdown window configurable via \`WORKER_SHUTDOWN_TIMEOUT_MS\` (default: 30 000).
- [ ] A job that exceeds the window is re-queued, not dropped.
- [ ] Kubernetes manifests in \`infra/k8s/workers/\` updated with \`terminationGracePeriodSeconds\`.

## How to Attempt
1. **Branch**: \`git checkout -b feat/worker-graceful-shutdown\`
2. Modify all workers in \`backend/src/workers/\`.
3. **Commit style**: \`feat(backend): add graceful SIGTERM shutdown to BullMQ workers\`" \
  "enhancement,backend,infrastructure,reliability"

create_issue \
  "feat(backend): add request tracing propagation for Soroban RPC calls" \
  "## Overview
OpenTelemetry spans are created for HTTP requests but Soroban RPC calls (via the Stellar SDK) are not instrumented. Distributed traces are broken at the Soroban boundary, making production debugging difficult.

## Acceptance Criteria
- [ ] All Soroban RPC calls in \`stellar.service.ts\` and \`contract-queue.service.ts\` are wrapped in child spans.
- [ ] Span attributes include \`rpc.method\`, \`contract.id\`, \`ledger.sequence\`.
- [ ] Errors populate \`span.setStatus(SpanStatusCode.ERROR)\`.
- [ ] Existing tracing middleware in \`backend/src/tracing/\` is reused.

## How to Attempt
1. **Branch**: \`git checkout -b feat/soroban-rpc-tracing\`
2. Use the \`@opentelemetry/api\` tracer in \`backend/src/utils/tracing.ts\`.
3. **Commit style**: \`feat(backend): instrument Soroban RPC calls with OpenTelemetry spans\`" \
  "enhancement,backend,observability"

create_issue \
  "feat(backend): add Prometheus metrics for SEP flow latency" \
  "## Overview
Prometheus metrics exist for general request counts but no per-SEP latency histograms are tracked. For SLA monitoring each SEP flow (SEP-6, SEP-10, SEP-24, SEP-31) needs dedicated histograms.

## Acceptance Criteria
- [ ] Histogram \`sep_flow_duration_seconds\` with labels \`sep\`, \`operation\`, \`status\`.
- [ ] All SEP controllers record durations.
- [ ] Grafana dashboard JSON added to \`infra/monitoring/\`.
- [ ] Metric exposed on \`/metrics\`.

## How to Attempt
1. **Branch**: \`git checkout -b feat/sep-flow-latency-metrics\`
2. Extend \`backend/src/services/metrics.service.ts\`.
3. **Commit style**: \`feat(backend): add per-SEP flow latency Prometheus histograms\`" \
  "enhancement,backend,observability,monitoring"

create_issue \
  "feat(backend): implement admin role-based access control (RBAC)" \
  "## Overview
Admin routes are protected by a single \`isAdmin\` middleware that grants the same permissions to all admins. Production requires granular RBAC: \`super-admin\`, \`ops\`, and \`read-only\` roles.

## Acceptance Criteria
- [ ] \`AdminUser\` Prisma model gains a \`role\` enum field: \`SUPER_ADMIN\`, \`OPS\`, \`READ_ONLY\`.
- [ ] New \`requireRole(...roles)\` middleware checks role before handler execution.
- [ ] Destructive endpoints (\`DELETE\`, \`PATCH /admin/*\`) require \`SUPER_ADMIN\` or \`OPS\`.
- [ ] Read endpoints accept all roles.
- [ ] Migration and seed script provided.

## How to Attempt
1. **Branch**: \`git checkout -b feat/admin-rbac\`
2. Add migration and update \`backend/src/api/middleware/auth.middleware.ts\`.
3. **Commit style**: \`feat(backend): implement admin RBAC with role middleware\`" \
  "enhancement,backend,security,authentication"

create_issue \
  "feat(backend): add batch payment dry-run mode" \
  "## Overview
\`batch-payment.service.ts\` executes payments immediately on invocation. A dry-run mode is needed for operators to validate a batch (fee estimation, address validation, balance checks) without submitting to the network.

## Acceptance Criteria
- [ ] \`POST /api/batch\` accepts \`{ dry_run: true }\` in the request body.
- [ ] In dry-run mode, returns estimated fees, per-recipient validation results, and total cost — no transactions submitted.
- [ ] Dry-run result format matches the normal success response shape with an added \`dry_run: true\` field.

## How to Attempt
1. **Branch**: \`git checkout -b feat/batch-payment-dry-run\`
2. Extend \`backend/src/services/batch-payment.service.ts\`.
3. **Commit style**: \`feat(backend): add dry-run mode to batch payment service\`" \
  "enhancement,backend,payments"

create_issue \
  "feat(backend): add health check endpoint for all external dependencies" \
  "## Overview
\`/health\` currently checks DB and Redis. For production monitoring it needs to check all critical dependencies: Stellar Horizon, Soroban RPC, KMS, and external KYC provider.

## Acceptance Criteria
- [ ] \`/health\` response includes status for: \`database\`, \`redis\`, \`horizon\`, \`sorobanRpc\`, \`kms\`, \`kycProvider\`.
- [ ] Each check has a timeout (default: 2 000 ms) to avoid blocking the health endpoint.
- [ ] Overall status is \`unhealthy\` if any critical dependency fails.
- [ ] Returns HTTP 200 if healthy, 503 if unhealthy.

## How to Attempt
1. **Branch**: \`git checkout -b feat/comprehensive-health-check\`
2. Extend the health check handler in \`backend/src/index.ts\`.
3. **Commit style**: \`feat(backend): add all-dependency health check endpoint\`" \
  "enhancement,backend,reliability,monitoring"

create_issue \
  "feat(backend): add transaction fee estimation endpoint" \
  "## Overview
There is no dedicated endpoint for clients to estimate fees before initiating a transaction. A pre-flight fee estimation endpoint reduces failed transactions and improves UX.

## Acceptance Criteria
- [ ] \`POST /api/transactions/estimate-fee\` accepts \`{ asset_code, amount, type: deposit|withdrawal }\`.
- [ ] Returns \`{ fee_xlm, fee_usd, fee_asset }\` with current network fee from Horizon and anchor fee from \`fee.service.ts\`.
- [ ] Endpoint is public (no auth required) but rate-limited.

## How to Attempt
1. **Branch**: \`git checkout -b feat/fee-estimation-endpoint\`
2. Add endpoint in \`backend/src/api/routes/transactions.route.ts\`.
3. Delegate to \`backend/src/services/fee.service.ts\`.
4. **Commit style**: \`feat(backend): add transaction fee estimation endpoint\`" \
  "enhancement,backend,sep-24,sep-6"

create_issue \
  "feat(backend): add webhook signature verification for incoming Horizon events" \
  "## Overview
Incoming Horizon event callbacks are accepted without signature verification, allowing spoofing of settlement events. Production requires HMAC signature verification on all incoming webhooks.

## Acceptance Criteria
- [ ] Horizon webhook endpoint validates \`X-Stellar-Signature\` header.
- [ ] Signature computed as HMAC-SHA256 of the raw request body.
- [ ] \`HORIZON_WEBHOOK_SECRET\` env var configures the shared secret.
- [ ] Requests with missing or invalid signatures return 401.
- [ ] Replay attack prevention: timestamp in signature must be within 5 minutes.

## How to Attempt
1. **Branch**: \`git checkout -b feat/horizon-webhook-signature-verification\`
2. Add middleware in \`backend/src/api/middleware/\`.
3. **Commit style**: \`feat(backend): verify HMAC signatures on incoming Horizon webhook events\`" \
  "enhancement,backend,security"

create_issue \
  "feat(backend): add OpenAPI 3.0 spec generation and validation CI step" \
  "## Overview
Swagger docs are generated at runtime but there is no CI validation that the spec is valid or up-to-date. A broken spec goes unnoticed until deployment.

## Acceptance Criteria
- [ ] \`npm run generate:openapi\` writes \`backend/docs/openapi.json\`.
- [ ] GitHub Actions workflow \`.github/workflows/api-docs.yml\` runs the generation and validates with \`spectral\` or \`openapi-schema-validator\`.
- [ ] CI fails if the generated spec is invalid or has breaking changes against a baseline.

## How to Attempt
1. **Branch**: \`git checkout -b feat/openapi-ci-validation\`
2. Add generation script and update \`.github/workflows/api-docs.yml\`.
3. **Commit style**: \`ci: add OpenAPI spec generation and validation step\`" \
  "enhancement,backend,documentation,ci-cd"

create_issue \
  "feat(backend): add data retention policy enforcement service" \
  "## Overview
\`data-retention.service.ts\` exists but is not scheduled. GDPR/data minimization requires automatic deletion of PII after configurable retention windows.

## Acceptance Criteria
- [ ] Scheduler runs daily and purges records older than configured retention period.
- [ ] Configurable per entity type: \`KycCustomer\` (90 days), \`UploadRecord\` (30 days), \`Transaction\` (5 years).
- [ ] Purge is soft-delete first, then hard-delete after 7-day grace period.
- [ ] Purge activity is logged in the audit log.

## How to Attempt
1. **Branch**: \`git checkout -b feat/data-retention-scheduler\`
2. Schedule \`backend/src/services/data-retention.service.ts\` via BullMQ cron.
3. **Commit style**: \`feat(backend): schedule data retention policy enforcement\`" \
  "enhancement,backend,compliance,security"

create_issue \
  "feat(backend): implement SEP-10 multi-key authentication for hardware wallets" \
  "## Overview
SEP-10 currently supports single-key signing. Hardware wallet users (Ledger, Trezor) sometimes need to sign with a sub-key different from the account's master key. The backend must validate multi-key challenge signatures.

## Acceptance Criteria
- [ ] Challenge generation includes a \`memo\` for hardware wallet compatibility.
- [ ] Signature validation accepts signatures from any key listed in the account's signers array fetched from Horizon.
- [ ] Threshold weight is verified against the account's signing threshold.
- [ ] Tests cover master key, sub-key, and weight-threshold scenarios.

## How to Attempt
1. **Branch**: \`git checkout -b feat/sep10-multi-key-hardware-wallet\`
2. Modify \`backend/src/services/auth.service.ts\`.
3. **Commit style**: \`feat(backend): support multi-key and hardware wallet signing in SEP-10\`" \
  "enhancement,backend,sep-10,authentication"

create_issue \
  "feat(backend): add SEP-12 customer status webhook notifications" \
  "## Overview
KYC status changes (APPROVED, REJECTED, NEEDS_INFO) do not trigger outbound callbacks to the client. Integrating partners need real-time status updates.

## Acceptance Criteria
- [ ] On KYC status change, a POST is sent to the customer's registered callback URL.
- [ ] Payload matches SEP-12 callback spec format.
- [ ] Retries up to 3 times with exponential back-off on failure.
- [ ] Unit tests verify dispatch and retry behavior.

## How to Attempt
1. **Branch**: \`git checkout -b feat/sep12-kyc-status-webhooks\`
2. Add callback dispatch to \`backend/src/services/kyc.service.ts\`.
3. **Commit style**: \`feat(backend): add KYC status change webhook notifications for SEP-12\`" \
  "enhancement,backend,sep-12,kyc"

create_issue \
  "feat(backend): implement recurring payment failure notification system" \
  "## Overview
When a recurring payment fails, the failure is logged but the user is never notified. This leads to silent payment lapses.

## Acceptance Criteria
- [ ] After a recurring payment run fails all retry attempts, dispatch an email + push notification to the user.
- [ ] Notification includes: payment schedule name, amount, asset, failure reason, next retry date.
- [ ] \`NotificationPreference\` checks gate email/push dispatch.
- [ ] Unit tests verify notification dispatch on max retry exhaustion.

## How to Attempt
1. **Branch**: \`git checkout -b feat/recurring-payment-failure-notifications\`
2. Modify \`backend/src/workers/recurring-payments.worker.ts\`.
3. **Commit style**: \`feat(backend): notify users when recurring payments exhaust retries\`" \
  "enhancement,backend,notifications,payments"

create_issue \
  "feat(backend): add Stellar testnet/mainnet network switching via config" \
  "## Overview
The backend hardcodes Testnet in several service files. For production mainnet deployment operators need to switch networks without modifying source code.

## Acceptance Criteria
- [ ] \`STELLAR_NETWORK\` env var accepts \`testnet\` or \`mainnet\`.
- [ ] Horizon URL, Soroban RPC URL, and passphrase are derived from this value.
- [ ] Misconfiguration (unknown network) throws a startup error with clear message.
- [ ] All service files consume network config from \`backend/src/config/networks.ts\`.

## How to Attempt
1. **Branch**: \`git checkout -b feat/stellar-network-config\`
2. Centralize in \`backend/src/config/networks.ts\` (file exists, extend it).
3. **Commit style**: \`feat(backend): centralize Stellar network config and add mainnet support\`" \
  "enhancement,backend,configuration,deployment"

create_issue \
  "feat(backend): add transaction status reconciliation cron job" \
  "## Overview
Transactions in \`pending_stellar\` or \`pending_external\` state can get stuck if Horizon confirmations are missed. A reconciliation job should re-query Horizon for stuck transactions and update status.

## Acceptance Criteria
- [ ] Cron job runs every 10 minutes querying Horizon for all \`pending_stellar\` transactions older than 5 min.
- [ ] Updates status to \`completed\` or \`error\` based on Horizon response.
- [ ] Emits Prometheus counter \`transaction_reconciliation_total\` with outcome label.
- [ ] Tests cover success reconciliation and error path.

## How to Attempt
1. **Branch**: \`git checkout -b feat/transaction-reconciliation-cron\`
2. Create \`backend/src/workers/transaction-reconcile.scheduler.ts\`.
3. **Commit style**: \`feat(backend): add transaction status reconciliation cron job\`" \
  "enhancement,backend,reliability,stellar"

create_issue \
  "feat(backend): add request body size limits and content-type validation" \
  "## Overview
The Express app does not restrict request body sizes beyond Express defaults. Large payloads can cause OOM crashes. Also, endpoints accepting \`multipart/form-data\` don't validate that content-type header is correct.

## Acceptance Criteria
- [ ] JSON body limit: 1 MB (configurable via \`MAX_JSON_BODY_SIZE\`).
- [ ] Multipart form limit: 10 MB (configurable via \`MAX_UPLOAD_SIZE\`).
- [ ] Requests with unexpected content-type return 415 Unsupported Media Type.
- [ ] Limits documented in \`backend/README.md\`.

## How to Attempt
1. **Branch**: \`git checkout -b feat/request-body-limits\`
2. Modify \`backend/src/index.ts\` and relevant middleware.
3. **Commit style**: \`feat(backend): add request body size limits and content-type validation\`" \
  "enhancement,backend,security,reliability"

create_issue \
  "feat(backend): implement WebSocket real-time transaction status updates" \
  "## Overview
The Socket.io setup in \`backend/src/lib/\` exists but transaction status events are not emitted when DB records are updated. Dashboard clients cannot receive real-time updates.

## Acceptance Criteria
- [ ] On transaction status change, emit \`transaction:status_update\` event on the user's private Socket.io room.
- [ ] Event payload: \`{ id, status, updated_at, stellar_transaction_id }\`.
- [ ] Connection authenticated via JWT query param.
- [ ] Integration test verifies event emission via a mock socket client.

## How to Attempt
1. **Branch**: \`git checkout -b feat/websocket-transaction-updates\`
2. Emit events from transaction controller and service update paths.
3. **Commit style**: \`feat(backend): emit Socket.io events on transaction status changes\`" \
  "enhancement,backend,real-time"

create_issue \
  "feat(backend): add CORS policy per-environment configuration" \
  "## Overview
CORS currently allows all origins in some environments. Production requires a strict allowlist of trusted origins.

## Acceptance Criteria
- [ ] \`CORS_ALLOWED_ORIGINS\` env var accepts a comma-separated list of origins.
- [ ] Defaults to \`http://localhost:5173\` for development.
- [ ] Preflight OPTIONS requests are handled correctly.
- [ ] Invalid or missing Origin header returns 403 in production mode.

## How to Attempt
1. **Branch**: \`git checkout -b feat/cors-per-environment\`
2. Update CORS config in \`backend/src/index.ts\`.
3. Update \`backend/.env.example\`.
4. **Commit style**: \`feat(backend): add per-environment CORS allowlist configuration\`" \
  "enhancement,backend,security,configuration"

create_issue \
  "feat(backend): add endpoint to export transactions as CSV" \
  "## Overview
\`fee-report.service.ts\` generates CSV for fee reports but there is no endpoint for users or admins to export their transaction history as CSV.

## Acceptance Criteria
- [ ] \`GET /api/transactions/export?format=csv\` returns a CSV file with all transactions for the authenticated user.
- [ ] CSV columns: \`id, type, asset, amount, fee, status, created_at, stellar_transaction_id\`.
- [ ] Date range filters: \`from\` and \`to\` query params.
- [ ] Admin export includes all users with an additional \`user_id\` column.

## How to Attempt
1. **Branch**: \`git checkout -b feat/transaction-csv-export\`
2. Add to \`backend/src/api/routes/transactions.route.ts\`.
3. **Commit style**: \`feat(backend): add CSV export endpoint for transaction history\`" \
  "enhancement,backend,reporting"

create_issue \
  "feat(backend): add multi-factor authentication (TOTP) for admin login" \
  "## Overview
Admin login uses password only. For production, TOTP MFA (Google Authenticator/Authy compatible) should be required for admin accounts.

## Acceptance Criteria
- [ ] Admin setup endpoint: \`POST /api/admin/mfa/setup\` returns TOTP secret and QR code.
- [ ] Admin confirm endpoint: \`POST /api/admin/mfa/confirm\` verifies first TOTP code and enables MFA.
- [ ] Login endpoint requires TOTP code when MFA is enabled.
- [ ] Backup codes (10 single-use) generated at setup.
- [ ] Tests cover setup, confirm, login with valid code, login with expired code.

## How to Attempt
1. **Branch**: \`git checkout -b feat/admin-totp-mfa\`
2. Use \`otplib\` or \`speakeasy\` library (check license first).
3. Modify \`backend/src/api/controllers/admin.controller.ts\`.
4. **Commit style**: \`feat(backend): add TOTP MFA for admin authentication\`" \
  "enhancement,backend,security,authentication"

create_issue \
  "feat(backend): implement fee schedule versioning" \
  "## Overview
Fee schedules change over time. Currently there is no version history; old transactions reference fees that may have since changed, breaking audit trails.

## Acceptance Criteria
- [ ] Fee configuration is stored in the DB as versioned records with \`effective_from\` timestamps.
- [ ] Fee queries use the version active at the transaction's \`created_at\` timestamp.
- [ ] Admin endpoint to add a new fee version with a future effective date.
- [ ] Migration provided.

## How to Attempt
1. **Branch**: \`git checkout -b feat/fee-schedule-versioning\`
2. Add \`FeeSchedule\` model to Prisma schema.
3. Update \`backend/src/services/fee.service.ts\`.
4. **Commit style**: \`feat(backend): add fee schedule versioning for audit compliance\`" \
  "enhancement,backend,compliance,fees"

create_issue \
  "feat(backend): add structured error response format across all endpoints" \
  "## Overview
Error responses are inconsistent — some return \`{ error: string }\`, others return \`{ message: string }\`, and some return raw Express errors. A single error format is required for client SDK compatibility.

## Acceptance Criteria
- [ ] All error responses follow: \`{ error: { code: string, message: string, details?: object } }\`.
- [ ] HTTP status codes are consistent with RFC 7807.
- [ ] Global error handler in \`backend/src/api/middleware/\` produces this format.
- [ ] Validation errors include per-field details.
- [ ] Existing tests updated to match new format.

## How to Attempt
1. **Branch**: \`git checkout -b feat/structured-error-responses\`
2. Update error handling middleware.
3. **Commit style**: \`feat(backend): standardize error response format across all endpoints\`" \
  "enhancement,backend,developer-experience"

# ─────────────────────────────────────────────
# CATEGORY 2: CLIENT-SIDE / DASHBOARD (Issues 36-65)
# ─────────────────────────────────────────────

create_issue \
  "feat(dashboard): implement dark/light theme toggle with persistence" \
  "## Overview
The dashboard uses a fixed dark theme defined in \`index.css\`. Adding a user-controlled theme toggle improves accessibility and user preference support.

## Acceptance Criteria
- [ ] Theme toggle button in the top navigation bar.
- [ ] Theme preference persisted in localStorage.
- [ ] Smooth CSS transition between themes (≤200 ms).
- [ ] System preference (\`prefers-color-scheme\`) used as default.
- [ ] All existing components render correctly in both themes.

## How to Attempt
1. **Branch**: \`git checkout -b feat/dashboard-theme-toggle\`
2. Add a \`ThemeContext\` in \`dashboard/src/contexts/\`.
3. Update CSS variables in \`dashboard/src/index.css\`.
4. **Commit style**: \`feat(dashboard): add dark/light theme toggle with localStorage persistence\`" \
  "enhancement,frontend,accessibility,ux"

create_issue \
  "feat(dashboard): add mobile-responsive layout for transaction history table" \
  "## Overview
The transaction history table (\`TransactionHistory.tsx\`) overflows on viewport widths < 768px. Mobile users see a broken layout.

## Acceptance Criteria
- [ ] On mobile, table collapses into card-based list layout.
- [ ] Key fields visible without horizontal scrolling: status, amount, asset, date.
- [ ] Secondary fields (stellar_tx_id) accessible via expand/collapse.
- [ ] Passes Tailwind responsive breakpoint tests.

## How to Attempt
1. **Branch**: \`git checkout -b feat/transaction-table-mobile-responsive\`
2. Modify \`dashboard/src/components/TransactionHistory.tsx\`.
3. Add responsive tests in \`dashboard/src/App.viewport.test.tsx\`.
4. **Commit style**: \`feat(dashboard): make transaction history table mobile-responsive\`" \
  "enhancement,frontend,responsive,ux"

create_issue \
  "feat(dashboard): add SEP-24 withdrawal flow with interactive webview" \
  "## Overview
\`SEP24Flow.tsx\` implements the deposit flow but the withdrawal path is incomplete. Users cannot initiate withdrawals from the dashboard.

## Acceptance Criteria
- [ ] Withdrawal tab visible in SEP-24 modal.
- [ ] Multi-step flow: asset selection → amount → interactive webview URL → confirmation.
- [ ] Calls \`POST /sep24/transactions/withdraw/interactive\` backend endpoint.
- [ ] Error handling matches deposit flow's \`DepositErrorAlert\` pattern.
- [ ] Unit tests for each withdrawal step.

## How to Attempt
1. **Branch**: \`git checkout -b feat/sep24-withdrawal-flow\`
2. Extend \`dashboard/src/components/SEP24Flow.tsx\`.
3. Create \`WithdrawalFlow.tsx\` sub-component.
4. **Commit style**: \`feat(dashboard): implement SEP-24 withdrawal flow with interactive webview\`" \
  "enhancement,frontend,sep-24"

create_issue \
  "feat(dashboard): add real-time transaction status updates via WebSocket" \
  "## Overview
The dashboard polls for transaction updates via HTTP. When the backend WebSocket is active, the dashboard should subscribe to real-time updates and eliminate polling.

## Acceptance Criteria
- [ ] Connect to backend Socket.io on authentication.
- [ ] Listen for \`transaction:status_update\` events and update local state/store.
- [ ] Visual indicator in the transaction row animates briefly on update.
- [ ] Graceful fallback to polling if WebSocket connection fails.

## How to Attempt
1. **Branch**: \`git checkout -b feat/dashboard-websocket-transactions\`
2. Add Socket.io client hook in \`dashboard/src/hooks/\`.
3. Connect to Zustand store in \`dashboard/src/store/\`.
4. **Commit style**: \`feat(dashboard): subscribe to real-time transaction updates via WebSocket\`" \
  "enhancement,frontend,real-time,ux"

create_issue \
  "feat(dashboard): implement notifications center with read/unread state" \
  "## Overview
\`NotificationCenter.tsx\` and \`NotificationBell.tsx\` exist but unread badge counts and read-state persistence are not implemented. Clicking a notification does not mark it read.

## Acceptance Criteria
- [ ] Unread count badge on \`NotificationBell\`.
- [ ] Clicking a notification marks it as read via \`PATCH /api/notifications/:id\`.
- [ ] \"Mark all as read\" button.
- [ ] Notifications auto-refresh every 30 seconds or via WebSocket push.
- [ ] Persist read state across page refreshes.

## How to Attempt
1. **Branch**: \`git checkout -b feat/notification-center-read-state\`
2. Modify \`dashboard/src/components/NotificationCenter.tsx\` and \`NotificationBell.tsx\`.
3. **Commit style**: \`feat(dashboard): implement notification read/unread state and badge count\`" \
  "enhancement,frontend,notifications,ux"

create_issue \
  "feat(dashboard): add KYC document upload progress indicator" \
  "## Overview
\`KycDocumentUpload.tsx\` shows no upload progress. Large document uploads leave the user with no feedback, leading to re-submissions.

## Acceptance Criteria
- [ ] \`UploadProgressBar.tsx\` (exists) integrated into \`KycDocumentUpload.tsx\`.
- [ ] Progress updates via \`XMLHttpRequest\` or Axios \`onUploadProgress\`.
- [ ] Shows percentage and file size remaining.
- [ ] Error state shown if upload fails, with retry button.

## How to Attempt
1. **Branch**: \`git checkout -b feat/kyc-upload-progress-indicator\`
2. Extend \`dashboard/src/components/KycDocumentUpload.tsx\`.
3. **Commit style**: \`feat(dashboard): add upload progress indicator to KYC document upload\`" \
  "enhancement,frontend,kyc,ux"

create_issue \
  "feat(dashboard): add address book with Stellar account validation" \
  "## Overview
\`AddressBook.tsx\` exists but does not validate that addresses are valid Stellar G-addresses or exist on the network before saving.

## Acceptance Criteria
- [ ] On save, validate that the address matches the G-address regex (56 chars, starts with G).
- [ ] Optionally call Horizon to confirm the account exists.
- [ ] Display a warning (not error) if account is unfunded (Horizon 404).
- [ ] Addresses persist across sessions (localStorage or backend).

## How to Attempt
1. **Branch**: \`git checkout -b feat/address-book-validation\`
2. Modify \`dashboard/src/components/AddressBook.tsx\`.
3. **Commit style**: \`feat(dashboard): add Stellar address validation to address book\`" \
  "enhancement,frontend,stellar,ux"

create_issue \
  "feat(dashboard): add internationalization (i18n) for all UI strings" \
  "## Overview
An \`i18n\` directory exists in \`dashboard/src/i18n/\` but most UI strings are hardcoded in English. The dashboard must support multiple locales for global anchor deployments.

## Acceptance Criteria
- [ ] All user-visible strings extracted to i18n resource files.
- [ ] Language switcher in the settings view.
- [ ] At minimum English (\`en\`) and Spanish (\`es\`) translations provided.
- [ ] RTL layout support stubbed for future Arabic/Hebrew support.

## How to Attempt
1. **Branch**: \`git checkout -b feat/dashboard-i18n\`
2. Use \`react-i18next\` (or the library already in \`i18n/\`).
3. **Commit style**: \`feat(dashboard): add i18n support and ES translation\`" \
  "enhancement,frontend,i18n,accessibility"

create_issue \
  "feat(dashboard): add staking dashboard with real-time rewards display" \
  "## Overview
\`StakingCalculator.tsx\` provides estimates but there is no live staking position view showing current staked balance, earned rewards, and APY.

## Acceptance Criteria
- [ ] New \`StakingDashboard.tsx\` component fetches user's staking position from backend.
- [ ] Displays: staked amount, current rewards, lock tier, unlock date, APY.
- [ ] Stake / Unstake actions with confirmation modal.
- [ ] Responsive design.

## How to Attempt
1. **Branch**: \`git checkout -b feat/staking-dashboard\`
2. Create \`dashboard/src/components/StakingDashboard.tsx\`.
3. Connect to \`/api\` endpoints for staking data.
4. **Commit style**: \`feat(dashboard): add real-time staking position dashboard\`" \
  "enhancement,frontend,staking,defi"

create_issue \
  "feat(dashboard): add SEP-38 quote panel auto-refresh on expiry" \
  "## Overview
\`Sep38QuotePanel.tsx\` displays a quote but does not auto-refresh when it nears expiry. Users submit expired quotes, causing failed transactions.

## Acceptance Criteria
- [ ] Quote panel shows a countdown timer to expiry.
- [ ] 30 seconds before expiry, show a warning banner and offer \"Refresh Quote\" button.
- [ ] On expiry, automatically fetch a new quote and update the displayed price.
- [ ] Refreshing a quote logs a \`quote_refreshed\` analytics event.

## How to Attempt
1. **Branch**: \`git checkout -b feat/sep38-quote-auto-refresh\`
2. Modify \`dashboard/src/components/Sep38QuotePanel.tsx\`.
3. **Commit style**: \`feat(dashboard): add SEP-38 quote expiry countdown and auto-refresh\`" \
  "enhancement,frontend,sep-38,ux"

create_issue \
  "feat(dashboard): add vesting timeline with cliff and unlock visualization" \
  "## Overview
\`VestingTimeline.tsx\` exists but is a stub. Users holding vested tokens need a clear visual timeline showing cliff date, vesting schedule, and claimable amounts.

## Acceptance Criteria
- [ ] Timeline bar showing cliff, vesting start, and full vest date.
- [ ] Current claimable amount prominently displayed.
- [ ] Claim button triggers transaction via backend.
- [ ] Historical claim events listed below the timeline.

## How to Attempt
1. **Branch**: \`git checkout -b feat/vesting-timeline-ui\`
2. Flesh out \`dashboard/src/components/VestingTimeline.tsx\`.
3. **Commit style**: \`feat(dashboard): implement vesting timeline with cliff and claim UI\`" \
  "enhancement,frontend,vesting,defi"

create_issue \
  "feat(dashboard): add circuit breaker status banner with tier display" \
  "## Overview
\`CircuitBreakerBanner.tsx\` exists but does not show the current pause tier (SwapOnly, WithdrawOnly, All, None) or the estimated unlock time from the backend.

## Acceptance Criteria
- [ ] Banner polls \`/api/events\` or a dedicated circuit breaker status endpoint every 30 seconds.
- [ ] Displays: current tier, reason, time until unpause.
- [ ] Banner is dismissible for \`None\` tier; non-dismissible for active pauses.
- [ ] Banner color matches severity: yellow (SwapOnly), orange (WithdrawOnly), red (All).

## How to Attempt
1. **Branch**: \`git checkout -b feat/circuit-breaker-banner-details\`
2. Extend \`dashboard/src/components/CircuitBreakerBanner.tsx\`.
3. **Commit style**: \`feat(dashboard): show circuit breaker tier and unlock time in banner\`" \
  "enhancement,frontend,circuit-breaker,ux"

create_issue \
  "feat(dashboard): add swap calculator with live price from SEP-38" \
  "## Overview
\`SwapCalculator.tsx\` uses static placeholder prices. It should fetch live quotes from the backend \`/sep38/price\` endpoint for accurate swap estimates.

## Acceptance Criteria
- [ ] Fetches live price on asset pair change with 500 ms debounce.
- [ ] Displays bid/ask spread.
- [ ] Loading skeleton while fetching.
- [ ] Error state with fallback message if price unavailable.

## How to Attempt
1. **Branch**: \`git checkout -b feat/swap-calculator-live-prices\`
2. Modify \`dashboard/src/components/SwapCalculator.tsx\`.
3. **Commit style**: \`feat(dashboard): connect swap calculator to live SEP-38 price feed\`" \
  "enhancement,frontend,sep-38,defi"

create_issue \
  "feat(dashboard): add transaction receipt PDF download" \
  "## Overview
\`TransactionReceipt.tsx\` renders receipt details but there is no download option. Users need printable receipts for record-keeping.

## Acceptance Criteria
- [ ] \"Download PDF\" button on transaction receipt modal.
- [ ] PDF generated client-side using \`jspdf\` or a \`window.print()\`-based approach.
- [ ] PDF includes: transaction ID, date, asset, amount, fee, status, Stellar hash.
- [ ] File named \`receipt-<transaction-id>.pdf\`.

## How to Attempt
1. **Branch**: \`git checkout -b feat/transaction-receipt-pdf\`
2. Add download functionality to \`dashboard/src/components/TransactionReceipt.tsx\`.
3. **Commit style**: \`feat(dashboard): add PDF download to transaction receipt\`" \
  "enhancement,frontend,ux,reporting"

create_issue \
  "feat(dashboard): implement admin controls for feature flag management" \
  "## Overview
\`AdminControls.tsx\` has placeholder UI but does not connect to the backend feature flag endpoints. Operators cannot toggle feature flags from the dashboard.

## Acceptance Criteria
- [ ] Admin feature flag panel lists all flags with current state.
- [ ] Toggle switch enables/disables each flag via \`PATCH /api/config\`.
- [ ] Changes reflected immediately without page reload.
- [ ] Optimistic UI update with rollback on API failure.

## How to Attempt
1. **Branch**: \`git checkout -b feat/admin-feature-flag-ui\`
2. Connect \`dashboard/src/components/AdminControls.tsx\` to backend API.
3. **Commit style**: \`feat(dashboard): wire admin feature flag toggles to backend API\`" \
  "enhancement,frontend,admin,feature-flags"

create_issue \
  "feat(dashboard): add keyboard shortcuts for common actions" \
  "## Overview
Power users and accessibility-focused users benefit from keyboard shortcuts for the most common dashboard actions.

## Acceptance Criteria
- [ ] \`?\` opens a keyboard shortcut help modal.
- [ ] \`N\` opens new transaction flow.
- [ ] \`T\` navigates to transactions view.
- [ ] \`S\` navigates to settings.
- [ ] Shortcuts are disabled when focus is inside an input/textarea.
- [ ] Shortcuts documented in help modal and in \`README.md\`.

## How to Attempt
1. **Branch**: \`git checkout -b feat/dashboard-keyboard-shortcuts\`
2. Add a custom hook \`useKeyboardShortcuts\` in \`dashboard/src/hooks/\`.
3. **Commit style**: \`feat(dashboard): add keyboard shortcuts for common dashboard actions\`" \
  "enhancement,frontend,accessibility,ux"

create_issue \
  "feat(dashboard): add service status panel with Horizon/RPC uptime display" \
  "## Overview
\`ServiceStatusPanel.tsx\` exists but always shows placeholder data. For operators, a real status panel showing Horizon, Soroban RPC, and backend health is critical.

## Acceptance Criteria
- [ ] Polls \`/health\` every 60 seconds.
- [ ] Displays per-service status with color coding (green/yellow/red).
- [ ] Shows uptime percentage over last 24 hours.
- [ ] Clicking a service name opens its details.

## How to Attempt
1. **Branch**: \`git checkout -b feat/service-status-panel-live\`
2. Connect \`dashboard/src/components/ServiceStatusPanel.tsx\` to \`/health\`.
3. **Commit style**: \`feat(dashboard): wire service status panel to live health endpoint\`" \
  "enhancement,frontend,monitoring,ux"

create_issue \
  "feat(dashboard): add wallet connect flow for Freighter and Albedo" \
  "## Overview
\`WalletConnectModal.tsx\` and \`WalletModal.tsx\` exist but only have placeholder connection logic. Users cannot connect a real Stellar wallet.

## Acceptance Criteria
- [ ] Freighter extension detection and connection via \`@stellar/freighter-api\`.
- [ ] Albedo connection via \`albedo.link\` redirect flow.
- [ ] Stores public key in Zustand store on connection.
- [ ] Disconnects cleanly and clears store.
- [ ] Shows public key truncated (first 4 / last 4 chars) after connection.

## How to Attempt
1. **Branch**: \`git checkout -b feat/wallet-connect-freighter-albedo\`
2. Implement in \`dashboard/src/components/WalletConnectModal.tsx\`.
3. **Commit style**: \`feat(dashboard): implement Freighter and Albedo wallet connection\`" \
  "enhancement,frontend,stellar,wallet"

create_issue \
  "feat(dashboard): add price chart with historical data from SEP-40 oracle" \
  "## Overview
\`PriceChart.tsx\` and \`MetricsChart.tsx\` render placeholder data. The dashboard should display real asset price history from the SEP-40 oracle endpoint.

## Acceptance Criteria
- [ ] Fetches historical price data from \`/sep40\` endpoint.
- [ ] Charts rendered with Recharts or Chart.js (use whichever is already installed).
- [ ] Time range selector: 1H, 24H, 7D, 30D.
- [ ] Loading skeleton while fetching.
- [ ] Empty state for assets with no price history.

## How to Attempt
1. **Branch**: \`git checkout -b feat/price-chart-sep40-data\`
2. Extend \`dashboard/src/components/PriceChart.tsx\`.
3. **Commit style**: \`feat(dashboard): connect price chart to SEP-40 historical oracle data\`" \
  "enhancement,frontend,sep-40,defi"

create_issue \
  "feat(dashboard): add transaction filtering and advanced search" \
  "## Overview
The transaction history table has no filtering beyond a basic search. Users need to filter by status, asset, date range, and amount range.

## Acceptance Criteria
- [ ] Filter drawer with: status multi-select, asset dropdown, date range picker, amount range slider.
- [ ] Active filters shown as removable chips above the table.
- [ ] Filter state synced to URL query params for shareability.
- [ ] \"Clear all\" button resets all filters.

## How to Attempt
1. **Branch**: \`git checkout -b feat/transaction-filters\`
2. Extend \`dashboard/src/components/TransactionHistory.tsx\`.
3. **Commit style**: \`feat(dashboard): add advanced filtering and search to transaction history\`" \
  "enhancement,frontend,ux"

create_issue \
  "feat(dashboard): add governance proposal voting UI" \
  "## Overview
The staking and DeFi sections lack a governance interface. Users holding voting credits need a UI to view proposals and cast votes.

## Acceptance Criteria
- [ ] Proposal list view: title, status (active/passed/failed), voting deadline.
- [ ] Proposal detail view: description, current vote tallies (for/against/abstain), user's voting power.
- [ ] Vote action calls the governance contract via backend.
- [ ] Voted proposals shown with user's vote highlighted.

## How to Attempt
1. **Branch**: \`git checkout -b feat/governance-voting-ui\`
2. Create \`dashboard/src/components/GovernancePanel.tsx\`.
3. Connect to backend governance endpoint.
4. **Commit style**: \`feat(dashboard): add governance proposal voting UI\`" \
  "enhancement,frontend,governance,defi"

create_issue \
  "feat(dashboard): add export and print functionality for fee reports" \
  "## Overview
Fee reports are generated by the backend as PDF/CSV but the dashboard has no way to trigger or download them.

## Acceptance Criteria
- [ ] Reports section in admin view with list of generated reports.
- [ ] Generate buttons for: daily, weekly, monthly fee report.
- [ ] Download button fetches the PDF/CSV from \`/api/reports\`.
- [ ] Loading and error states handled.

## How to Attempt
1. **Branch**: \`git checkout -b feat/fee-report-download-ui\`
2. Create \`dashboard/src/components/FeeReportsPanel.tsx\`.
3. **Commit style**: \`feat(dashboard): add fee report generation and download UI\`" \
  "enhancement,frontend,admin,reporting"

create_issue \
  "feat(dashboard): add copy-to-clipboard feedback for transaction IDs" \
  "## Overview
\`CopyablePublicKey.tsx\` implements a copy button but the transaction history table renders long transaction IDs without copy support. Users manually select and copy IDs which is error-prone.

## Acceptance Criteria
- [ ] Stellar transaction hash in the table is truncated and has a copy icon.
- [ ] Clicking copies the full hash and shows a \"Copied!\" tooltip for 2 seconds.
- [ ] Reuse \`CopyablePublicKey\` component or extract a generic \`CopyableText\` component.

## How to Attempt
1. **Branch**: \`git checkout -b feat/copyable-transaction-ids\`
2. Reuse \`dashboard/src/components/CopyablePublicKey.tsx\` or extract.
3. **Commit style**: \`feat(dashboard): add copy-to-clipboard for transaction IDs in history table\`" \
  "enhancement,frontend,ux,good first issue"

create_issue \
  "feat(dashboard): add network fee awareness indicator" \
  "## Overview
Users are not shown the current Stellar network base fee before submitting a transaction. During fee spikes, transactions fail unexpectedly.

## Acceptance Criteria
- [ ] Fee indicator in the header bar showing current network base fee in stroops.
- [ ] Color-coded: green (normal), yellow (elevated), red (high).
- [ ] Fetched from \`/api/transactions/estimate-fee\` or Horizon fee stats.
- [ ] Updates every 30 seconds.

## How to Attempt
1. **Branch**: \`git checkout -b feat/network-fee-indicator\`
2. Add a component to the dashboard header.
3. **Commit style**: \`feat(dashboard): add network fee awareness indicator to header\`" \
  "enhancement,frontend,stellar,ux"

create_issue \
  "feat(dashboard): add interactive contract playground with Soroban invoke UI" \
  "## Overview
\`ContractPlayground.tsx\` exists but is largely a stub. Developers need a UI to invoke Soroban contract functions with arbitrary parameters for testing.

## Acceptance Criteria
- [ ] Contract address input with ABI/interface selector.
- [ ] Function selector dropdown with typed parameter inputs.
- [ ] Submit invokes the contract via backend \`/api/events\` or a new playground endpoint.
- [ ] Response displayed as formatted JSON.
- [ ] Invocation history persisted in localStorage.

## How to Attempt
1. **Branch**: \`git checkout -b feat/contract-playground-ui\`
2. Flesh out \`dashboard/src/components/ContractPlayground.tsx\`.
3. **Commit style**: \`feat(dashboard): implement interactive Soroban contract playground UI\`" \
  "enhancement,frontend,soroban,developer-tools"

create_issue \
  "feat(dashboard): add global error boundary with error reporting" \
  "## Overview
\`GlobalErrorBoundary.tsx\` exists but catches errors silently with only a fallback UI. Production requires error reporting to an observability service.

## Acceptance Criteria
- [ ] Caught errors are POSTed to a configurable error reporting endpoint (\`VITE_ERROR_REPORT_URL\`).
- [ ] Payload includes: error message, stack trace, component tree, user session ID.
- [ ] User shown a friendly error message with a \"Report Problem\" link.
- [ ] Sentry integration stub provided as an optional enhancement.

## How to Attempt
1. **Branch**: \`git checkout -b feat/global-error-boundary-reporting\`
2. Extend \`dashboard/src/components/GlobalErrorBoundary.tsx\`.
3. **Commit style**: \`feat(dashboard): add error reporting to GlobalErrorBoundary\`" \
  "enhancement,frontend,observability,reliability"

create_issue \
  "feat(dashboard): add breadcrumb navigation for deep views" \
  "## Overview
\`Breadcrumbs.tsx\` exists but is only used on a subset of views. Deep views (transaction detail, KYC document detail, proposal detail) have no breadcrumb trail.

## Acceptance Criteria
- [ ] \`Breadcrumbs\` component integrated into all detail view pages.
- [ ] Crumb trail reflects the navigation path, clickable to parent views.
- [ ] Current page crumb is non-clickable and visually distinct.
- [ ] Tests updated to include breadcrumb rendering assertions.

## How to Attempt
1. **Branch**: \`git checkout -b feat/breadcrumb-all-views\`
2. Extend \`dashboard/src/components/Breadcrumbs.tsx\` and integrate in views.
3. **Commit style**: \`feat(dashboard): add breadcrumb navigation to all deep views\`" \
  "enhancement,frontend,ux,navigation"

create_issue \
  "feat(dashboard): add Zustand persistence for user session data" \
  "## Overview
The Zustand store (\`dashboard/src/store/\`) loses state on page refresh. Wallet connection status, selected network, and notification preferences should persist across sessions.

## Acceptance Criteria
- [ ] \`zustand/middleware\` \`persist\` middleware applied to relevant slices.
- [ ] Persisted state: wallet public key, selected network, notification prefs.
- [ ] Non-persisted state: transaction list, quotes (sensitive/stale data).
- [ ] Hydration handled gracefully (no flash of wrong state).

## How to Attempt
1. **Branch**: \`git checkout -b feat/zustand-session-persistence\`
2. Apply \`persist\` middleware in \`dashboard/src/store/\`.
3. **Commit style**: \`feat(dashboard): persist session data in Zustand store across page refreshes\`" \
  "enhancement,frontend,state-management,ux"

# ─────────────────────────────────────────────
# CATEGORY 3: SOROBAN SMART CONTRACTS (Issues 66-95)
# ─────────────────────────────────────────────

create_issue \
  "feat(contracts): complete proxy implementation interface validation" \
  "## Overview
From \`TODO.md\`: The upgradeable proxy contract (\`src/proxy\`) does not validate the candidate implementation WASM hash before storing it during initialization or upgrade. An incompatible implementation WASM can be set and brick the proxy.

## Acceptance Criteria
- [ ] Define a \`validate_implementation\` helper that checks the WASM hash is non-zero and has a known interface marker.
- [ ] Call validation in both \`initialize\` and \`upgrade\` entry points; panic with \`ContractError::InvalidImplementation\` on failure.
- [ ] Keep the current implementation unchanged when validation fails.
- [ ] Add one test covering rejection of an incompatible implementation hash.

## How to Attempt
1. **Branch**: \`git checkout -b feat/proxy-implementation-validation\`
2. Modify \`src/proxy/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/proxy): validate implementation WASM hash before upgrade\`
4. Run \`cargo test -p proxy\` before opening PR." \
  "enhancement,contracts,soroban,security"

create_issue \
  "feat(contracts): complete yield farming auto-compounding strategy vaults" \
  "## Overview
From \`TODO.md\`: \`src/yield_farming\` vault deposit, withdraw, and compound operations are incomplete. Auto-compounding requires reinvesting harvested rewards into the AMM.

## Acceptance Criteria
- [ ] \`vault_deposit(amount)\` mints vault shares proportional to pool price.
- [ ] \`vault_withdraw(shares)\` burns shares and returns underlying + accumulated rewards.
- [ ] \`compound()\` harvests rewards, swaps to LP token via AMM, and re-deposits — increasing vault price.
- [ ] Authorization enforced on all operations.
- [ ] Integration test: deposit → compound → withdraw shows net yield > zero.

## How to Attempt
1. **Branch**: \`git checkout -b feat/yield-farming-vault-compounding\`
2. Extend \`src/yield_farming/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/yield_farming): add auto-compounding vault deposit/withdraw/compound\`" \
  "enhancement,contracts,soroban,defi"

create_issue \
  "feat(contracts): implement batch operation gas usage estimator" \
  "## Overview
From \`TODO.md\`: \`src/batch\` contract needs a read-only gas estimation entry point. Callers need to know costs before submitting a batch.

## Acceptance Criteria
- [ ] \`estimate_batch(ops: Vec<BatchOp>) -> BatchEstimate\` — read-only, does not execute operations.
- [ ] Returns per-operation CPU and memory estimates and a batch total.
- [ ] Rejects unsupported operations with an explicit error.
- [ ] Panics on arithmetic overflow in estimate sums.
- [ ] Test proves \`estimate_batch\` does not increment nonce or call target contracts.

## How to Attempt
1. **Branch**: \`git checkout -b feat/batch-gas-estimator\`
2. Add \`estimate_batch\` to \`src/batch/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/batch): add read-only batch operation gas estimator\`" \
  "enhancement,contracts,soroban"

create_issue \
  "feat(contracts): standardize storage TTL extension with shared helpers" \
  "## Overview
From \`TODO.md\`: TTL extension logic is duplicated across multiple contracts. Shared helpers in \`src/utils\` should enforce a consistent extension policy.

## Acceptance Criteria
- [ ] \`extend_instance_ttl\`, \`extend_persistent_ttl\`, \`extend_temp_ttl\` helpers in \`src/utils/src/storage.rs\`.
- [ ] Single documented \`TTL_THRESHOLD\` and \`TTL_EXTENSION\` constant.
- [ ] All contract crates replace inline \`extend_ttl\` calls with helpers.
- [ ] Focused tests for each helper ensuring key-specific behavior is preserved.

## How to Attempt
1. **Branch**: \`git checkout -b feat/storage-ttl-helpers\`
2. Add helpers to \`src/utils/src/lib.rs\` or a new \`src/utils/src/storage.rs\`.
3. **Commit style**: \`feat(contracts/utils): add shared storage TTL extension helpers\`" \
  "enhancement,contracts,soroban,refactor"

create_issue \
  "feat(contracts): add slippage protection to AMM swap function" \
  "## Overview
The \`src/amm\` swap function does not enforce a minimum output amount, exposing users to unlimited slippage from sandwich attacks.

## Acceptance Criteria
- [ ] \`swap(token_in, amount_in, min_amount_out)\` parameter added.
- [ ] Contract panics with \`ContractError::SlippageExceeded\` if output < \`min_amount_out\`.
- [ ] Test covers exact boundary: \`min_amount_out\` = actual output (passes) and \`min_amount_out\` = output + 1 (panics).
- [ ] Existing swap tests updated.

## How to Attempt
1. **Branch**: \`git checkout -b feat/amm-slippage-protection\`
2. Modify \`src/amm/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/amm): add min_amount_out slippage protection to swap\`" \
  "enhancement,contracts,soroban,security,defi"

create_issue \
  "feat(contracts): implement governance proposal quorum enforcement" \
  "## Overview
The \`src/governance\` contract does not check quorum before executing a proposal. Proposals with very few votes can pass, undermining governance security.

## Acceptance Criteria
- [ ] \`min_quorum_bps\` parameter stored in instance storage, set at initialization.
- [ ] \`execute_proposal\` checks that total votes / total_voting_power ≥ \`min_quorum_bps\`.
- [ ] Panics with \`ContractError::QuorumNotMet\` if quorum is not reached.
- [ ] Tests: proposal passes with quorum; proposal fails without quorum.

## How to Attempt
1. **Branch**: \`git checkout -b feat/governance-quorum-enforcement\`
2. Modify \`src/governance/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/governance): enforce minimum quorum on proposal execution\`" \
  "enhancement,contracts,soroban,governance,security"

create_issue \
  "feat(contracts): add emergency pause to flash loan contract" \
  "## Overview
\`src/flash_loan\` has no pause mechanism. If a vulnerability is discovered, there is no way to halt flash loans without a full contract upgrade.

## Acceptance Criteria
- [ ] \`pause()\` and \`unpause()\` admin-only functions added.
- [ ] \`Paused\` flag stored in instance storage.
- [ ] All loan entry points check \`!is_paused()\` and panic with \`ContractError::ContractPaused\` if paused.
- [ ] Integrates with \`src/security_registry\` global pause.

## How to Attempt
1. **Branch**: \`git checkout -b feat/flash-loan-pause\`
2. Modify \`src/flash_loan/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/flash_loan): add admin pause mechanism\`" \
  "enhancement,contracts,soroban,security"

create_issue \
  "feat(contracts): add LP share price oracle function to AMM" \
  "## Overview
DeFi integrations need to know the LP share price (NAV per share) for collateral calculations. The \`src/amm\` contract has no such view function.

## Acceptance Criteria
- [ ] \`get_share_price() -> u128\` read-only function returning the geometric mean price of one LP share in token_a units.
- [ ] Function uses existing reserve and share supply storage keys.
- [ ] Tests cover equal-reserve and unequal-reserve pools.

## How to Attempt
1. **Branch**: \`git checkout -b feat/amm-share-price-oracle\`
2. Add to \`src/amm/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/amm): add LP share price oracle view function\`" \
  "enhancement,contracts,soroban,defi"

create_issue \
  "feat(contracts): implement vesting grant revocation" \
  "## Overview
\`src/vesting\` has no mechanism to revoke or cancel an unvested grant. This is needed for employment termination scenarios.

## Acceptance Criteria
- [ ] \`revoke_grant(grant_id)\` admin-only function.
- [ ] Transfers unvested tokens back to admin.
- [ ] Transfers already-vested-but-unclaimed tokens to grantee.
- [ ] Marks grant as revoked; subsequent claim on revoked grant panics.
- [ ] Test covers revocation at various points in the vesting schedule.

## How to Attempt
1. **Branch**: \`git checkout -b feat/vesting-grant-revocation\`
2. Modify \`src/vesting/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/vesting): add admin vesting grant revocation\`" \
  "enhancement,contracts,soroban"

create_issue \
  "feat(contracts): add time-weighted average price (TWAP) to oracle consumer" \
  "## Overview
\`src/oracle_consumer\` fetches spot prices. DeFi protocols need TWAP to resist price manipulation attacks.

## Acceptance Criteria
- [ ] \`record_price()\` stores a price observation with ledger sequence.
- [ ] \`get_twap(period_ledgers)\` returns the arithmetic mean of all observations in the window.
- [ ] Observations stored in persistent storage with TTL.
- [ ] At least 2 observations required; panics with \`ContractError::InsufficientObservations\` otherwise.

## How to Attempt
1. **Branch**: \`git checkout -b feat/oracle-consumer-twap\`
2. Extend \`src/oracle_consumer/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/oracle_consumer): implement TWAP price observation\`" \
  "enhancement,contracts,soroban,defi,oracle"

create_issue \
  "feat(contracts): implement staking early withdrawal penalty distribution" \
  "## Overview
\`src/staking\` charges an early withdrawal penalty but the collected penalty tokens go nowhere — they are burned (or left unaccounted). Penalties should be distributed to remaining stakers or to a treasury.

## Acceptance Criteria
- [ ] \`penalty_recipient\` address stored in instance storage (set at init).
- [ ] On early withdrawal, penalty amount transferred to \`penalty_recipient\`.
- [ ] Admin-only \`set_penalty_recipient(address)\` function.
- [ ] Test verifies penalty recipient receives tokens on early withdrawal.

## How to Attempt
1. **Branch**: \`git checkout -b feat/staking-penalty-distribution\`
2. Modify \`src/staking/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/staking): distribute early withdrawal penalties to recipient\`" \
  "enhancement,contracts,soroban,staking,defi"

create_issue \
  "feat(contracts): add bridge replay protection with processed-hash TTL" \
  "## Overview
\`src/bridge\` stores processed transaction hashes in persistent storage with no TTL, causing unbounded storage growth. Hash entries need a TTL-based replay window.

## Acceptance Criteria
- [ ] Processed hashes stored in persistent storage with a configurable TTL (default: 7 days in ledgers).
- [ ] TTL extended on each extension cycle using shared TTL helpers (once implemented in utils).
- [ ] \`replay_window_ledgers\` admin-configurable parameter.
- [ ] Test verifies that a replayed hash within the window is rejected and one outside is not.

## How to Attempt
1. **Branch**: \`git checkout -b feat/bridge-replay-protection-ttl\`
2. Modify \`src/bridge/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/bridge): add TTL-based replay protection for processed hashes\`" \
  "enhancement,contracts,soroban,security,bridge"

create_issue \
  "feat(contracts): add circuit breaker oracle-based automatic tripping" \
  "## Overview
\`src/circuit_breaker\` supports oracle price volatility triggers but the automatic trip logic is documented without implementation. A sudden price deviation should automatically trip the breaker.

## Acceptance Criteria
- [ ] \`check_and_trip(asset, current_price)\` function queries reference price and trips if deviation > \`VolatilityBps\`.
- [ ] Trip emits a \`CircuitBreakerTripped\` event with asset, old price, new price, tier.
- [ ] Tests: price within threshold (no trip), price exceeds threshold (trips to SwapOnly).

## How to Attempt
1. **Branch**: \`git checkout -b feat/circuit-breaker-auto-trip\`
2. Extend \`src/circuit_breaker/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/circuit_breaker): implement oracle-driven automatic circuit breaker trip\`" \
  "enhancement,contracts,soroban,defi,security"

create_issue \
  "feat(contracts): add admin key rotation to KYC contract" \
  "## Overview
\`src/kyc\` stores a single \`VerifierPubKey\` with no rotation mechanism. If the key is compromised, there is no on-chain way to rotate it without a full upgrade.

## Acceptance Criteria
- [ ] \`rotate_verifier_key(new_pubkey)\` admin-only function.
- [ ] Emits a \`VerifierKeyRotated\` event with old and new key.
- [ ] Test covers rotation and that the new key is used for subsequent verifications.

## How to Attempt
1. **Branch**: \`git checkout -b feat/kyc-verifier-key-rotation\`
2. Modify \`src/kyc/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/kyc): add admin verifier public key rotation\`" \
  "enhancement,contracts,soroban,kyc,security"

create_issue \
  "feat(contracts): implement liquidation health factor check" \
  "## Overview
\`src/liquidation\` does not enforce a minimum health factor before allowing a vault to be liquidated. This allows healthy vaults to be liquidated.

## Acceptance Criteria
- [ ] \`liquidate(vault_id)\` checks that vault's collateral ratio < \`min_collateral_ratio\`.
- [ ] Panics with \`ContractError::VaultHealthy\` if vault is above water.
- [ ] Oracle price used for collateral valuation with staleness check.
- [ ] Tests: liquidate undercollateralized vault (succeeds), liquidate healthy vault (panics).

## How to Attempt
1. **Branch**: \`git checkout -b feat/liquidation-health-factor\`
2. Modify \`src/liquidation/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/liquidation): enforce health factor before liquidation\`" \
  "enhancement,contracts,soroban,defi,security"

create_issue \
  "feat(contracts): add governance proposal cancellation by author" \
  "## Overview
Once submitted, a governance proposal cannot be cancelled even if the author realizes it contains an error. Authors need to cancel their own pending proposals.

## Acceptance Criteria
- [ ] \`cancel_proposal(proposal_id)\` callable only by the proposal author and only in \`Pending\` status.
- [ ] Cancelled proposals cannot be voted on or executed.
- [ ] Emits \`ProposalCancelled\` event.

## How to Attempt
1. **Branch**: \`git checkout -b feat/governance-proposal-cancellation\`
2. Modify \`src/governance/src/lib.rs\` or \`contracts/governance/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/governance): allow authors to cancel pending proposals\`" \
  "enhancement,contracts,soroban,governance"

create_issue \
  "feat(contracts): add multi-asset collateral support to liquidation engine" \
  "## Overview
\`src/liquidation\` only supports a single collateral token per vault. Real-world CDPs need multi-asset collateral baskets.

## Acceptance Criteria
- [ ] \`Vault\` struct extended to support \`collateral_tokens: Vec<(Address, u128)>\`.
- [ ] Collateral ratio calculated as sum of all collateral values in a common denomination.
- [ ] \`add_collateral(vault_id, token, amount)\` function added.
- [ ] Existing single-collateral tests still pass.

## How to Attempt
1. **Branch**: \`git checkout -b feat/liquidation-multi-asset-collateral\`
2. Modify \`src/liquidation/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/liquidation): add multi-asset collateral basket support\`" \
  "enhancement,contracts,soroban,defi"

create_issue \
  "feat(contracts): add event emission to all state-changing contract functions" \
  "## Overview
Several contract crates (\`src/token\`, \`src/staking\`, \`src/vesting\`) emit events inconsistently. A complete event log is required for the backend event indexer to track all state changes.

## Acceptance Criteria
- [ ] Audit all contract crates for missing events.
- [ ] Every state-changing function emits an event with relevant data.
- [ ] Event schemas documented in a \`EVENTS.md\` file per crate.
- [ ] Tests assert events are emitted by checking \`env.events()\`.

## How to Attempt
1. **Branch**: \`git checkout -b feat/contract-event-completeness\`
2. Audit and update each crate's \`lib.rs\`.
3. **Commit style**: \`feat(contracts): add complete event emission to all state-changing functions\`" \
  "enhancement,contracts,soroban,observability"

create_issue \
  "feat(contracts): add fee-on-transfer detection to AMM deposit" \
  "## Overview
The \`src/amm\` deposit function does not account for fee-on-transfer tokens, which send less than the approved amount. This can corrupt reserve accounting.

## Acceptance Criteria
- [ ] Deposit measures actual received amount by checking balance before and after transfer.
- [ ] Uses received amount (not input amount) for share minting.
- [ ] Test uses a mock fee-on-transfer token (1% fee) and verifies shares are minted correctly.

## How to Attempt
1. **Branch**: \`git checkout -b feat/amm-fee-on-transfer-detection\`
2. Modify \`src/amm/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/amm): detect and handle fee-on-transfer tokens in deposit\`" \
  "enhancement,contracts,soroban,security,defi"

create_issue \
  "feat(contracts): add registry access control for contract registration" \
  "## Overview
\`contracts/registry\` allows any caller to register a contract name. In production, registration must be restricted to authorized deployers.

## Acceptance Criteria
- [ ] \`authorized_registrars: Vec<Address>\` stored in instance storage.
- [ ] \`register_contract\` panics if caller is not in the authorized list or is not admin.
- [ ] \`add_registrar(address)\` and \`remove_registrar(address)\` admin functions.
- [ ] Test verifies unauthorized caller cannot register.

## How to Attempt
1. **Branch**: \`git checkout -b feat/registry-access-control\`
2. Modify \`contracts/registry/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/registry): restrict contract registration to authorized registrars\`" \
  "enhancement,contracts,soroban,security"

create_issue \
  "feat(contracts): add XLM wrapper unwrap burn mechanism" \
  "## Overview
\`contracts/xlm_wrapper\` allows wrapping XLM into WXLM but the unwrap (burn → release XLM) path is not implemented.

## Acceptance Criteria
- [ ] \`unwrap(amount)\` burns WXLM from caller's balance and transfers native XLM back.
- [ ] Total supply decremented on unwrap.
- [ ] Test covers wrap → unwrap round-trip with correct balances.

## How to Attempt
1. **Branch**: \`git checkout -b feat/xlm-wrapper-unwrap\`
2. Modify \`contracts/xlm_wrapper/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/xlm_wrapper): implement unwrap burn and XLM release\`" \
  "enhancement,contracts,soroban,defi"

create_issue \
  "feat(contracts): add revenue distributor sweep authorization" \
  "## Overview
\`contracts/revenue_distributor\` sweeps fees without checking that the caller is authorized. Any account could trigger an unintended fee distribution.

## Acceptance Criteria
- [ ] \`sweep()\` restricted to admin or addresses in a \`sweep_operators\` list.
- [ ] \`add_sweep_operator\` / \`remove_sweep_operator\` admin functions.
- [ ] Test: unauthorized caller cannot trigger sweep; authorized operator can.

## How to Attempt
1. **Branch**: \`git checkout -b feat/revenue-distributor-sweep-auth\`
2. Modify \`contracts/revenue_distributor/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/revenue_distributor): restrict fee sweep to authorized operators\`" \
  "enhancement,contracts,soroban,security"

create_issue \
  "feat(contracts): add fuzz tests for AMM swap invariant" \
  "## Overview
The AMM constant-product invariant (\`k = reserveA * reserveB\`) is only verified in happy-path tests. Fuzz testing is needed to catch edge cases in fee and rounding math.

## Acceptance Criteria
- [ ] Property-based fuzz test in \`src/amm/src/tests.rs\` using \`soroban-sdk\` test harness.
- [ ] Invariant: \`k_after >= k_before\` after any swap (fees can only increase k).
- [ ] Test runs 1 000+ randomized swap scenarios.
- [ ] No panics or invariant violations found.

## How to Attempt
1. **Branch**: \`git checkout -b test/amm-swap-fuzz\`
2. Add fuzz tests to \`src/amm/src/tests.rs\`.
3. **Commit style**: \`test(contracts/amm): add fuzz tests for constant-product invariant\`" \
  "testing,contracts,soroban,defi"

create_issue \
  "feat(contracts): add staking snapshot checkpoint gas benchmarks" \
  "## Overview
The staking epoch checkpoint pattern (\`src/staking\`) could be expensive for accounts with many epochs. Benchmark harnesses in \`src/benchmarks\` are needed.

## Acceptance Criteria
- [ ] Benchmark: \`stake_and_claim_n_epochs(n)\` for n = 1, 10, 100.
- [ ] Benchmark: \`snapshot_weight()\` with 1 000 stakers.
- [ ] Results documented in \`src/benchmarks/README.md\`.
- [ ] CI step records benchmark output for regression tracking.

## How to Attempt
1. **Branch**: \`git checkout -b bench/staking-snapshot-checkpoints\`
2. Add benchmarks to \`src/benchmarks/src/\`.
3. **Commit style**: \`bench(contracts/staking): add snapshot checkpoint gas benchmarks\`" \
  "testing,contracts,soroban,performance"

create_issue \
  "feat(contracts): implement concentrated liquidity tick initialization in swap contract" \
  "## Overview
\`contracts/swap\` stores tick math state but the tick initialization and price computation are stubs. The contract cannot route swaps without working tick math.

## Acceptance Criteria
- [ ] \`initialize_tick(tick_index, sqrt_price_x96)\` stores tick state in instance storage.
- [ ] \`compute_swap_step(sqrt_ratio_current, sqrt_ratio_target, liquidity, amount)\` returns output amount.
- [ ] Unit tests verify price computation against known Uniswap V3 reference values.

## How to Attempt
1. **Branch**: \`git checkout -b feat/swap-tick-math\`
2. Implement in \`contracts/swap/src/lib.rs\`.
3. **Commit style**: \`feat(contracts/swap): implement concentrated liquidity tick initialization and swap step\`" \
  "enhancement,contracts,soroban,defi"

# ─────────────────────────────────────────────
# CATEGORY 4: BUG FIXES (Issues 96-120)
# ─────────────────────────────────────────────

create_issue \
  "fix(backend): SEP-10 challenge expiry not validated on verification" \
  "## Bug
The SEP-10 challenge verification in \`auth.service.ts\` does not check that the challenge transaction's \`timeBounds\` have not expired. An attacker with a captured challenge can replay it after expiry.

## Steps to Reproduce
1. Request a SEP-10 challenge.
2. Wait for its \`timeBounds.maxTime\` to pass.
3. Submit the same signed challenge to \`/sep10/auth/token\`.
4. **Expected**: 401 Unauthorized. **Actual**: JWT issued.

## Fix
- [ ] After verifying the signature, check \`timeBounds.maxTime > Date.now() / 1000\`.
- [ ] Return HTTP 401 with \`{ error: 'challenge_expired' }\` if expired.
- [ ] Add unit test covering expired challenge rejection.

## How to Attempt
1. **Branch**: \`git checkout -b fix/sep10-challenge-expiry-validation\`
2. Modify \`backend/src/services/auth.service.ts\`.
3. **Commit style**: \`fix(backend): validate SEP-10 challenge timeBounds on verification\`" \
  "bug,backend,security,sep-10,critical"

create_issue \
  "fix(backend): recurring payment runs not retried on transient network errors" \
  "## Bug
\`recurring-payments.worker.ts\` catches all errors and marks runs as \`FAILED\` without checking whether the error is transient (e.g., network timeout). Network blips cause permanent payment failures.

## Steps to Reproduce
1. Configure a recurring payment.
2. Simulate a transient Stellar Horizon timeout.
3. Observe run marked \`FAILED\` with no retry.

## Fix
- [ ] Classify errors: transient (network, rate limit) vs permanent (insufficient balance, bad sequence).
- [ ] Transient errors should re-queue with exponential back-off up to \`MAX_RETRIES\`.
- [ ] Permanent errors mark run as \`FAILED\`.
- [ ] Unit test verifies retry on transient error and no-retry on permanent error.

## How to Attempt
1. **Branch**: \`git checkout -b fix/recurring-payment-transient-retry\`
2. Modify \`backend/src/workers/recurring-payments.worker.ts\`.
3. **Commit style**: \`fix(backend): retry recurring payments on transient network errors\`" \
  "bug,backend,payments,reliability"

create_issue \
  "fix(backend): SEP-38 quote price not recalculated on asset pair change" \
  "## Bug
When the source or destination asset is changed in an existing RFQ session, the cached quote price is returned for the previous pair without recalculation.

## Steps to Reproduce
1. Call \`POST /sep38/quote\` with USDC → XLM.
2. Call \`POST /sep38/quote\` with BTC → XLM.
3. **Expected**: New price for BTC → XLM. **Actual**: Returns cached USDC → XLM price.

## Fix
- [ ] Cache key must include both \`source_asset\` and \`destination_asset\`.
- [ ] Inspect \`sep38-quote-cache.service.ts\` cache key construction.
- [ ] Add regression test for asset pair cache key isolation.

## How to Attempt
1. **Branch**: \`git checkout -b fix/sep38-quote-cache-key\`
2. Modify \`backend/src/services/sep38-quote-cache.service.ts\`.
3. **Commit style**: \`fix(backend): include asset pair in SEP-38 quote cache key\`" \
  "bug,backend,sep-38"

create_issue \
  "fix(backend): batch payment progress metrics not reset between batches" \
  "## Bug
Prometheus counters for batch payments (\`batch_payments_total\`, \`batch_payments_failed_total\`) are not labelled per batch ID, so metrics from previous batches accumulate and give misleading current-batch values.

## Fix
- [ ] Add \`batch_id\` label to batch payment counters.
- [ ] Or use a gauge that resets per batch.
- [ ] Ensure metrics correctly reflect only the current batch in progress.

## How to Attempt
1. **Branch**: \`git checkout -b fix/batch-payment-metrics-labels\`
2. Modify \`backend/src/services/batch-payment.service.ts\` and \`metrics.service.ts\`.
3. **Commit style**: \`fix(backend): add batch_id label to batch payment Prometheus metrics\`" \
  "bug,backend,observability"

create_issue \
  "fix(backend): KYC document upload silently fails on S3 permission error" \
  "## Bug
When S3 credentials are misconfigured, \`upload-store.service.ts\` catches the AWS SDK error and returns a 200 OK with no document saved. Users believe the upload succeeded.

## Fix
- [ ] Propagate S3 errors up to the controller.
- [ ] Return HTTP 500 with \`{ error: 'storage_provider_error' }\` on storage failure.
- [ ] Add unit test simulating S3 permission error.

## How to Attempt
1. **Branch**: \`git checkout -b fix/kyc-upload-s3-error-propagation\`
2. Modify \`backend/src/services/upload-store.service.ts\`.
3. **Commit style**: \`fix(backend): propagate S3 errors instead of silently failing on KYC upload\`" \
  "bug,backend,kyc,reliability"

create_issue \
  "fix(backend): admin password reset token not invalidated after use" \
  "## Bug
\`admin-password-reset.service.ts\` creates a reset token but does not delete it from the DB after the password is successfully changed. The same token can be reused.

## Fix
- [ ] After successful password reset, delete the \`AdminPasswordResetToken\` record.
- [ ] Also delete all other unexpired tokens for that admin (password change invalidates all resets).
- [ ] Add regression test for token invalidation.

## How to Attempt
1. **Branch**: \`git checkout -b fix/admin-password-reset-token-invalidation\`
2. Modify \`backend/src/services/admin-password-reset.service.ts\`.
3. **Commit style**: \`fix(backend): invalidate admin password reset token after successful use\`" \
  "bug,backend,security,authentication"

create_issue \
  "fix(backend): circuit breaker does not restore service on Redis reconnect" \
  "## Bug
The Opossum circuit breaker for Redis (\`backend/src/resilience/\`) trips open when Redis is unavailable, but does not attempt to half-open / probe after Redis reconnects. The breaker stays open indefinitely.

## Fix
- [ ] Verify \`resetTimeout\` is correctly configured on the Redis circuit breaker.
- [ ] Test that the breaker transitions to half-open after \`resetTimeout\` and closes on successful probe.
- [ ] Add integration test simulating Redis failure and recovery.

## How to Attempt
1. **Branch**: \`git checkout -b fix/circuit-breaker-redis-recovery\`
2. Inspect \`backend/src/resilience/redis.proxy.ts\`.
3. **Commit style**: \`fix(backend): configure resetTimeout for Redis circuit breaker recovery\`" \
  "bug,backend,resilience,reliability"

create_issue \
  "fix(backend): sequence number service race condition on concurrent transactions" \
  "## Bug
\`sequence-number.service.ts\` fetches and increments the Stellar sequence number without a distributed lock. Concurrent requests fetch the same sequence number, causing \`tx_bad_seq\` errors.

## Fix
- [ ] Use a Redis distributed lock (e.g., Redlock) to serialize sequence number acquisition.
- [ ] Lock TTL: 5 000 ms with retry.
- [ ] If lock acquisition fails after retries, return 503 (service temporarily unavailable).
- [ ] Unit test simulates concurrent calls and verifies no duplicate sequences issued.

## How to Attempt
1. **Branch**: \`git checkout -b fix/sequence-number-race-condition\`
2. Modify \`backend/src/services/sequence-number.service.ts\`.
3. **Commit style**: \`fix(backend): add distributed lock to sequence number service\`" \
  "bug,backend,stellar,critical,concurrency"

create_issue \
  "fix(backend): fee report PDF generation fails when no transactions in period" \
  "## Bug
\`fee-report.service.ts\` generates a PDF but throws when the query returns an empty result set for a given period. The worker marks the job as failed.

## Steps to Reproduce
1. Trigger a fee report for a date range with no transactions.
2. Worker logs: \`TypeError: Cannot read properties of undefined (reading 'total')\`.

## Fix
- [ ] Guard all aggregation fields against empty result sets (default to 0).
- [ ] PDF should render \"No transactions in this period\" gracefully.
- [ ] Add unit test with empty dataset.

## How to Attempt
1. **Branch**: \`git checkout -b fix/fee-report-empty-period\`
2. Modify \`backend/src/services/fee-report.service.ts\`.
3. **Commit style**: \`fix(backend): handle empty transaction set in fee report PDF generation\`" \
  "bug,backend,reporting,reliability"

create_issue \
  "fix(backend): multisig transaction stuck in PENDING when signer count drops" \
  "## Bug
If a \`MultisigTransaction\` collects enough signatures but the required signer threshold is increased before execution, the transaction stays \`PENDING\` forever because execution is only attempted immediately after signature collection.

## Fix
- [ ] \`multisig.service.ts\` should re-evaluate threshold on every signature submission.
- [ ] Add a scheduled reconciliation that re-checks all \`PENDING\` multisig transactions.
- [ ] Unit test for threshold increase after signing.

## How to Attempt
1. **Branch**: \`git checkout -b fix/multisig-threshold-reconciliation\`
2. Modify \`backend/src/services/multisig.service.ts\`.
3. **Commit style**: \`fix(backend): re-evaluate multisig threshold on signature submission and via reconciliation\`" \
  "bug,backend,multisig,reliability"

create_issue \
  "fix(dashboard): SEP-24 modal closes unexpectedly on backdrop click during upload" \
  "## Bug
While a KYC document is uploading in the SEP-24 flow, clicking the modal backdrop dismisses the modal and silently cancels the upload. The user loses their upload progress.

## Steps to Reproduce
1. Open SEP-24 deposit flow.
2. Attach a large document in the KYC step.
3. While uploading, click anywhere outside the modal.
4. **Expected**: Upload continues. **Actual**: Modal closes, upload cancelled.

## Fix
- [ ] Disable backdrop close while any upload is in progress (\`uploading\` state).
- [ ] Show a confirmation dialog if user tries to close mid-upload.

## How to Attempt
1. **Branch**: \`git checkout -b fix/sep24-modal-backdrop-upload\`
2. Modify \`dashboard/src/components/SEP24Flow.tsx\` and \`Modal.tsx\`.
3. **Commit style**: \`fix(dashboard): prevent modal close during active document upload\`" \
  "bug,frontend,sep-24,ux"

create_issue \
  "fix(dashboard): notification preferences not saved when all toggles are off" \
  "## Bug
\`NotificationPreferences.tsx\` does not send a PATCH request when the user turns off all notification types. The server retains the old preferences.

## Steps to Reproduce
1. Enable all notification types and save.
2. Disable all notification types and click Save.
3. Refresh the page.
4. **Expected**: All notifications off. **Actual**: Previous preferences restored.

## Fix
- [ ] Always send the PATCH request on save, even if all values are \`false\`.
- [ ] Add a test for the all-off case.

## How to Attempt
1. **Branch**: \`git checkout -b fix/notification-preferences-all-off\`
2. Modify \`dashboard/src/components/NotificationPreferences.tsx\`.
3. **Commit style**: \`fix(dashboard): always persist notification preferences even when all are disabled\`" \
  "bug,frontend,notifications,ux,good first issue"

create_issue \
  "fix(dashboard): staking calculator shows NaN for zero staked amount" \
  "## Bug
Entering 0 in the \`StakingCalculator\` produces NaN in the reward output fields instead of 0.

## Steps to Reproduce
1. Open the staking calculator.
2. Enter 0 in the stake amount field.
3. **Expected**: All output fields show 0. **Actual**: Output fields show NaN.

## Fix
- [ ] Guard division and multiplication against zero-stake input.
- [ ] Add test for zero-stake input rendering.

## How to Attempt
1. **Branch**: \`git checkout -b fix/staking-calculator-zero-input\`
2. Modify \`dashboard/src/components/StakingCalculator.tsx\`.
3. **Commit style**: \`fix(dashboard): handle zero stake amount in staking calculator\`
4. This is a great first-time contributor issue!" \
  "bug,frontend,staking,ux,good first issue"

create_issue \
  "fix(dashboard): transaction exporter downloads empty CSV for filtered results" \
  "## Bug
\`TransactionExporter.tsx\` fetches all transactions for export but ignores active filters from the transaction history view. The exported CSV always contains the full unfiltered set.

## Fix
- [ ] Pass current filter parameters to the export API call.
- [ ] Add a test verifying filter params are included in the export request.

## How to Attempt
1. **Branch**: \`git checkout -b fix/transaction-exporter-filters\`
2. Modify \`dashboard/src/components/TransactionExporter.tsx\`.
3. **Commit style**: \`fix(dashboard): pass active filters to transaction CSV export\`" \
  "bug,frontend,reporting,ux"

create_issue \
  "fix(dashboard): wallet connect modal does not clear error on retry" \
  "## Bug
When a wallet connection fails, an error message is shown in \`WalletConnectModal\`. If the user tries to connect again without closing the modal, the previous error is still visible alongside the new attempt.

## Fix
- [ ] Clear error state when a new connection attempt starts.
- [ ] Add unit test verifying error cleared on retry.

## How to Attempt
1. **Branch**: \`git checkout -b fix/wallet-modal-error-clear\`
2. Modify \`dashboard/src/components/WalletConnectModal.tsx\`.
3. **Commit style**: \`fix(dashboard): clear wallet connection error on retry\`
4. Great first-time contributor issue!" \
  "bug,frontend,wallet,ux,good first issue"

create_issue \
  "fix(dashboard): event log viewer shows duplicate events on WebSocket reconnect" \
  "## Bug
\`EventLogViewer.tsx\` fetches historical events on mount and also listens to WebSocket events. On WebSocket reconnect, historical events are re-fetched and appended, creating duplicates.

## Fix
- [ ] Deduplicate events by event ID before rendering.
- [ ] On reconnect, only fetch events with sequence > last-seen sequence.
- [ ] Unit test verifies no duplicate IDs in rendered list.

## How to Attempt
1. **Branch**: \`git checkout -b fix/event-log-deduplication\`
2. Modify \`dashboard/src/components/EventLogViewer.tsx\`.
3. **Commit style**: \`fix(dashboard): deduplicate contract events on WebSocket reconnect\`" \
  "bug,frontend,real-time,ux"

create_issue \
  "fix(dashboard): price chart renders blank after asset switch" \
  "## Bug
Switching the selected asset in \`PriceChart\` (or \`MetricsChart\`) causes the chart to render blank until the page is refreshed. The data fetch for the new asset is not triggered.

## Steps to Reproduce
1. Open the price chart for USDC.
2. Switch asset to XLM.
3. **Expected**: Chart updates with XLM data. **Actual**: Chart renders blank.

## Fix
- [ ] Ensure the data-fetch \`useEffect\` includes the selected asset in its dependency array.
- [ ] Add a loading state during the fetch.

## How to Attempt
1. **Branch**: \`git checkout -b fix/price-chart-asset-switch\`
2. Modify \`dashboard/src/components/PriceChart.tsx\`.
3. **Commit style**: \`fix(dashboard): re-fetch price chart data on asset switch\`" \
  "bug,frontend,ux,good first issue"

create_issue \
  "fix(contracts): AMM remove_liquidity panics when user has zero shares" \
  "## Bug
Calling \`remove_liquidity\` on the \`src/amm\` contract with a zero share balance panics with an arithmetic underflow instead of returning a graceful error.

## Steps to Reproduce (in tests)
1. Call \`remove_liquidity(user_with_no_shares, 1)\`.
2. **Expected**: \`ContractError::InsufficientShares\`. **Actual**: Arithmetic panic.

## Fix
- [ ] Check share balance before attempting subtraction.
- [ ] Return \`ContractError::InsufficientShares\` if shares < amount.
- [ ] Add regression test for zero-share removal.

## How to Attempt
1. **Branch**: \`git checkout -b fix/amm-remove-liquidity-zero-shares\`
2. Modify \`src/amm/src/lib.rs\`.
3. **Commit style**: \`fix(contracts/amm): return error instead of panic on zero-share removal\`" \
  "bug,contracts,soroban,defi"

create_issue \
  "fix(contracts): governance voting credits not decremented after vote" \
  "## Bug
After a user votes on a governance proposal, their \`VotingCredits\` balance in \`src/governance\` is not decremented. Users can vote on the same proposal multiple times by calling \`vote\` repeatedly.

## Fix
- [ ] Decrement \`VotingCredits\` by the weight used after recording the vote.
- [ ] Check that \`UserVotes\` record for \`(proposal_id, user)\` does not already exist before accepting vote.
- [ ] Add regression test for double-vote attempt.

## How to Attempt
1. **Branch**: \`git checkout -b fix/governance-voting-credits-deduction\`
2. Modify \`src/governance/src/lib.rs\`.
3. **Commit style**: \`fix(contracts/governance): decrement voting credits and prevent double-voting\`" \
  "bug,contracts,soroban,governance,security,critical"

create_issue \
  "fix(contracts): staking unlock date calculated from current ledger instead of stake time" \
  "## Bug
The staking contract calculates the lock unlock date using \`env.ledger().sequence()\` at the time of the check rather than at the time of the stake. Users who stake before a lock period change get the wrong unlock date.

## Fix
- [ ] Store \`stake_ledger\` in the \`Stake\` struct at stake time.
- [ ] Unlock check: \`current_ledger - stake_ledger >= lock_tier_ledgers\`.
- [ ] Migration: existing stakes get \`stake_ledger = current_ledger\` (conservative).

## How to Attempt
1. **Branch**: \`git checkout -b fix/staking-unlock-date-from-stake-time\`
2. Modify \`src/staking/src/lib.rs\`.
3. **Commit style**: \`fix(contracts/staking): record stake_ledger at stake time for correct unlock calculation\`" \
  "bug,contracts,soroban,staking,critical"

create_issue \
  "fix(contracts): flash loan balance check uses pre-loan balance as reference" \
  "## Bug
\`src/flash_loan\`'s post-loan balance check compares the contract's balance after the loan to the balance before the loan was issued, instead of to \`balance_before + fee\`. Loans can be taken without repayment if the contract was pre-funded.

## Fix
- [ ] Post-loan check: \`balance_after >= balance_before_loan + fee\`.
- [ ] \`balance_before_loan\` captured immediately before the transfer, not from storage.
- [ ] Add test proving underpaid loan is rejected.

## How to Attempt
1. **Branch**: \`git checkout -b fix/flash-loan-balance-check\`
2. Modify \`src/flash_loan/src/lib.rs\`.
3. **Commit style**: \`fix(contracts/flash_loan): fix post-loan balance check to require fee repayment\`" \
  "bug,contracts,soroban,security,critical"

create_issue \
  "fix(infra): docker-compose.yml missing Redis password configuration" \
  "## Bug
The root \`docker-compose.yml\` starts Redis without a password (\`requirepass\`). The backend \`REDIS_URL\` in \`.env.example\` also omits credentials. Production-like local stacks are insecure.

## Fix
- [ ] Add \`command: redis-server --requirepass \${REDIS_PASSWORD}\` to Redis service.
- [ ] Update \`REDIS_URL\` in \`.env.example\` to include \`:\${REDIS_PASSWORD}@\`.
- [ ] Document in README that \`REDIS_PASSWORD\` must be set.

## How to Attempt
1. **Branch**: \`git checkout -b fix/docker-redis-password\`
2. Modify \`docker-compose.yml\` and \`backend/.env.example\`.
3. **Commit style**: \`fix(infra): require Redis password in docker-compose and env example\`" \
  "bug,infrastructure,security,good first issue"

create_issue \
  "fix(backend): API key service does not validate key format on creation" \
  "## Bug
\`api-key.service.ts\` generates and stores API keys without validating that the generated key matches the expected format. If the entropy source changes, malformed keys can be stored.

## Fix
- [ ] Validate generated key against format regex before storing.
- [ ] Add test asserting generated key format (\`^ap_[a-zA-Z0-9]{32}\$\` or similar).
- [ ] Return 500 if internal key generation produces invalid format.

## How to Attempt
1. **Branch**: \`git checkout -b fix/api-key-format-validation\`
2. Modify \`backend/src/services/api-key.service.ts\`.
3. **Commit style**: \`fix(backend): validate API key format before storage\`" \
  "bug,backend,security,good first issue"

echo ""
echo "🎉 All issues submitted!"
