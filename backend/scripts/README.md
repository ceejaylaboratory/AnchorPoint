# Database Migration Scripts

This directory contains tools for managing and validating Prisma database migrations.

## Scripts

### 1. migration-integrity-checker.ts

Comprehensive tool for validating migrations during CI/CD pipeline.

**Usage:**
```bash
npm run migrate:check
# or
npx ts-node scripts/migration-integrity-checker.ts
```

**Features:**
- Detects destructive changes (DROP TABLE, DROP COLUMN, DELETE)
- Checks for schema drift
- Validates migration file integrity
- Simulates rollback scenarios
- Identifies pending migrations

**Exit Codes:**
- `0`: All checks passed
- `1`: Errors detected (blocks deployment)

### 2. generate-rollback.ts

Generates rollback scripts for Prisma migrations.

**Usage:**
```bash
# Generate rollback for latest migration
npm run migrate:rollback

# Generate rollback for specific migration
npx ts-node scripts/generate-rollback.ts 20260324124550_init
```

**Output:**
Creates a `rollback.sql` file in the migration directory with:
- Reverse operations for each migration step
- Confidence levels (high/medium/low)
- Manual intervention notes where needed

### 3. verify-db-restore.js

Verifies that the SQLite database can be backed up and restored without mutating the source database.

**Usage:**
```bash
npm run db:restore:verify

# Verify a specific database file
npm run db:restore:verify -- --source ./prisma/dev.db

# Keep backup and restore probe files in a known directory
npm run db:restore:verify -- --source ./prisma/dev.db --backup-dir ./tmp/dr-restore
```

**Features:**
- Runs `PRAGMA quick_check` on the source, backup, and restored probe.
- Creates a SQLite backup with the online backup command.
- Restores into an isolated probe database.
- Compares user table names and row counts.
- Avoids printing row-level data or secrets.

**Confidence Levels:**
- **High**: Automatic rollback possible (e.g., DROP TABLE for CREATE TABLE)
- **Medium**: Rollback possible with review (e.g., recreate index)
- **Low**: Manual intervention required (e.g., restore deleted data)

## Quick Start

### Running Checks Locally

```bash
cd backend

# Verify database backup/restore readiness
npm run db:restore:verify

# Check migration integrity
npm run migrate:check

# Check migration status
npm run migrate:status

# Generate rollback script
npm run migrate:rollback
```

### Safe Migration Workflow

```bash
# 1. Create migration
npm run migrate:dev -- --name add_new_feature

# 2. Check integrity
npm run migrate:check

# 3. Generate rollback
npm run migrate:rollback

# 4. Review generated files
cat prisma/migrations/[latest]/rollback.sql

# 5. Deploy safely
npm run migrate:safe
```

## CI/CD Integration

The migration integrity checker runs automatically in GitHub Actions:

- On pull requests affecting `backend/prisma/**`
- On pushes to `main` or `staging` branches

See `.github/workflows/migration-integrity.yml` for configuration.

## Common Issues

### "Pending migrations detected"

**Solution:**
```bash
npx prisma migrate deploy
```

### "Schema drift detected"

**Solution:**
```bash
# Pull changes from database
npx prisma db pull

# Or create new migration
npm run migrate:dev
```

### "DROP TABLE detected"

**Solution:**
1. Verify this is intentional
2. Create backup: `npm run db:backup`
3. Document in PR
4. Proceed with caution

## Migration & Backfill Playbook

Production schema evolution follows an **expand → migrate → contract** pattern so that every deploy is safe to roll back and safe to run twice.

### 1. Expand (additive-only)

- Only **additive** changes are allowed in the expand phase: new nullable columns, new tables, new indexes (created concurrently where supported), new enum values.
- Never rename or drop a column/table in the same release that introduces its replacement.
- New columns must be nullable or have a default so existing rows remain valid.
- Deploy the schema change first, then deploy application code that can write to **both** the old and new shape.

### 2. Migrate (backfill)

- Backfills run as **separate, resumable jobs** — never inside a migration transaction.
- Use the template at [`backfill-template.ts`](./backfill-template.ts) as the starting point for every backfill script.
- Backfills must be **idempotent**: re-running the job must not duplicate or corrupt data. Guard writes with a predicate on the target column (e.g. `WHERE new_column IS NULL`) or an upsert keyed on a stable identifier.
- Process rows in **bounded batches** (default 500–1000) with a stable ordering key and a cursor/`id > lastId` loop so the job can be interrupted and resumed.
- Log progress (batch number, rows processed, elapsed time) and support `--dry-run` and `--batch-size` flags.
- Backfills must be safe to run while the application is live; avoid long-held locks and full-table rewrites.

### 3. Contract (cleanup)

- Only after the backfill has completed and been verified in production may a follow-up release:
  - make the new column `NOT NULL` (after a default/backfill),
  - drop the old column/table,
  - remove dual-write code paths.
- Contract changes are destructive and require an explicit rollback plan (see `generate-rollback.ts`).

### 4. Versioned API contracts

- API changes follow the same expand/contract rhythm: add the new field/endpoint alongside the old one, keep both until all clients migrate, then deprecate and remove.
- Version breaking changes (e.g. `/v2/...`) rather than mutating an existing contract in place.
- Document deprecation windows in the PR description and changelog.

### 5. Rollback expectations

- **Expand** steps are trivially reversible (drop the added column/table).
- **Backfill** jobs are reversible by re-running with the inverse mapping, or by leaving the old column authoritative until contract.
- **Contract** steps are not automatically reversible — restore from backup (`npm run db:backup`) and document manual steps in the migration's `rollback.sql`.
- Every migration PR must state its rollback strategy.

### 6. CI safety checks

`npm run migrate:check` (see `migration-integrity-checker.ts`) runs in CI and enforces the basics:

- flags destructive operations (`DROP TABLE`, `DROP COLUMN`, `DELETE`) for review,
- detects schema drift and pending migrations,
- validates migration file integrity and rollback script presence,
- fails the build on errors so unsafe migrations cannot merge.

Backfill scripts should be reviewed against this playbook in the same PR; CI verifies the schema side, reviewers verify idempotency and batching.

## Best Practices

1. **Always run integrity checks** before deploying migrations
2. **Generate rollback scripts** for all migrations
3. **Test on staging** before production
4. **Backup database** before destructive changes
5. **Document breaking changes** in migration comments
6. **Split expand and contract** into separate releases
7. **Make backfills idempotent and batched** using `backfill-template.ts`

## Testing

Run tests for the migration checker:

```bash
npm test scripts/migration-integrity-checker.test.ts
```

## Documentation

For detailed documentation, see:
- [Migration Integrity Guide](../docs/MIGRATION_INTEGRITY.md)
- [Prisma Migration Docs](https://www.prisma.io/docs/concepts/components/prisma-migrate)

## Support

For issues or questions:
1. Check the documentation
2. Review migration logs
3. Create an issue in the repository
