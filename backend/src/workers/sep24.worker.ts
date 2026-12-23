import cron from 'node-cron';
import logger from '../utils/logger';
import prisma from '../lib/prisma';
import { AppError } from '../api/middleware/error.middleware';
import { Sep24Service } from '../services/sep24.service';
import { transitionSep24Transaction } from '../services/sep24-transaction.service';
import { config } from '../config/env';

export class Sep24Worker {
  /**
   * Process a specific SEP-24 transaction with a created claimable balance
   */
  async processDepositClaimable(
    transactionId: string,
    claimableBalanceId: string,
    callbackUrl?: string
  ): Promise<boolean> {
    try {
      logger.info('Processing SEP-24 claimable balance for transaction', {
        transactionId,
        claimableBalanceId,
      });

      try {
        await transitionSep24Transaction(transactionId, 'pending_external', { claimableBalanceId });
      } catch (dbErr) {
        if (dbErr instanceof AppError) {
          // Finished or conflicting: announcing a claimable balance would be wrong.
          return false;
        }
        logger.warn('Database transaction update skipped or failed in worker', {
          transactionId,
          error: dbErr instanceof Error ? dbErr.message : String(dbErr),
        });
      }

      // Dispatch sep24.transaction.claimable webhook
      const delivery = await Sep24Service.notifyClaimableBalance(
        transactionId,
        claimableBalanceId,
        callbackUrl
      );

      logger.info('Dispatched claimable balance notification', {
        transactionId,
        claimableBalanceId,
        delivered: delivery.delivered,
        attempts: delivery.attempts,
      });

      return delivery.delivered;
    } catch (error) {
      logger.error('Error processing SEP-24 claimable deposit in worker', {
        transactionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /**
   * Periodic check for deposits pending external redemption
   */
  async processPendingClaimableDeposits(): Promise<number> {
    try {
      // Find deposits that are pending external redemption or claimable
      const pendingDeposits = await prisma.transaction.findMany({
        where: {
          type: 'DEPOSIT',
          status: 'PENDING_EXTERNAL',
        },
        take: 20,
      });

      let processedCount = 0;
      for (const tx of pendingDeposits) {
        const stored = await Sep24Service.getCallback(tx.id);
        if (stored?.callbackUrl && stored?.claimableBalanceId) {
          await Sep24Service.notifyClaimableBalance(
            tx.id,
            stored.claimableBalanceId,
            stored.callbackUrl
          );
          processedCount++;
        }
      }

      return processedCount;
    } catch (error) {
      logger.error('Failed to process pending claimable deposits', error);
      return 0;
    }
  }
}

export const sep24Worker = new Sep24Worker();

export function startSep24Worker(): void {
  const cronSchedule = process.env.SEP24_WORKER_CRON || '*/1 * * * *';
  const validSchedule = cron.validate(cronSchedule) ? cronSchedule : '*/1 * * * *';

  cron.schedule(validSchedule, () => {
    sep24Worker
      .processPendingClaimableDeposits()
      .then((count) => {
        if (count > 0) {
          logger.info(`Processed ${count} SEP-24 claimable transactions`);
        }
      })
      .catch((err) => logger.error(`SEP-24 worker tick failed: ${(err as Error).message}`));
  });

  logger.info('🚀 SEP-24 claimable balance worker started');
  logger.info(`   Cron: ${validSchedule}`);
}

if (require.main === module) {
  startSep24Worker();
}
