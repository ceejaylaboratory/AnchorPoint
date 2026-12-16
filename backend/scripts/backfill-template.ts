/**
 * Backfill script template (issue #1840).
 *
 * Use this template for any data backfill that accompanies an additive schema
 * migration. The goal is a script that is safe to run in production, safe to
 * interrupt, and safe to re-run.
 *
 * Usage:
 *   # Dry run (default): logs what would change, writes nothing.
 *   npx ts-node backend/scripts/backfill-template.ts --dry-run
 *
 *   # Real run, bounded to a batch size and a max number of records.
 *   npx ts-node backend/scripts/backfill-template.ts --batch-size=500 --limit=10000
 *
 *   # Resume after an interruption (cursor is persisted per run id).
 *   npx ts-node backend/scripts/backfill-template.ts --run-id=2024-06-01-user-normalize
 *
 *   # Re-run the same job idempotently (already-processed rows are skipped).
 *   npx ts-node backend/scripts/backfill-template.ts --run-id=2024-06-01-user-normalize
 *
 * Flags:
 *   --dry-run            Do not write to the database. Default: true unless
 *                        --apply is passed.
 *   --apply              Actually perform writes.
 *   --batch-size=<n>     Records fetched per batch. Default: 500.
 *   --limit=<n>          Stop after processing n records. Default: unlimited.
 *   --run-id=<id>        Stable identifier for this backfill. Used for
 *                        idempotency keys and cursor persistence. Default:
 *                        derived from the script name.
 *   --sleep-ms=<n>       Pause between batches to reduce DB load. Default: 50.
 *
 * Safety checklist (see docs/migrations/README.md):
 *   1. The migration that adds the target column/table must be additive and
 *      already deployed before this script runs.
 *   2. The backfill must be idempotent: re-running it must not double-apply.
 *   3. The backfill must not block reads/writes: use small batches and a
 *      cursor, never a single large UPDATE.
 *   4. The backfill must be resumable: persist the cursor after each batch.
 *   5. Contract changes (dropping old columns, tightening constraints) happen
 *      in a later, separate migration after the backfill is verified.
 */

import { randomUUID } from 'crypto';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

interface BackfillConfig {
  dryRun: boolean;
  batchSize: number;
  limit: number | null;
  runId: string;
  sleepMs: number;
}

function parseArgs(argv: string[]): BackfillConfig {
  const flags = new Map<string, string | true>();

  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const [key, value] = arg.slice(2).split('=');
    flags.set(key, value === undefined ? true : value);
  }

  const dryRun = flags.has('apply') ? false : true;
  const batchSize = Number(flags.get('batch-size') ?? 500);
  const limitRaw = flags.get('limit');
  const limit = limitRaw === undefined ? null : Number(limitRaw);
  const runId = String(flags.get('run-id') ?? 'backfill-template');
  const sleepMs = Number(flags.get('sleep-ms') ?? 50);

  if (!Number.isFinite(batchSize) || batchSize <= 0) {
    throw new Error(`Invalid --batch-size: ${flags.get('batch-size')}`);
  }
  if (limit !== null && (!Number.isFinite(limit) || limit <= 0)) {
    throw new Error(`Invalid --limit: ${limitRaw}`);
  }
  if (!Number.isFinite(sleepMs) || sleepMs < 0) {
    throw new Error(`Invalid --sleep-ms: ${flags.get('sleep-ms')}`);
  }

  return { dryRun, batchSize, limit, runId, sleepMs };
}

// ---------------------------------------------------------------------------
// Placeholder data access layer
// ---------------------------------------------------------------------------
//
// Replace these stubs with your real database client (Prisma, Knex, pg, etc.).
// The contract is intentionally small so the batching/idempotency logic below
// stays unchanged across backfills.

interface BackfillRow {
  /** Stable, monotonically increasing cursor value (e.g. primary key). */
  id: string;
  /** Arbitrary payload needed to compute the new value. */
  [key: string]: unknown;
}

interface BackfillStore {
  /**
   * Fetch the next batch of rows that still need backfilling.
   *
   * MUST:
   *   - Order by the cursor column ascending.
   *   - Filter `id > cursor` when a cursor is provided.
   *   - Exclude rows already processed for this run id (idempotency).
   *   - Return at most `batchSize` rows.
   */
  fetchBatch(params: {
    cursor: string | null;
    batchSize: number;
    runId: string;
  }): Promise<BackfillRow[]>;

  /**
   * Apply the backfill to a single row.
   *
   * MUST be idempotent: applying the same transformation twice must produce
   * the same result. Prefer a conditional update (e.g. `WHERE new_col IS NULL`)
   * or an upsert keyed by the idempotency key.
   */
  applyRow(params: {
    row: BackfillRow;
    runId: string;
    idempotencyKey: string;
  }): Promise<void>;

