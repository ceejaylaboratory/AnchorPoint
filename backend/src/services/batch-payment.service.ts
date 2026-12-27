/**
 * Batch Payment Service
 * 
 * Handles batching multiple Stellar payments into a single transaction
 * to reduce network fees. Manages sequence numbers, handles partial failures,
 * and provides retry logic.
 * 
 * Security Note: This service retrieves provider keys from the key management service.
 * Keys are never stored in plaintext or logged.
 */

import {
  Keypair,
  TransactionBuilder,
  Networks,
  Operation,
  Asset,
  Horizon,
} from '@stellar/stellar-sdk';
import { v4 as uuidv4 } from 'uuid';
import logger from '../utils/logger';
import { isValidStellarPublicKey } from '../utils/stellar-address';
import {
  AccountLockError,
  StellarSubmissionService,
  SubmissionOutcomeUnknownError,
  isSequenceConflict,
  toSubmissionServer,
} from './stellar-submission.service';
import { getKeyManagementService } from '../lib/key-management.service';
import { KeyManagementError } from '../lib/key-management.types';
import { redlock } from '../lib/redis';
import { metricsService } from './metrics.service';
import {
  BatchPaymentRequest,
  BatchPaymentResult,
  BatchDryRunResult,
  DryRunBalanceCheck,
  DryRunRecipientResult,
  PartialFailureResult,
  BatchStatus,
  BatchPaymentError,
  BatchErrorType,
  PaymentOperation,
  BatchPaymentConfig,
} from './batch-payment.types';

const DEFAULT_CONFIG: Partial<BatchPaymentConfig> = {
  maxOperationsPerBatch: 100,
  redisKeyPrefix: 'stellar:batch',
  lockTimeoutSeconds: 30,
  maxRetries: 3,
  retryDelayMs: 1000,
  networkPassphrase: Networks.TESTNET,
  horizonUrl: 'https://horizon-testnet.stellar.org',
  useDistributedLocking: true,
};

export class BatchPaymentService {
  private config: BatchPaymentConfig;
  private server: Horizon.Server;
  private submissionService: StellarSubmissionService;
  private lockClient: typeof redlock;

  constructor(config?: Partial<BatchPaymentConfig>, lockClient?: typeof redlock) {
    this.config = {
      ...DEFAULT_CONFIG,
      ...config,
    } as BatchPaymentConfig;

    this.server = new Horizon.Server(this.config.horizonUrl);
    this.lockClient = lockClient ?? redlock;
    this.submissionService = new StellarSubmissionService(
      {
        maxSequenceAttempts: this.config.maxRetries,
        backoffBaseMs: this.config.retryDelayMs,
      },
      this.lockClient
    );
  }

