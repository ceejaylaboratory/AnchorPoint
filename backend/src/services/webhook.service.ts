import { createHmac, timingSafeEqual } from 'node:crypto';
import logger from '../utils/logger';
import { traceAsync, SpanKind } from '../utils/tracing';
import configService from './config.service';
import { notificationService } from './notification.service';
import { emitTransactionStatusUpdate } from '../lib/socket';
import {
  buildIdempotencyKey,
  buildWebhookDeliveryHash,
  defaultWebhookDeliveryStore,
  type WebhookDeliveryStore,
} from './idempotentWebhook.service';
import { enqueueWebhookRetry } from './webhookRetry.queue';
import { webhookRejectsTotal } from '../utils/metrics';

export interface TransactionWebhookRecord {
  id: string;
  userId: string;
  assetCode: string;
  amount: string;
  type: string;
  status: string;
  externalId?: string | null;
  stellarTxId?: string | null;
  createdAt: Date;
  updatedAt: Date;
  user?: {
    publicKey: string;
  } | null;
}

export interface KycWebhookRecord {
  id: string;
  userId: string;
  provider?: string | null;
  providerRef?: string | null;
  status: string;
  rejectionReasons?: string[] | string | null;
  rejectionReasonCodes?: string[] | null;
  createdAt: Date;
  updatedAt: Date;
  user?: {
    publicKey: string;
  } | null;
}

export interface TransactionStatusChangedPayload {
  event: 'transaction.status_changed';
  occurredAt: string;
  previousStatus: string;
  transaction: {
    id: string;
    userId: string;
    userPublicKey?: string;
    assetCode: string;
    amount: string;
    type: string;
    status: string;
    externalId?: string;
    stellarTxId?: string;
    createdAt: string;
    updatedAt: string;
  };
}

export interface CustomerKycStatusUpdatedPayload {
  event: 'customer.kyc_status_updated';
  occurredAt: string;
  previousStatus: string;
  customer: {
    id: string;
    userId: string;
    account?: string;
    provider?: string;
    providerRef?: string;
    status: string;
    rejectionReasons?: string[];
    rejectionReasonCodes?: string[];
    createdAt: string;
    updatedAt: string;
  };
}

export type KycStatusChangedPayload = CustomerKycStatusUpdatedPayload;

type WebhookPayload = TransactionStatusChangedPayload | CustomerKycStatusUpdatedPayload;

export interface WebhookConfig {
  url?: string;
  secret?: string;
  timeoutMs: number;
  maxRetries: number;
  retryDelayMs: number;
}

export interface WebhookHttpResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export type WebhookHttpClient = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  }
) => Promise<WebhookHttpResponse>;

export interface WebhookDeliveryResult {
  delivered: boolean;
  attempts: number;
  statusCode?: number;
  responseBody?: string;
  error?: string;
  skipped?: boolean;
}

interface WebhookLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

interface WebhookServiceDependencies {
  httpClient?: WebhookHttpClient;
  sleep?: (ms: number) => Promise<void>;
  logger?: WebhookLogger;
  deliveryStore?: WebhookDeliveryStore;
  enqueueRetry?: typeof enqueueWebhookRetry;
}

export interface TransactionStatusUpdateDependencies {
  transaction: {
    findUnique(args: Record<string, unknown>): Promise<TransactionWebhookRecord | null>;
    update(args: Record<string, unknown>): Promise<TransactionWebhookRecord>;
  };
}

export interface UpdateTransactionStatusInput {
  prisma: TransactionStatusUpdateDependencies;
  transactionId: string;
  nextStatus: string;
  webhookService?: WebhookService;
}

const RETRYABLE_STATUS_CODES = new Set([408, 425, 429, 500, 502, 503, 504]);

