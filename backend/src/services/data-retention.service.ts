import prisma from '../lib/prisma';
import { storageProvider } from './storage-provider.service';
import logger from '../utils/logger';
import { adminAuditService, systemActor } from './admin-audit.service';

/** Legal retention period for soft-deleted customer records before permanent purge (#1197). */
export const KYC_RETENTION_YEARS = 7;

/** Env-driven retention periods (in days) for PII categories (#1756). */
export interface PiiRetentionPolicy {
  kycDays: number;
  logDays: number;
  sessionDays: number;
  txMetadataDays: number;
}

const parseRetentionDays = (raw: string | undefined, fallback: number): number => {
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export const getPiiRetentionPolicy = (): PiiRetentionPolicy => ({
  kycDays: parseRetentionDays(process.env.PII_RETENTION_KYC_DAYS, KYC_RETENTION_YEARS * 365),
  logDays: parseRetentionDays(process.env.PII_RETENTION_LOG_DAYS, 90),
  sessionDays: parseRetentionDays(process.env.PII_RETENTION_SESSION_DAYS, 30),
  txMetadataDays: parseRetentionDays(process.env.PII_RETENTION_TX_METADATA_DAYS, 365),
});

export const getDaysCutoff = (days: number, now: Date = new Date()): Date => {
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - days);
  return cutoff;
};

/** Queue key for KYC document purge jobs */
const KYC_DOCUMENT_PURGE_QUEUE = 'kyc_document_purge';

/**
 * Soft-deletes the KYC customer record for a user by stamping `deletedAt`.
 * Returns false when there is no live record to delete.
 */
export const softDeleteKycCustomer = async (userId: string): Promise<boolean> => {
  const { count } = await prisma.kycCustomer.updateMany({
    where: { userId, deletedAt: null },
    data: { deletedAt: new Date() },
  });
  return count > 0;
};

/** Returns the cutoff before which soft-deleted records are eligible for purging. */
export const getRetentionCutoff = (now: Date = new Date(), retentionYears: number = KYC_RETENTION_YEARS): Date => {
  const cutoff = new Date(now);
  cutoff.setFullYear(cutoff.getFullYear() - retentionYears);
  return cutoff;
};

/**
 * Permanently deletes KYC customer records that were soft-deleted longer ago
 * than the retention period. Returns the number of purged records.
 */
export const purgeSoftDeletedKycCustomers = async (
  now: Date = new Date(),
  retentionYears: number = KYC_RETENTION_YEARS,
): Promise<number> => {
  const { count } = await prisma.kycCustomer.deleteMany({
    where: { deletedAt: { not: null, lt: getRetentionCutoff(now, retentionYears) } },
  });
  if (count > 0) {
    await adminAuditService.recordConfigChange({
      action: 'KYC_CUSTOMER_PURGE',
      actor: systemActor('data-retention'),
      targetEntity: 'kyc_customer',
      metadata: { count },
    });
  }
  return count;
};

/**
 * Queue a background job to permanently purge KYC documents for a user.
 * Documents are deleted from storage after the retention period expires.
 */
export const queueKycDocumentPurge = async (userId: string): Promise<void> => {
  const redis = await import('../lib/redis').then((m) => m.redis);
  const job = JSON.stringify({ userId, queuedAt: new Date().toISOString() });
  await redis.lpush(KYC_DOCUMENT_PURGE_QUEUE, job);
  logger.info('KYC document purge job queued', { userId });
};

/**
 * Process queued KYC document purge jobs.
 * Deletes uploaded KYC documents from storage for soft-deleted customers.
 */
export const processKycDocumentPurgeQueue = async (): Promise<number> => {
  const redis = await import('../lib/redis').then((m) => m.redis);
  let processed = 0;

  while (true) {
    const job = await redis.rpop(KYC_DOCUMENT_PURGE_QUEUE);
    if (!job) break;

    try {
      const { userId } = JSON.parse(job);
      const customer = await prisma.kycCustomer.findUnique({
        where: { userId },
        select: { id: true, deletedAt: true },
      });

      if (customer?.deletedAt) {
        const cutoff = getRetentionCutoff(new Date(), KYC_RETENTION_YEARS);
        if (customer.deletedAt < cutoff) {
          // Find and delete associated upload records
          const uploads = await (prisma as any).uploadRecord.findMany({
            where: { key: { contains: userId } },
            select: { key: true },
          });

          for (const upload of uploads) {
            try {
              await storageProvider.deleteObject(upload.key);
            } catch (err) {
              logger.warn('Failed to delete KYC document during purge', { key: upload.key, error: err });
            }
          }
          processed++;
        }
      }
    } catch (err) {
      logger.error('Failed to process KYC document purge job', { error: err });
    }
  }

  return processed;
};

export interface PiiRetentionSummary {
  kycPurged: number;
  documentsPurged: number;
  sessionsPurged: number;
  txAnonymized: number;
}

/**
 * Anonymizes PII metadata on transactions past the configured retention cutoff
 * while preserving financial audit records (amount, asset, status, timestamps).
 */
export const anonymizeExpiredTransactionPii = async (
  now: Date = new Date(),
  policy: PiiRetentionPolicy = getPiiRetentionPolicy(),
): Promise<number> => {
  const cutoff = getDaysCutoff(policy.txMetadataDays, now);
  const { count } = await (prisma as any).transaction.updateMany({
    where: {
      createdAt: { lt: cutoff },
      memo: { not: null },
    },
    data: { memo: null },
  });
  return count;
};

/**
 * Idempotent PII retention and deletion workflow (#1756).
 * Safe to invoke repeatedly; preserves financial audit records while removing expired PII.
 */
export const runPiiRetentionWorkflow = async (now: Date = new Date()): Promise<PiiRetentionSummary> => {
  const policy = getPiiRetentionPolicy();
  const kycPurged = await purgeSoftDeletedKycCustomers(now, Math.max(1, Math.floor(policy.kycDays / 365)));
  const documentsPurged = await processKycDocumentPurgeQueue();

  const sessionCutoff = getDaysCutoff(policy.sessionDays, now);
  let sessionsPurged = 0;
  if ((prisma as any).session?.deleteMany) {
    const res = await (prisma as any).session.deleteMany({
      where: { expiresAt: { lt: sessionCutoff } },
    });
    sessionsPurged = res.count ?? 0;
  }

  let txAnonymized = 0;
  if ((prisma as any).transaction?.updateMany) {
    txAnonymized = await anonymizeExpiredTransactionPii(now, policy);
  }

  logger.info('PII retention workflow completed', {
    kycPurged,
    documentsPurged,
    sessionsPurged,
    txAnonymized,
  });

  return { kycPurged, documentsPurged, sessionsPurged, txAnonymized };
};
