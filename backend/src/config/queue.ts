import { Queue, Job, QueueOptions, WorkerOptions, JobsOptions } from 'bullmq';
import type { WebhookRetryJobData } from '../services/webhookRetry.queue';
import {
  incrementWebhookDlqCount,
  decrementWebhookDlqCount,
} from './webhook-dlq-metrics';

// Redis connection for BullMQ with resiliency settings (#361)
export const queueConnection = {
  host: process.env.REDIS_HOST || 'localhost',
  port: parseInt(process.env.REDIS_PORT || '6379', 10),
  password: process.env.REDIS_PASSWORD,
  db: parseInt(process.env.REDIS_DB || '0', 10),
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  retryStrategy: (times: number) => Math.min(times * 100, 5000),
  reconnectOnError: (err: Error) => {
    const targetErrors = ['READONLY', 'ECONNRESET', 'ETIMEDOUT'];
    return targetErrors.some((e) => err.message.includes(e));
  },
};

// Priority mapping — must be declared before jobTypeConfigs to allow direct references
export enum JobPriority {
  LOW = 1,
  NORMAL = 2,
  HIGH = 3,
  URGENT = 4,
}

// Default queue options
export const defaultQueueOptions: QueueOptions = {
  connection: queueConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 2000, // Start with 2 seconds
    },
    removeOnComplete: {
      age: 24 * 3600, // Keep completed jobs for 24 hours
      count: 1000, // Keep last 1000 completed jobs
    },
    removeOnFail: {
      age: 7 * 24 * 3600, // Keep failed jobs for 7 days
      count: 500, // Cap retained failed jobs to prevent unbounded Redis growth
    },
  },
};

// Worker options (mainnet defaults)
export const defaultWorkerOptions: WorkerOptions = {
  connection: queueConnection,
  concurrency: parseInt(process.env.QUEUE_CONCURRENCY || '5', 10),
  limiter: {
    max: 10, // Max 10 jobs
    duration: 1000, // Per second
  },
};

// Testnet worker options — lower concurrency and rate limit to avoid saturating testnet RPC
export const testnetWorkerOptions: WorkerOptions = {
  connection: queueConnection,
  concurrency: parseInt(process.env.QUEUE_CONCURRENCY || '2', 10),
  limiter: {
    max: 5, // Max 5 jobs per second on testnet
    duration: 1000,
  },
};

// Job type configurations (mainnet defaults)
export const jobTypeConfigs: Record<string, Partial<JobsOptions>> = {
  CONTRACT_CALL: {
    attempts: 5,
    backoff: {
      type: 'exponential',
      delay: 3000,
    },
    priority: JobPriority.NORMAL,
  },
  CONTRACT_DEPLOY: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 5000,
    },
    priority: JobPriority.HIGH,
  },
  SETTLEMENT: {
    attempts: 10,
    backoff: {
      type: 'exponential',
      delay: 2000,
    },
    priority: JobPriority.URGENT,
  },
  BATCH_OPERATION: {
    attempts: 3,
    backoff: {
      type: 'fixed',
      delay: 10000,
    },
    priority: JobPriority.LOW,
  },
  TRANSACTION_SUBMIT: {
    attempts: 5,
    backoff: {
      type: 'exponential',
      delay: 2000,
    },
    priority: JobPriority.HIGH,
  },
  NOTIFICATION: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 1000,
    },
    priority: JobPriority.LOW,
  },
  KYC_EXPIRY: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 5000,
    },
    priority: JobPriority.LOW,
  },
  FEE_REPORT: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 3000,
    },
    priority: JobPriority.NORMAL,
  },
};

// Testnet-specific job type configurations.
// CONTRACT_DEPLOY is elevated to URGENT for faster iteration during testnet deployments.
// BATCH_OPERATION and NOTIFICATION are kept LOW to avoid saturating testnet RPC endpoints.
export const testnetJobTypeConfigs: Record<string, Partial<JobsOptions>> = {
  CONTRACT_CALL: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 5000, // longer delay — testnet finality is slower
    },
    priority: JobPriority.HIGH,
  },
  CONTRACT_DEPLOY: {
    attempts: 2,
    backoff: {
      type: 'exponential',
      delay: 8000,
    },
    priority: JobPriority.URGENT, // deployments are the primary testnet workflow
  },
  SETTLEMENT: {
    attempts: 5,
    backoff: {
      type: 'exponential',
      delay: 3000,
    },
    priority: JobPriority.URGENT,
  },
  BATCH_OPERATION: {
    attempts: 2,
    backoff: {
      type: 'fixed',
      delay: 15000,
    },
    priority: JobPriority.LOW,
  },
  TRANSACTION_SUBMIT: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 4000,
    },
    priority: JobPriority.NORMAL,
  },
  NOTIFICATION: {
    attempts: 2,
    backoff: {
      type: 'fixed',
      delay: 5000,
    },
    priority: JobPriority.LOW,
  },
};