const sleep = async (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const defaultHttpClient: WebhookHttpClient = async (url, init) => {
  const response = await fetch(url, init);
  return {
    ok: response.ok,
    status: response.status,
    text: () => response.text(),
  };
};

export const loadWebhookConfigFromEnv = (): WebhookConfig => {
  const cfg = configService.getConfig();
  return {
    url: cfg.WEBHOOK_URL,
    secret: cfg.WEBHOOK_SECRET,
    timeoutMs: cfg.WEBHOOK_TIMEOUT_MS,
    maxRetries: cfg.WEBHOOK_MAX_RETRIES,
    retryDelayMs: cfg.WEBHOOK_RETRY_DELAY_MS,
  };
};

export const buildTransactionStatusChangedPayload = (
  transaction: TransactionWebhookRecord,
  previousStatus: string
): TransactionStatusChangedPayload => ({
  event: 'transaction.status_changed',
  occurredAt: new Date().toISOString(),
  previousStatus,
  transaction: {
    id: transaction.id,
    userId: transaction.userId,
    ...(transaction.user?.publicKey ? { userPublicKey: transaction.user.publicKey } : {}),
    assetCode: transaction.assetCode,
    amount: transaction.amount,
    type: transaction.type,
    status: transaction.status,
    ...(transaction.externalId ? { externalId: transaction.externalId } : {}),
    ...(transaction.stellarTxId ? { stellarTxId: transaction.stellarTxId } : {}),
    createdAt: transaction.createdAt.toISOString(),
    updatedAt: transaction.updatedAt.toISOString(),
  },
});

export const buildCustomerKycStatusUpdatedPayload = (
  customer: KycWebhookRecord,
  previousStatus: string,
  rejectionReasons?: string[] | string
): CustomerKycStatusUpdatedPayload => {
  let reasons: string[] | undefined;
  if (rejectionReasons) {
    reasons = Array.isArray(rejectionReasons) ? rejectionReasons : [rejectionReasons];
  } else if (customer.rejectionReasonCodes && customer.rejectionReasonCodes.length > 0) {
    reasons = customer.rejectionReasonCodes;
  } else if (customer.rejectionReasons) {
    reasons = Array.isArray(customer.rejectionReasons)
      ? customer.rejectionReasons
      : [customer.rejectionReasons];
  }

  const isRejected = customer.status.toUpperCase() === 'REJECTED';

  return {
    event: 'customer.kyc_status_updated',
    occurredAt: new Date().toISOString(),
    previousStatus,
    customer: {
      id: customer.id,
      userId: customer.userId,
      ...(customer.user?.publicKey ? { account: customer.user.publicKey } : {}),
      ...(customer.provider ? { provider: customer.provider } : {}),
      ...(customer.providerRef ? { providerRef: customer.providerRef } : {}),
      status: customer.status,
      ...(isRejected && reasons && reasons.length > 0
        ? {
            rejectionReasons: reasons,
            rejectionReasonCodes: reasons,
          }
        : {}),
      createdAt: customer.createdAt.toISOString(),
      updatedAt: customer.updatedAt.toISOString(),
    },
  };
};

export const buildKycStatusChangedPayload = buildCustomerKycStatusUpdatedPayload;

export const signWebhookPayload = (payload: string, secret: string, timestamp: string): string => {
  const digest = createHmac('sha256', secret)
    .update(`${timestamp}.${payload}`)
    .digest('hex');

  return `sha256=${digest}`;
};

export const verifyWebhookSignature = (
  payload: string,
  secret: string,
  timestamp: string,
  providedSignature: string
): boolean => {
  const expectedSignature = signWebhookPayload(payload, secret, timestamp);
  const expectedBuffer = Buffer.from(expectedSignature);
  const providedBuffer = Buffer.from(providedSignature);

  if (expectedBuffer.length !== providedBuffer.length) {
    webhookRejectsTotal.inc({ reason: 'invalid_signature' });
    return false;
  }

  const isValid = timingSafeEqual(expectedBuffer, providedBuffer);
  if (!isValid) {
    webhookRejectsTotal.inc({ reason: 'invalid_signature' });
  }
  return isValid;
};

export class WebhookService {
  private readonly httpClient: WebhookHttpClient;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly log: WebhookLogger;
  private readonly injectedConfig?: WebhookConfig;
  private readonly deliveryStore: WebhookDeliveryStore;
  private readonly enqueueRetry: typeof enqueueWebhookRetry;

  constructor(
    injectedConfig?: WebhookConfig,
    dependencies: WebhookServiceDependencies = {}
  ) {
    this.injectedConfig = injectedConfig;
    this.httpClient = dependencies.httpClient ?? defaultHttpClient;
    this.sleepFn = dependencies.sleep ?? sleep;
    this.log = dependencies.logger ?? logger;
    this.deliveryStore = dependencies.deliveryStore ?? defaultWebhookDeliveryStore;
    this.enqueueRetry = dependencies.enqueueRetry ?? enqueueWebhookRetry;
  }

  private getConfig(): WebhookConfig {
    if (this.injectedConfig) {
      return this.injectedConfig;
    }
    const cfg = configService.getConfig();
    return {
      url: cfg.WEBHOOK_URL,
      secret: cfg.WEBHOOK_SECRET,
      timeoutMs: cfg.WEBHOOK_TIMEOUT_MS ?? 5000,
      maxRetries: cfg.WEBHOOK_MAX_RETRIES ?? 5,
      retryDelayMs: cfg.WEBHOOK_RETRY_DELAY_MS ?? 2000,
    };
  }

  isEnabled(): boolean {
    const config = this.getConfig();
    return Boolean(config.url && config.secret);
  }

  async sendTransactionStatusChanged(
    transaction: TransactionWebhookRecord,
    previousStatus: string
  ): Promise<WebhookDeliveryResult> {
    if (transaction.status === previousStatus) {
      return {
        delivered: false,
        attempts: 0,
        skipped: true,
      };
    }

    if (!this.isEnabled()) {
      this.log.info('Skipping webhook delivery because webhook configuration is incomplete', {
        transactionId: transaction.id,
      });
      return {
        delivered: false,
        attempts: 0,
        skipped: true,
      };
    }

    const payload = buildTransactionStatusChangedPayload(transaction, previousStatus);
    // Prefer SEP-24 for deposit/withdraw; fall back to generic transaction protocol.
    const protocol =
      transaction.type === 'DEPOSIT' ||
      transaction.type === 'WITHDRAW' ||
      transaction.type === 'deposit' ||
      transaction.type === 'withdrawal'
        ? 'sep24'
        : 'transaction';
    const idempotencyKey = buildIdempotencyKey({
      protocol,
      transactionId: transaction.id,
      previousStatus,
      nextStatus: transaction.status,
    });
    return this.deliver(payload, transaction.id, idempotencyKey);
  }

  async sendKycStatusChanged(
    customer: KycWebhookRecord,
    previousStatus: string,
    rejectionReasons?: string[] | string
  ): Promise<WebhookDeliveryResult> {
    if (customer.status === previousStatus) {
      return {
        delivered: false,
        attempts: 0,
        skipped: true,
      };
    }

    if (!this.isEnabled()) {
      this.log.info('Skipping KYC webhook delivery because webhook configuration is incomplete', {
        customerId: customer.id,
      });
      return {
        delivered: false,
        attempts: 0,
        skipped: true,
      };
    }

    const payload = buildCustomerKycStatusUpdatedPayload(customer, previousStatus, rejectionReasons);
    const idempotencyKey = buildIdempotencyKey({
      protocol: 'sep12',
      transactionId: customer.id,
      previousStatus,
      nextStatus: customer.status,
    });
    return this.deliver(payload, customer.id, idempotencyKey);
  }

  async sendCustomerKycStatusUpdated(
    customer: KycWebhookRecord,
    previousStatus: string,
    rejectionReasons?: string[] | string
  ): Promise<WebhookDeliveryResult> {
    return this.sendKycStatusChanged(customer, previousStatus, rejectionReasons);
  }

  private async deliver(
    payload: WebhookPayload,
    entityId: string,
    idempotencyKey: string
  ): Promise<WebhookDeliveryResult> {
    const config = this.getConfig();
    
    return traceAsync(
      'webhook.deliver',
      async (span) => {
        span.setAttribute('webhook.entity_id', entityId);
        span.setAttribute('webhook.event_type', payload.event);
        span.setAttribute('webhook.url', config.url || 'unknown');
        span.setAttribute('webhook.idempotency_key', idempotencyKey);

        return this.executeDeliveryLoop(payload, entityId, config, idempotencyKey);
      },
      SpanKind.CLIENT,
      {
        'webhook.url': config.url ?? '',
        'webhook.max_retries': config.maxRetries,
      }
    );
  }

  private async executeDeliveryLoop(
    payload: WebhookPayload,
    entityId: string,
    config: WebhookConfig,
    idempotencyKey: string
  ): Promise<WebhookDeliveryResult> {
    const requestBody = JSON.stringify(payload);
    const deliveryHash = buildWebhookDeliveryHash({
      idempotencyKey,
      callbackUrl: config.url!,
    });

    if (await this.deliveryStore.hasBeenDelivered(deliveryHash)) {
      webhookRejectsTotal.inc({ reason: 'duplicate' });
      this.log.info('Skipping duplicate webhook (already delivered)', {
        entityId,
        idempotencyKey,
      });
      return {
        delivered: false,
        attempts: 0,
        skipped: true,
      };
    }

    let lastStatusCode: number | undefined;
    let lastResponseBody: string | undefined;
    let lastError: unknown;

    for (let attempt = 1; attempt <= config.maxRetries + 1; attempt += 1) {
      const { result, error, statusCode, responseBody } = await this.performRequestAttempt(
        payload, requestBody, config, attempt, entityId, idempotencyKey, deliveryHash
      );

      if (result) {
        if (result.delivered) {
          await this.deliveryStore.markDelivered(deliveryHash);
        } else if (!result.skipped) {
          webhookRejectsTotal.inc({ reason: 'delivery_failed' });
          await this.enqueueRetry({
            protocol: idempotencyKey.split(':')[0] || 'transaction',
            transactionId: entityId,
            previousStatus: 'previousStatus' in payload ? payload.previousStatus : 'unknown',
            nextStatus:
              'transaction' in payload
                ? payload.transaction.status
                : payload.customer.status,
            callbackUrl: config.url!,
            idempotencyKey,
            deliveryHash,
            payload: requestBody,
            attempt,
          });
        }
        return result;
      }
      
      if (statusCode !== undefined) lastStatusCode = statusCode;
      if (responseBody !== undefined) lastResponseBody = responseBody;
      if (error !== undefined) lastError = error;

      await this.sleepFn(this.getRetryDelay(attempt));
    }

    webhookRejectsTotal.inc({ reason: 'delivery_failed' });
    await this.enqueueRetry({
      protocol: idempotencyKey.split(':')[0] || 'transaction',
      transactionId: entityId,
      previousStatus: 'previousStatus' in payload ? payload.previousStatus : 'unknown',
      nextStatus:
        'transaction' in payload ? payload.transaction.status : payload.customer.status,
      callbackUrl: config.url!,
      idempotencyKey,
      deliveryHash,
      payload: requestBody,
      attempt: config.maxRetries + 1,
    });

    return { 
      delivered: false, 
      attempts: config.maxRetries + 1, 
      statusCode: lastStatusCode, 
      responseBody: lastResponseBody, 
      error: lastError instanceof Error ? lastError.message : 'Webhook delivery failed' 
    };
  }

  private async performRequestAttempt(
    payload: WebhookPayload,
    requestBody: string,
    config: WebhookConfig,
    attempt: number,
    entityId: string,
    idempotencyKey: string,
    _deliveryHash: string
  ): Promise<{ result?: WebhookDeliveryResult; error?: unknown; statusCode?: number; responseBody?: string }> {
    const timestamp = new Date().toISOString();
    const signature = signWebhookPayload(requestBody, config.secret!, timestamp);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.timeoutMs);

    try {
      const response = await this.httpClient(config.url!, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': idempotencyKey,
          'x-anchorpoint-event': payload.event,
          'x-anchorpoint-signature': signature,
          'x-anchorpoint-timestamp': timestamp,
          'x-anchorpoint-delivery-attempt': String(attempt),
        },
        body: requestBody,
        signal: controller.signal,
      });

      clearTimeout(timeout);
      const statusCode = response.status;
      const responseBody = await response.text();

      if (response.ok) {
        this.log.info('Webhook delivered successfully', { entityId, attempts: attempt, statusCode, idempotencyKey });
        return { result: { delivered: true, attempts: attempt, statusCode, responseBody } };
      }

      if (!RETRYABLE_STATUS_CODES.has(statusCode) || attempt > config.maxRetries) {
        webhookRejectsTotal.inc({ reason: 'delivery_failed' });
        this.log.warn('Webhook delivery failed without further retries', { entityId, attempts: attempt, statusCode, idempotencyKey });
        return { result: { delivered: false, attempts: attempt, statusCode, responseBody, error: `Webhook responded with status ${statusCode}` } };
      }

      return { statusCode, responseBody };
    } catch (error) {
      clearTimeout(timeout);
      
      if (attempt > config.maxRetries) {
        webhookRejectsTotal.inc({ reason: 'delivery_failed' });
        this.log.error('Webhook delivery exhausted retries after request error', { entityId, attempts: attempt, error: error instanceof Error ? error.message : String(error), idempotencyKey });
        return { result: { delivered: false, attempts: attempt, error: error instanceof Error ? error.message : 'Unknown webhook error' } };
      }
      
      return { error };
    }
  }


  getRetryDelay(attempt: number): number {
    const config = this.getConfig();
    const initialDelay = config.retryDelayMs || 2000;
    return calculateExponentialBackoff(attempt, initialDelay);
  }
}