  /**
   * Execute a batch of payments in a single Stellar transaction
   * 
   * Security Note: This method retrieves the signing key from the key management service.
   * The key is held in memory only for the duration of the signing operation.
   */
  async executeBatch(request: BatchPaymentRequest & { dryRun: true }): Promise<BatchDryRunResult>;
  async executeBatch(request: BatchPaymentRequest): Promise<BatchPaymentResult>;
  async executeBatch(request: BatchPaymentRequest): Promise<BatchPaymentResult | BatchDryRunResult> {
    const batchId = request.batchId || uuidv4();
    logger.info(`[Batch ${batchId}] Starting batch payment with ${request.payments.length} operations`);

    const lockKey = `${this.config.redisKeyPrefix}:lock:${batchId}`;
    let lock: any = null;

    if (this.config.useDistributedLocking && this.lockClient && !request.dryRun) {
      try {
        lock = await this.lockClient.acquire([lockKey], this.config.lockTimeoutSeconds * 1000);
        logger.info(`[Batch ${batchId}] Acquired distributed lock`);
      } catch (error: any) {
        logger.warn(`[Batch ${batchId}] Failed to acquire lock, proceeding without distributed lock. (${error?.message ?? error})`);
      }
    } else {
      logger.debug(`[Batch ${batchId}] Distributed locking disabled or lock client not provided; running without distributed lock`);
    }

    try {

    // Validate batch size
    if (request.payments.length > this.config.maxOperationsPerBatch) {
      throw new BatchPaymentError(
        BatchErrorType.EXCEEDS_MAX_OPS,
        `Batch exceeds maximum operations: ${request.payments.length} > ${this.config.maxOperationsPerBatch}`
      );
    }

    if (request.payments.length === 0) {
      throw new BatchPaymentError(
        BatchErrorType.INVALID_ADDRESS,
        'Batch contains no payment operations'
      );
    }

    // Validate all addresses (a dry run reports per-recipient results instead)
    if (!request.dryRun) {
      this.validatePayments(request.payments);
    }

    // Retrieve source secret key from key management service or request
    let sourceSecretKey: string;
    try {
      if (request.encryptedKey) {
        // Decrypt key from encrypted blob
        const keyManagementService = getKeyManagementService();
        sourceSecretKey = await keyManagementService.decryptKey(request.encryptedKey);
      } else if (request.keyId) {
        // Retrieve key by ID from vault/KMS
        const keyManagementService = getKeyManagementService();
        sourceSecretKey = await keyManagementService.getKeyByReference(request.keyId);
      } else if (request.sourceSecretKey) {
        // Fallback to plaintext key (deprecated, for backward compatibility)
        logger.warn('[Batch] Using plaintext sourceSecretKey - consider using encrypted key or keyId');
        sourceSecretKey = request.sourceSecretKey;
      } else {
        throw new BatchPaymentError(
          BatchErrorType.TRANSACTION_FAILED,
          'No source secret key provided. Use encryptedKey, keyId, or sourceSecretKey.'
        );
      }
    } catch (error) {
      if (error instanceof KeyManagementError) {
        throw new BatchPaymentError(
          BatchErrorType.TRANSACTION_FAILED,
          `Failed to retrieve signing key: ${error.message}`
        );
      }
      throw error;
    }

    // Get source account from secret key
    const sourceKeypair = Keypair.fromSecret(sourceSecretKey);
    const sourcePublicKey = sourceKeypair.publicKey();

    if (request.dryRun) {
      return this.simulateBatch(batchId, sourcePublicKey, request);
    }

    const recordOperations = (status: 'success' | 'failed') => {
      // #1521: Record per-batch, per-asset counters so each batch's metrics
      // are independently observable and don't accumulate across batches.
      request.payments.forEach((payment) => {
        metricsService.incrementBatchPaymentOperation(batchId, payment.assetCode || 'XLM', status);
      });
    };

    try {
      const result = await this.submitPayments(batchId, sourceKeypair, request);
      recordOperations('success');
      logger.info(`[Batch ${batchId}] Successfully submitted transaction: ${result.transactionHash}`);
      return result;
    } catch (error) {
      recordOperations('failed');
      logger.error(`[Batch ${batchId}] Batch payment failed: ${error}`);
      throw error;
    }
    } finally {
      if (lock) {
        try {
          await lock.release();
          logger.info(`[Batch ${batchId}] Released distributed lock`);
        } catch (error) {
          logger.error(`[Batch ${batchId}] Failed to release lock: ${error}`);
        }
      }
    }
  }

  /**
   * Split large payment list into multiple batches and execute them
   */
  async executeBatchInChunks(
    payments: PaymentOperation[],
    sourceSecretKey?: string,
    chunkSize: number = 100,
    encryptedKey?: BatchPaymentRequest['encryptedKey'],
    keyId?: string,
    baseBatchId?: string
  ): Promise<BatchPaymentResult[]> {
    const results: BatchPaymentResult[] = [];
    const chunks = this.chunkArray(payments, chunkSize);

    logger.info(`Splitting ${payments.length} payments into ${chunks.length} batches`);

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const perChunkBatchId = `${baseBatchId || uuidv4()}-${i+1}`;
      logger.info(`Processing batch ${i + 1}/${chunks.length} with ${chunk.length} payments`);

      const result = await this.executeBatch({
        batchId: perChunkBatchId,
        payments: chunk,
        sourceSecretKey,
        encryptedKey,
        keyId,
      });

      results.push(result);
    }