  /** Persist the cursor so an interrupted run can resume. */
  saveCursor(params: { runId: string; cursor: string }): Promise<void>;

  /** Load a previously persisted cursor, if any. */
  loadCursor(params: { runId: string }): Promise<string | null>;
}

/**
 * Example placeholder implementation.
 *
 * Replace the bodies with real queries. The example below shows the shape of
 * the SQL you would write:
 *
 *   -- fetchBatch
 *   SELECT id, email, display_name
 *   FROM users
 *   WHERE id > $1
 *     AND normalized_email IS NULL          -- idempotency guard
 *   ORDER BY id ASC
 *   LIMIT $2;
 *
 *   -- applyRow (idempotent conditional update)
 *   UPDATE users
 *   SET normalized_email = $1
 *   WHERE id = $2
 *     AND normalized_email IS NULL;
 */
const store: BackfillStore = {
  async fetchBatch({ cursor, batchSize }) {
    // TODO: replace with real query.
    void cursor;
    void batchSize;
    return [];
  },

  async applyRow({ row, idempotencyKey }) {
    // TODO: replace with real idempotent write.
    void row;
    void idempotencyKey;
  },

  async saveCursor({ runId, cursor }) {
    // TODO: persist cursor (e.g. backfill_progress table).
    void runId;
    void cursor;
  },

  async loadCursor({ runId }) {
    // TODO: load persisted cursor.
    void runId;
    return null;
  },
};

// ---------------------------------------------------------------------------
// Backfill logic
// ---------------------------------------------------------------------------

/**
 * Compute the idempotency key for a row.
 *
 * The key must be stable across runs for the same row and run id. A common
 * choice is `${runId}:${row.id}`. If the transformation depends on input
 * values, include a hash of those values so a changed input is re-processed.
 */
function idempotencyKeyFor(runId: string, row: BackfillRow): string {
  return `${runId}:${row.id}`;
}

/**
 * Placeholder transformation.
 *
 * Replace with the actual backfill logic. It must be pure and idempotent:
 * given the same row, it must always produce the same output.
 */
function transformRow(row: BackfillRow): Record<string, unknown> {
  // TODO: implement the backfill transformation.
  return { id: row.id };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runBackfill(config: BackfillConfig): Promise<void> {
  const startedAt = Date.now();
  let cursor = await store.loadCursor({ runId: config.runId });
  let processed = 0;
  let batches = 0;

  console.log(
    `[backfill] runId=${config.runId} dryRun=${config.dryRun} ` +
      `batchSize=${config.batchSize} limit=${config.limit ?? 'none'} ` +
      `startCursor=${cursor ?? 'null'}`,
  );

  while (true) {
    if (config.limit !== null && processed >= config.limit) {
      console.log(`[backfill] reached limit=${config.limit}, stopping`);
      break;
    }

    const remaining =
      config.limit === null ? config.batchSize : Math.min(config.batchSize, config.limit - processed);

    const batch = await store.fetchBatch({
      cursor,
      batchSize: remaining,
      runId: config.runId,
    });

    if (batch.length === 0) {
      console.log('[backfill] no more rows to process');
      break;
    }

    for (const row of batch) {
      const key = idempotencyKeyFor(config.runId, row);
      const next = transformRow(row);

      if (config.dryRun) {
        console.log(`[backfill][dry-run] would update id=${row.id} key=${key} -> ${JSON.stringify(next)}`);
      } else {
        await store.applyRow({ row, runId: config.runId, idempotencyKey: key });
      }

      processed += 1;
      cursor = row.id;
    }

    batches += 1;

    if (!config.dryRun) {
      await store.saveCursor({ runId: config.runId, cursor: cursor as string });
    }

    const elapsedMs = Date.now() - startedAt;
    console.log(
      `[backfill] batch=${batches} processed=${processed} ` +
        `cursor=${cursor} elapsedMs=${elapsedMs}`,
    );

    if (config.sleepMs > 0) {
      await sleep(config.sleepMs);
    }
  }

  const elapsedMs = Date.now() - startedAt;
  console.log(
    `[backfill] done runId=${config.runId} dryRun=${config.dryRun} ` +
      `processed=${processed} batches=${batches} elapsedMs=${elapsedMs}`,
  );
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const config = parseArgs(process.argv.slice(2));
  await runBackfill(config);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[backfill] failed:', err);
    process.exitCode = 1;
  });
}

export { parseArgs, runBackfill, idempotencyKeyFor, transformRow };
export type { BackfillConfig, BackfillRow, BackfillStore };