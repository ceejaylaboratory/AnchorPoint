import cron, { ScheduledTask } from 'node-cron';
import { runPiiRetentionWorkflow } from '../services/data-retention.service';
import logger from '../utils/logger';

/**
 * Daily job that executes the idempotent PII retention and deletion workflow
 * once records are past their configured retention periods (#1197, #1756).
 */
export class DataRetentionScheduler {
  private task: ScheduledTask | null = null;

  start(): void {
    this.task = cron.schedule('0 3 * * *', async () => {
      try {
        const summary = await runPiiRetentionWorkflow();
        if (summary.kycPurged > 0 || summary.documentsPurged > 0 || summary.txAnonymized > 0) {
          logger.info('Data retention workflow purged expired PII', summary);
        }
      } catch (error) {
        logger.error('Failed to run data retention purge task', {
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    });

    logger.info('Data retention purge scheduler started (running daily at 03:00)');
  }

  stop(): void {
    if (this.task) {
      this.task.stop();
      this.task = null;
    }
    logger.info('Data retention purge scheduler stopped');
  }
}

export const dataRetentionScheduler = new DataRetentionScheduler();