// Retry strategies for specific errors
export const retryStrategies = {
  too_early: {
    maxAttempts: 10,
    delay: 5000, // 5 seconds
    backoffMultiplier: 1.5,
  },
  transaction_failed: {
    maxAttempts: 5,
    delay: 3000, // 3 seconds
    backoffMultiplier: 2,
  },
  insufficient_balance: {
    maxAttempts: 3,
    delay: 10000, // 10 seconds
    backoffMultiplier: 1,
  },
  network_error: {
    maxAttempts: 7,
    delay: 2000, // 2 seconds
    backoffMultiplier: 2,
  },
};

// Queue names
export const QUEUE_NAMES = {
  CONTRACT_INTERACTIONS: 'contract-interactions',
  SETTLEMENTS: 'settlements',
  NOTIFICATIONS: 'notifications',
  WEBHOOK_DELIVERY: 'webhook-delivery',
  WEBHOOK_DELIVERY_DLQ: 'webhook-delivery-dlq',
  DEAD_LETTER_QUEUE: 'dead-letter-queue',
  NOTIFICATION_DLQ: 'notification-dlq',
  FEE_REPORTS: 'fee-reports',
  EMAIL_QUEUE: 'email-queue',
  STELLAR_TX_QUEUE: 'stellar-tx-queue',
  WEBHOOK_QUEUE: 'webhook-queue',
} as const;

export type QueueName = typeof QUEUE_NAMES[keyof typeof QUEUE_NAMES];

// Worker Concurrency Tuning Configurations
export const workerConcurrencyConfig = {
  [QUEUE_NAMES.EMAIL_QUEUE]: parseInt(process.env.EMAIL_QUEUE_CONCURRENCY || '5', 10),
  [QUEUE_NAMES.STELLAR_TX_QUEUE]: parseInt(process.env.STELLAR_TX_QUEUE_CONCURRENCY || '1', 10), // often 1 for nonce sequentiality
  [QUEUE_NAMES.WEBHOOK_QUEUE]: parseInt(process.env.WEBHOOK_QUEUE_CONCURRENCY || '10', 10),
};

// Returns effective job options for a given type, adjusted for STELLAR_NETWORK
export function getEffectiveJobOptions(jobType: string): Partial<JobsOptions> {
  const configs =
    process.env.STELLAR_NETWORK === 'testnet' ? testnetJobTypeConfigs : jobTypeConfigs;
  return configs[jobType] ?? {};
}

// Returns effective worker options adjusted for STELLAR_NETWORK
export function getEffectiveWorkerOptions(): WorkerOptions {
  return process.env.STELLAR_NETWORK === 'testnet'
    ? testnetWorkerOptions
    : defaultWorkerOptions;
}


// ── Notification dead-letter queue (#1199) ────────────────────────────

// Notification queue options: 3 attempts with exponential backoff before a job is dead-lettered.
export const notificationQueueOptions: QueueOptions = {
  ...defaultQueueOptions,
  defaultJobOptions: {
    ...defaultQueueOptions.defaultJobOptions,
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 1000,
    },
  },
};

export interface NotificationDeadLetterData {
  originalJobId?: string;
  name: string;
  data: unknown;
  failedReason: string;
  attemptsMade: number;
  failedAt: string;
}

let notificationQueue: Queue | null = null;
let notificationDlq: Queue | null = null;

// Lazily created so importing this module does not open Redis connections.
export function getNotificationQueue(): Queue {
  notificationQueue ??= new Queue(QUEUE_NAMES.NOTIFICATIONS, notificationQueueOptions);
  return notificationQueue;
}

export function getNotificationDlq(): Queue {
  notificationDlq ??= new Queue(QUEUE_NAMES.NOTIFICATION_DLQ, { connection: queueConnection });
  return notificationDlq;
}

/**
 * Worker `failed` handler: moves a notification job to the DLQ once it has
 * exhausted its retries. Returns true when the job was dead-lettered.
 */
export async function routeFailedNotificationToDlq(
  job: Job | undefined,
  err: Error,
  dlq: Pick<Queue, 'add'> = getNotificationDlq()
): Promise<boolean> {
  if (!job) return false;
  const maxAttempts = job.opts.attempts ?? 1;
  if (job.attemptsMade < maxAttempts) return false;

  const deadLetter: NotificationDeadLetterData = {
    originalJobId: job.id,
    name: job.name,
    data: job.data,
    failedReason: err.message,
    attemptsMade: job.attemptsMade,
    failedAt: new Date().toISOString(),
  };
  await dlq.add(job.name, deadLetter, { removeOnComplete: true, removeOnFail: false });
  return true;
}

/** Lists dead-lettered notification jobs for operator inspection. */
export async function listNotificationDlqJobs(
  start = 0,
  end = 49,
  dlq: Pick<Queue, 'getJobs'> = getNotificationDlq()
): Promise<Job<NotificationDeadLetterData>[]> {
  return dlq.getJobs(['waiting', 'delayed', 'paused'], start, end);
}

/**
 * Re-enqueues a dead-lettered notification on the notification queue and removes it
 * from the DLQ. Returns the new job, or null when the DLQ job does not exist.
 */