export function calculateExponentialBackoff(
  attempt: number,
  baseDelayMs: number = 2000,
  maxDelayMs: number = 32000
): number {
  const delay = baseDelayMs * Math.pow(2, Math.max(0, attempt - 1));
  return Math.min(delay, maxDelayMs);
}

export function calculateFullJitterBackoff(
  attempt: number,
  initialDelayMs: number = 2000,
  maxDelayMs: number = 3600000
): number {
  const exponentialCap = Math.min(maxDelayMs, initialDelayMs * 2 ** Math.max(0, attempt - 1));
  // Randomized full jitter between initialDelayMs and exponentialCap (or 0 and exponentialCap)
  return Math.floor(Math.random() * (exponentialCap + 1));
}

export const defaultWebhookService = new WebhookService();

export const updateTransactionStatusAndNotify = async ({
  prisma,
  transactionId,
  nextStatus,
  webhookService = defaultWebhookService,
}: UpdateTransactionStatusInput): Promise<{
  transaction: TransactionWebhookRecord;
  webhookDelivery: WebhookDeliveryResult;
}> => {
  return traceAsync(
    'transaction.update_status_and_notify',
    async (span) => {
      span.setAttribute('transaction.id', transactionId);
      span.setAttribute('transaction.next_status', nextStatus);
      
      const existingTransaction = await prisma.transaction.findUnique({
        where: { id: transactionId },
        include: {
          user: {
            select: {
              publicKey: true,
            },
          },
        },
      });

      if (!existingTransaction) {
        throw new Error(`Transaction ${transactionId} not found`);
      }

      if (existingTransaction.status === nextStatus) {
        return {
          transaction: existingTransaction,
          webhookDelivery: {
            delivered: false,
            attempts: 0,
            skipped: true,
          },
        };
      }

      const updatedTransaction = await prisma.transaction.update({
        where: { id: transactionId },
        data: { status: nextStatus },
        include: {
          user: {
            select: {
              publicKey: true,
            },
          },
        },
      });

      emitTransactionStatusUpdate(
        [updatedTransaction.userId, updatedTransaction.user?.publicKey].filter(Boolean) as string[],
        {
          id: updatedTransaction.id,
          status: updatedTransaction.status,
          updated_at: updatedTransaction.updatedAt,
          stellar_transaction_id: updatedTransaction.stellarTxId,
        }
      );

      // Trigger Notification Engine
      const notificationMessage = `Your transaction ${transactionId} status updated to: ${nextStatus.replace('_', ' ')}`;
      notificationService.notify(updatedTransaction.userId, notificationMessage, transactionId).catch((err) => {
        logger.error('Notification engine failed in webhook service', {
          transactionId,
          error: err instanceof Error ? err.message : String(err),
        });
      });

      try {
        const webhookDelivery = await webhookService.sendTransactionStatusChanged(
          updatedTransaction,
          existingTransaction.status
        );

        return {
          transaction: updatedTransaction,
          webhookDelivery,
        };
      } catch (error) {
        logger.error('Transaction status updated but webhook delivery threw unexpectedly', {
          transactionId,
          error: error instanceof Error ? error.message : String(error),
        });

        return {
          transaction: updatedTransaction,
          webhookDelivery: {
            delivered: false,
            attempts: 1,
            error: error instanceof Error ? error.message : 'Unknown webhook error',
          },
        };
      }
    },
    SpanKind.INTERNAL,
    {
      'transaction.operation': 'update_status_and_notify',
    }
  );
};

export default defaultWebhookService;
