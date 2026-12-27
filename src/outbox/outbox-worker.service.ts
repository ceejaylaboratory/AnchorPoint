import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { OutboxEvent } from './outbox-event.entity';

export interface OutboxDispatcher {
  dispatch(event: OutboxEvent): Promise<void>;
}

@Injectable()
export class OutboxWorkerService {
  private readonly logger = new Logger(OutboxWorkerService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly dispatcher: OutboxDispatcher,
    private readonly workerId = `outbox-${process.pid}`,
    private readonly batchSize = 25,
    private readonly baseBackoffMs = 1_000,
    private readonly maxBackoffMs = 60_000,
  ) {}

  async runOnce(now = new Date()): Promise<number> {
    const claimed = await this.claimBatch(now);
    for (const event of claimed) {
      await this.processEvent(event, now);
    }
    return claimed.length;
  }

  private async claimBatch(now: Date): Promise<OutboxEvent[]> {
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const rows = await runner.manager
        .createQueryBuilder(OutboxEvent, 'e')
        .setLock('pessimistic_write_or_fail')
        .where('e.status = :status', { status: 'pending' })
        .andWhere('e.next_attempt_at <= :now', { now })
        .orderBy('e.created_at', 'ASC')
        .limit(this.batchSize)
        .getMany();

      // Raw SKIP LOCKED query in Postgres prevents multi-worker stalls.
      const locked = await runner.manager.query<OutboxEvent[]>(
        `
        WITH candidate AS (
          SELECT id
          FROM outbox_events
          WHERE status = 'pending'
            AND next_attempt_at <= $1
          ORDER BY created_at ASC
          LIMIT $2
          FOR UPDATE SKIP LOCKED
        )
        UPDATE outbox_events o
        SET status = 'processing',
            locked_by = $3,
            locked_at = $1,
            updated_at = $1
        FROM candidate
        WHERE o.id = candidate.id
        RETURNING o.*
        `,
        [now, this.batchSize, this.workerId],
      );
      void rows;

      await runner.commitTransaction();
      return locked;
    } catch (err) {
      await runner.rollbackTransaction();
      throw err;
    } finally {
      await runner.release();
    }
  }

  private async processEvent(event: OutboxEvent, now: Date): Promise<void> {
    try {
      await this.dispatcher.dispatch(event);
      await this.dataSource.getRepository(OutboxEvent).update(
        { id: event.id },
        {
          status: 'processed',
          processedAt: new Date(),
          lockedBy: null,
          lockedAt: null,
          lastError: null,
        },
      );
    } catch (err) {
      const nextAttempts = event.attempts + 1;
      const message = err instanceof Error ? err.message : String(err);

      if (nextAttempts >= event.maxAttempts) {
        this.logger.error(`Outbox event ${event.id} moved to dead_letter: ${message}`);
        await this.dataSource.getRepository(OutboxEvent).update(
          { id: event.id },
          {
            status: 'dead_letter',
            attempts: nextAttempts,
            lockedBy: null,
            lockedAt: null,
            lastError: message.slice(0, 2000),
          },
        );
        return;
      }

      const expDelay = Math.min(
        this.maxBackoffMs,
        this.baseBackoffMs * 2 ** (nextAttempts - 1),
      );
      const nextAttemptAt = new Date(now.getTime() + expDelay);

      this.logger.warn(
        `Outbox event ${event.id} attempt ${nextAttempts} failed; retry at ${nextAttemptAt.toISOString()}`,
      );
      await this.dataSource.getRepository(OutboxEvent).update(
        { id: event.id },
        {
          status: 'pending',
          attempts: nextAttempts,
          nextAttemptAt,
          lockedBy: null,
          lockedAt: null,
          lastError: message.slice(0, 2000),
        },
      );
    }
  }
}