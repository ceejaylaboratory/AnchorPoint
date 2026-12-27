import { Injectable } from '@nestjs/common';
import { QueryRunner } from 'typeorm';
import { OutboxEvent } from './outbox-event.entity';

export interface EnqueueOutboxInput {
  eventType: string;
  aggregateId: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  maxAttempts?: number;
}

@Injectable()
export class OutboxService {
  async enqueueInTransaction(
    queryRunner: QueryRunner,
    input: EnqueueOutboxInput,
  ): Promise<OutboxEvent> {
    const repo = queryRunner.manager.getRepository(OutboxEvent);
    const event = repo.create({
      eventType: input.eventType,
      aggregateId: input.aggregateId,
      idempotencyKey: input.idempotencyKey,
      payload: input.payload,
      status: 'pending',
      attempts: 0,
      maxAttempts: input.maxAttempts ?? 6,
      nextAttemptAt: new Date(),
    });
    return repo.save(event);
  }
}