    return results;
  }

  /**
   * Handle partial batch failures by retrying failed operations
   */
  async handlePartialFailure(
    failedPayments: PaymentOperation[],
    sourceSecretKey?: string,
    encryptedKey?: BatchPaymentRequest['encryptedKey'],
    keyId?: string
  ): Promise<PartialFailureResult> {
    if (failedPayments.length === 0) {
      return { successful: [], failed: [] };
    }

    logger.info(`Attempting to retry ${failedPayments.length} failed payments`);

    try {
      const result = await this.executeBatch({
        payments: failedPayments,
        sourceSecretKey,
        encryptedKey,
        keyId,
      });

      return {
        successful: failedPayments,
        failed: [],
        transactionHash: result.transactionHash,
      };
    } catch (error) {
      logger.error(`Partial failure retry failed: ${error}`);
      
      return {
        successful: [],
        failed: failedPayments.map((payment, index) => ({
          payment,
          error: error instanceof Error ? error.message : 'Unknown error',
          operationIndex: index,
        })),
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Build, sign and submit one transaction containing all payments, serialized
   * with every other submission from the same source account.
   */
  private async submitPayments(
    batchId: string,
    sourceKeypair: Keypair,
    request: BatchPaymentRequest
  ): Promise<BatchPaymentResult> {
    const { payments } = request;
    const operations = payments.map((payment) =>
      Operation.payment({
        destination: payment.destination,
        asset: this.createAsset(payment.assetCode, payment.assetIssuer),
        amount: payment.amount,
      })
    );

    const server = toSubmissionServer(this.server);
    let loadError: unknown;

    try {
      const { response, transaction } = await this.submissionService.submitBuilt({
        accountId: sourceKeypair.publicKey(),
        flow: 'batch',
        server: {
          ...server,
          loadAccount: async (accountId) => {
            try {
              return await server.loadAccount(accountId);
            } catch (error) {
              loadError = error;
              throw error;
            }
          },
        },
        build: (sourceAccount) => {
          const builder = new TransactionBuilder(sourceAccount, {
            fee: String(request.baseFee || 100), // Base fee in stroops
            networkPassphrase: this.config.networkPassphrase,
            timebounds: {
              minTime: 0,
              maxTime: Math.floor(Date.now() / 1000) + (request.timeoutInSeconds || 300),
            },
          });
          operations.forEach((operation) => builder.addOperation(operation));
          const tx = builder.build();
          tx.sign(sourceKeypair);
          logger.info(`[Batch ${batchId}] Submitting transaction with ${payments.length} operations`);
          return tx;
        },
      });

      return {
        transactionHash: response.hash,
        successfulOps: payments.length,
        totalOps: payments.length,
        feePaid: this.getSubmittedTransactionFee(response),
        sequenceNumber: transaction.sequence,
        ledger: response.ledger,
        timestamp: new Date(),
      };
    } catch (error) {
      throw this.toBatchError(error, error === loadError);
    }
  }

  private toBatchError(error: unknown, whileLoadingAccount: boolean): BatchPaymentError {
    if (error instanceof SubmissionOutcomeUnknownError) {
      return new BatchPaymentError(BatchErrorType.OUTCOME_UNKNOWN, error.message, {
        transactionHash: error.transactionHash,
      });
    }
    if (error instanceof AccountLockError) {
      return new BatchPaymentError(BatchErrorType.ACCOUNT_BUSY, error.message);
    }
    if (whileLoadingAccount) {
      return new BatchPaymentError(
        BatchErrorType.NETWORK_ERROR,
        `Failed to load account from Stellar network: ${error}`,
        { error }
      );
    }
    return new BatchPaymentError(
      isSequenceConflict(error) ? BatchErrorType.SEQUENCE_CONFLICT : BatchErrorType.TRANSACTION_FAILED,
      `Transaction submission failed: ${error}`,
      { error }
    );
  }

  /**
   * Validate and estimate a batch without submitting it: per-recipient
   * validation, estimated fee, and a balance check against the source account.
   */
  private async simulateBatch(
    batchId: string,
    sourcePublicKey: string,
    request: BatchPaymentRequest
  ): Promise<BatchDryRunResult> {
    logger.info(`[Batch ${batchId}] Dry run: validating ${request.payments.length} operations`);

    const recipients: DryRunRecipientResult[] = request.payments.map((payment, index) => {
      const result: DryRunRecipientResult = {
        index,
        destination: payment.destination,
        amount: payment.amount,
        assetCode: payment.assetCode || 'XLM',
        valid: true,
      };
      try {
        this.validatePayment(payment, index);
      } catch (error) {
        result.valid = false;
        result.error = error instanceof Error ? error.message : 'Unknown error';
      }
      return result;
    });

    // Stellar charges the base fee once per operation
    const estimatedFee = (request.baseFee || 100) * request.payments.length;

    let account: Horizon.AccountResponse;
    try {
      account = await this.server.loadAccount(sourcePublicKey);
    } catch (error) {
      throw new BatchPaymentError(
        BatchErrorType.NETWORK_ERROR,
        `Failed to load source account for dry run: ${error}`,
        { error }
      );
    }

    // Sum required amounts per asset in stroops to avoid floating point drift
    const STROOPS = 10_000_000;
    const required = new Map<string, { assetCode: string; assetIssuer?: string; stroops: number }>();
    const addRequired = (assetCode: string, assetIssuer: string | undefined, stroops: number) => {
      const key = assetCode === 'XLM' ? 'XLM' : `${assetCode}:${assetIssuer}`;
      const entry = required.get(key) ?? { assetCode, assetIssuer, stroops: 0 };
      entry.stroops += stroops;
      required.set(key, entry);
    };

    addRequired('XLM', undefined, estimatedFee);
    request.payments.forEach((payment, index) => {
      if (!recipients[index].valid) return;
      const assetCode = payment.assetCode || 'XLM';
      addRequired(
        assetCode,
        assetCode === 'XLM' ? undefined : payment.assetIssuer,
        Math.round(parseFloat(payment.amount) * STROOPS)
      );
    });

    const totalCost: DryRunBalanceCheck[] = Array.from(required.values()).map((entry) => {
      const balance = account.balances.find((b) =>
        entry.assetCode === 'XLM'
          ? b.asset_type === 'native'
          : 'asset_code' in b && b.asset_code === entry.assetCode && b.asset_issuer === entry.assetIssuer
      );
      const availableStroops = balance ? Math.round(parseFloat(balance.balance) * STROOPS) : 0;
      return {
        assetCode: entry.assetCode,
        ...(entry.assetIssuer ? { assetIssuer: entry.assetIssuer } : {}),
        required: (entry.stroops / STROOPS).toFixed(7),
        available: (availableStroops / STROOPS).toFixed(7),
        sufficient: availableStroops >= entry.stroops,
      };
    });

    const validOps = recipients.filter((r) => r.valid).length;

    return {
      dry_run: true,
      transactionHash: null,
      successfulOps: validOps,
      totalOps: request.payments.length,
      feePaid: 0,
      sequenceNumber: account.sequenceNumber(),
      estimatedFee,
      totalCost,
      recipients,
      valid: validOps === request.payments.length && totalCost.every((c) => c.sufficient),
    };
  }

  /**
   * Validate payment operations
   */
  private validatePayments(payments: PaymentOperation[]): void {
    for (let i = 0; i < payments.length; i++) {
      this.validatePayment(payments[i], i);
    }
  }

  /**
   * Validate a single payment operation
   */
  private validatePayment(payment: PaymentOperation, i: number): void {
    // Validate destination address
    if (!isValidStellarPublicKey(payment.destination)) {
      throw new BatchPaymentError(
        BatchErrorType.INVALID_ADDRESS,
        `Invalid destination Stellar address at index ${i}`
      );
    }

    // Validate amount
    if (!payment.amount || parseFloat(payment.amount) <= 0) {
      throw new BatchPaymentError(
        BatchErrorType.INVALID_ADDRESS,
        `Invalid amount at index ${i}: ${payment.amount}`
      );
    }

    // Validate asset if specified
    if (payment.assetCode && payment.assetCode !== 'XLM') {
      if (!isValidStellarPublicKey(payment.assetIssuer)) {
        throw new BatchPaymentError(
          BatchErrorType.INVALID_ASSET,
          `Invalid asset issuer at index ${i} for asset ${payment.assetCode}`
        );
      }
    }
  }

  /**
   * Extract submitted transaction fees across Stellar SDK response shapes.
   */
  private getSubmittedTransactionFee(
    submitResponse: Horizon.HorizonApi.SubmitTransactionResponse
  ): number {
    const responseWithFee = submitResponse as Horizon.HorizonApi.SubmitTransactionResponse & {
      feeCharged?: number | string;
      fee_charged?: number | string;
    };
    const fee = responseWithFee.fee_charged ?? responseWithFee.feeCharged ?? 0;
    const parsedFee = Number.parseInt(String(fee), 10);
    return Number.isFinite(parsedFee) ? parsedFee : 0;
  }

  /**
   * Create Stellar Asset object
   */
  private createAsset(assetCode?: string, assetIssuer?: string): Asset {
    if (!assetCode || assetCode === 'XLM') {
      return Asset.native();
    }

    if (!assetIssuer) {
      throw new BatchPaymentError(
        BatchErrorType.INVALID_ASSET,
        `Asset issuer required for ${assetCode}`
      );
    }

    return new Asset(assetCode, assetIssuer);
  }

  /**
   * Split array into chunks
   */
  private chunkArray<T>(array: T[], chunkSize: number): T[][] {
    const chunks: T[][] = [];
    for (let i = 0; i < array.length; i += chunkSize) {
      chunks.push(array.slice(i, i + chunkSize));
    }
    return chunks;
  }

  /**
   * Get batch status (for tracking purposes)
   */
  async getBatchStatus(batchId: string): Promise<BatchStatus | null> {
    void batchId;
    // This would typically query a database
    // For now, return null as we're not storing batch status
    return null;
  }
}