export async function retryNotificationDlqJob(
  dlqJobId: string,
  dlq: Pick<Queue, 'getJob'> = getNotificationDlq(),
  queue: Pick<Queue, 'add'> = getNotificationQueue()
): Promise<Job | null> {
  const deadLetter: Job<NotificationDeadLetterData> | undefined = await dlq.getJob(dlqJobId);
  if (!deadLetter) return null;

  const retried = await queue.add(deadLetter.data.name, deadLetter.data.data);
  await deadLetter.remove();
  return retried;
}

// ── Webhook dead-letter queue (#1584) ────────────────────────────────

export interface WebhookFailureDiagnostics {
  status?: number;
  body?: string;
}

export interface WebhookDeadLetterData {
  originalJobId?: string;
  name: string;
  data: WebhookRetryJobData;
  failedReason: string;
  responseStatus?: number;
  responseBody?: string;
  attemptsMade: number;
  failedAt: string;
}

let webhookDlq: Queue<WebhookDeadLetterData> | null = null;
let webhookRetryQueue: Queue<WebhookRetryJobData> | null = null;

/** Lazily created so importing this module does not open Redis connections. */
export function getWebhookDlq(): Queue<WebhookDeadLetterData> {
  webhookDlq ??= new Queue<WebhookDeadLetterData>(QUEUE_NAMES.WEBHOOK_DELIVERY_DLQ, {
    connection: queueConnection,
  });
  return webhookDlq;
}

function getWebhookRetryQueue(): Queue<WebhookRetryJobData> {
  webhookRetryQueue ??= new Queue<WebhookRetryJobData>(QUEUE_NAMES.WEBHOOK_DELIVERY, {
    connection: queueConnection,
  });
  return webhookRetryQueue;
}

/**
 * Moves a webhook job that exhausted its retries to the DLQ, preserving full
 * failure diagnostics. Returns true when the job was dead-lettered.
 */
export async function routeFailedWebhookToDlq(
  job: Job<WebhookRetryJobData> | undefined,
  err: Error,
  diagnostics: WebhookFailureDiagnostics = {},
  dlq: Pick<Queue<WebhookDeadLetterData>, 'add'> = getWebhookDlq()
): Promise<boolean> {
  if (!job) return false;
  const maxAttempts = job.opts.attempts ?? 1;
  if (job.attemptsMade < maxAttempts) return false;

  const deadLetter: WebhookDeadLetterData = {
    originalJobId: job.id,
    name: job.name,
    data: job.data,
    failedReason: err.message,
    responseStatus: diagnostics.status,
    responseBody: diagnostics.body,
    attemptsMade: job.attemptsMade,
    failedAt: new Date().toISOString(),
  };
  await dlq.add(job.name, deadLetter, { removeOnComplete: true, removeOnFail: false });
  incrementWebhookDlqCount();
  return true;
}

/** Lists dead-lettered webhook jobs for operator inspection. */
export async function listWebhookDlqJobs(
  start = 0,
  end = 49,
  dlq: Pick<Queue<WebhookDeadLetterData>, 'getJobs'> = getWebhookDlq()
): Promise<Job<WebhookDeadLetterData>[]> {
  return dlq.getJobs(['waiting', 'delayed', 'paused'], start, end);
}

/**
 * Re-enqueues a dead-lettered webhook on the delivery queue and removes it from
 * the DLQ. Returns the new job, or null when the DLQ job does not exist.
 */
export async function retryWebhookDlqJob(
  dlqJobId: string,
  dlq: Pick<Queue<WebhookDeadLetterData>, 'getJob'> = getWebhookDlq(),
  queue: Pick<Queue<WebhookRetryJobData>, 'add'> = getWebhookRetryQueue()
): Promise<Job<WebhookRetryJobData> | null> {
  const deadLetter: Job<WebhookDeadLetterData> | undefined = await dlq.getJob(dlqJobId);
  if (!deadLetter) return null;

  const retried = await queue.add(deadLetter.data.name, deadLetter.data.data, {
    attempts: 5,
    backoff: { type: 'exponential', delay: 2000 },
  });
  await deadLetter.remove();
  decrementWebhookDlqCount();
  return retried;
}

/**
 * Redelivers a single dead-lettered webhook (when `jobId` is provided) or a
 * batch of them. Returns the ids of newly enqueued delivery jobs.
 */
export async function retryFailedWebhooks(
  jobId?: string,
  limit = 50,
  dlq: Pick<Queue<WebhookDeadLetterData>, 'getJob' | 'getJobs'> = getWebhookDlq(),
  queue: Pick<Queue<WebhookRetryJobData>, 'add'> = getWebhookRetryQueue()
): Promise<string[]> {
  if (jobId) {
    const retried = await retryWebhookDlqJob(jobId, dlq, queue);
    return retried?.id ? [retried.id] : [];
  }

  const jobs = await dlq.getJobs(['waiting', 'delayed', 'paused'], 0, Math.max(0, limit - 1));
  const retriedIds: string[] = [];
  for (const job of jobs) {
    const retried = await retryWebhookDlqJob(job.id!, dlq, queue);
    if (retried?.id) retriedIds.push(retried.id);
  }
  return retriedIds;
}
