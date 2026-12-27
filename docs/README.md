# Project Documentation

This directory contains operational, security, deployment, and quality documentation for AnchorPoint.

## Architectural Decisions

- Production deployment guidance is kept separate from testnet architecture notes so operators do not mistake testnet defaults for production controls.
- The production runbook is grounded in the AWS KMS, RDS, Prisma, Stellar, and Prometheus configuration already present in the repository.
- Secrets are described by name, ownership, and injection path only. Secret values remain outside source control and documentation.

## Files

- [`CONTRACT_EMERGENCY_PAUSE_RUNBOOK.md`](./CONTRACT_EMERGENCY_PAUSE_RUNBOOK.md) documents emergency pause, monitoring, escalation, and recovery procedures for Soroban contracts.
- [`RELEASING.md`](./RELEASING.md) documents semantic versioning, changelog automation, release permissions, and the maintainer checklist.
- [`ENVIRONMENT_MATRIX.md`](./ENVIRONMENT_MATRIX.md) is the generated environment configuration matrix covering backend, dashboard, contracts/deployment, and Docker Compose variables for development, staging, and production, including `.env.example` parity checks.
- [`PRODUCTION_READINESS.md`](./PRODUCTION_READINESS.md) contains the production launch checklist, environment contract, security gates, monitoring setup, and incident response procedures.
- [`PRODUCTION_DEPLOYMENT_RUNBOOK.md`](./PRODUCTION_DEPLOYMENT_RUNBOOK.md) provides the step-by-step production deployment and rollback guide, including prerequisites, migrations, health checks, smoke tests, and Docker/Kubernetes/Terraform notes.
- [`SLO.md`](./SLO.md) defines production service level objectives (availability, latency, transaction success, queue lag) and maps alerts to those SLOs.
- [`INCIDENT_RESPONSE_RUNBOOK.md`](./INCIDENT_RESPONSE_RUNBOOK.md) documents severity levels, escalation paths, and communication procedures for production incidents.
- [`TESTNET_DEPLOYMENT_ARCHITECTURE.md`](./TESTNET_DEPLOYMENT_ARCHITECTURE.md) describes the existing testnet service topology and request flow.
- [`security-audit.md`](./security-audit.md) documents the contract security audit process.
- [`TRACING_README.md`](./TRACING_README.md) documents tracing configuration and validation.
- [`HORIZON_RPC_FAILOVER.md`](./HORIZON_RPC_FAILOVER.md) documents Horizon/Soroban endpoint health tracking, standby routing and failover metrics.
- [`SSE_WEBSOCKET_CLEANUP.md`](./SSE_WEBSOCKET_CLEANUP.md) documents SSE/Socket.IO disconnect cleanup and connection gauges.
- [`DATABASE_POOL_RECOVERY.md`](./DATABASE_POOL_RECOVERY.md) documents Prisma keepalive settings, health probes, and automatic reconnects.
- [`storage-ttl.md`](./storage-ttl.md) documents the contract storage TTL policy, which entries are extended where, and operational guidance.

## Key Management

- [`KEY_MANAGEMENT.md`](./KEY_MANAGEMENT.md) documents Stellar key types (signing, distribution, admin, contract admin), storage, access controls, and rotation procedures.
- [`KEY_ROTATION_DRILLS.md`](./KEY_ROTATION_DRILLS.md) provides the rotation drill checklist and references to the rotation scripts.

## Logic Tracking

To find the production launch sequence visit [PRODUCTION_READINESS.md](./PRODUCTION_READINESS.md).

To find the contract security audit process visit [security-audit.md](./security-audit.md).

To find production SLO targets and alert mappings visit [SLO.md](./SLO.md).

To find incident severity levels, escalation, and communications visit [INCIDENT_RESPONSE_RUNBOOK.md](./INCIDENT_RESPONSE_RUNBOOK.md).

To find Stellar key storage, access, and rotation guidance visit [KEY_MANAGEMENT.md](./KEY_MANAGEMENT.md) and [KEY_ROTATION_DRILLS.md](./KEY_ROTATION_DRILLS.md).

## Component and Connection References

The AWS KMS connection can be found in [infra/terraform/kms/main.tf](../infra/terraform/kms/main.tf).

The PostgreSQL connection can be found in [infra/terraform/rds/main.tf](../infra/terraform/rds/main.tf).

The monitoring connection can be found in [infra/monitoring/README.md](../infra/monitoring/README.md).
