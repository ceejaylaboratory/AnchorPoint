import { Router, NextFunction, Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { QuoteStatus } from '@prisma/client';
import {
  createWithdrawInteractiveUrl,
  createDepositInteractiveUrl,
  isSupportedAsset,
  normalizeAssetCode,
  SUPPORTED_ASSETS,
} from '../../services/kyc.service';
import { z } from 'zod';
import prisma from '../../lib/prisma';
import { validate } from '../middleware/validate.middleware';
import { resourceId } from '../schemas/common.schemas';
import {
  sep24FeeQuerySchema,
  sep24InteractiveBodySchema,
  sep24StatusBodySchema,
  sep24StreamQuerySchema,
  transactionLookupQuerySchema,
} from '../schemas/sep.schemas';
import { sep24MetricsMiddleware } from '../middleware/sep24-metrics.middleware';
import { sepFlowMetricsMiddleware } from '../middleware/sep-flow-metrics.middleware';
import { Sep24Service, Sep24MemoType } from '../../services/sep24.service';
import { assertSep24Transition } from '../../services/sep24-state';
import {
  createSep24Transaction,
  transitionSep24Transaction,
  type Sep24Kind,
} from '../../services/sep24-transaction.service';
import { FeeService } from '../../services/fee.service';
import { RedisService } from '../../services/redis.service';
import { redis } from '../../lib/redis';
import { emitTransactionStatusUpdate } from '../../lib/socket';
import { metricsService } from '../../services/metrics.service';
import adminAuditService from '../../services/admin-audit.service';
import { getRequestId } from '../../utils/api-error';
import logger from '../../utils/logger';

const router = Router();

/** Redis Pub/Sub channel carrying status updates for a SEP-24 transaction. */
export const sep24StatusChannel = (id: string): string => `sep24:tx:${id}`;

router.use(sep24MetricsMiddleware);
router.use(sepFlowMetricsMiddleware('sep24'));

// ─── Fee service (share mock Redis pattern used in fee.route.ts) ──────────────
const mockRedisClient = {
  get: async () => null as string | null,
  set: async () => {},
  del: async () => 1,
  expire: async () => {},
};
const redisService = new RedisService(mockRedisClient);
const feeService = new FeeService(redisService);

interface InteractiveRequest {
  asset_code: string;
  account?: string;
  amount?: string;
  lang?: string;
  quote_id?: string;
  redirect_url?: string;
  on_change_callback?: string;
  callback?: string;
  memo?: string;
  memo_type?: string;
  nonce?: string;
}

const VALID_MEMO_TYPES: Sep24MemoType[] = ['text', 'id', 'hash'];

function validateMemoFields(memo: string | undefined, memoType: string | undefined): string | null {
  if (memo === undefined) return null;

  const resolvedMemoType = memoType ?? 'text';
  if (!VALID_MEMO_TYPES.includes(resolvedMemoType as Sep24MemoType)) {
    return 'memo_type must be one of text, id, hash';
  }

  if (!Sep24Service.validateMemo(memo, resolvedMemoType as Sep24MemoType)) {
    return `memo is invalid for memo_type ${resolvedMemoType}`;
  }

  return null;
}

interface InteractiveResponse {
  type: 'interactive_customer_info_needed';
  url: string;
  id: string;
}

const unsupportedAssetResponse = (assetCode: string) => ({
  error: `Asset ${assetCode} is not supported. Supported assets: ${SUPPORTED_ASSETS.join(', ')}`,
});

const getBaseInteractiveUrl = (): string => process.env.INTERACTIVE_URL || 'http://localhost:3000';

// Helper to convert Date to Unix epoch seconds
const toEpochSeconds = (date: Date | null | undefined): number | null => {
  if (date === null || date === undefined) return null;
  return Math.floor(date.getTime() / 1000);
};

/**
 * @swagger
 * /sep24/fee:
 *   get:
 *     summary: SEP-24 itemized fee estimate
 *     description: >
 *       Returns an itemized breakdown of the fees that will be charged for a
 *       SEP-24 deposit or withdrawal. Applies tiered percentage rules
 *       (1 % for amounts < 1 000; 0.5 % for amounts ≥ 1 000) on top of any
 *       asset-level fixed fee.
 *     tags: [SEP-24]
 *     parameters:
 *       - in: query
 *         name: asset_code
 *         required: true
 *         schema:
 *           type: string
 *         description: Asset code (e.g. USDC, USD)
 *       - in: query
 *         name: operation
 *         required: true
 *         schema:
 *           type: string
 *           enum: [deposit, withdrawal]
 *         description: Operation type
 *       - in: query
 *         name: amount
 *         required: true
 *         schema:
 *           type: number
 *         description: Transaction amount
 *     responses:
 *       200:
 *         description: Itemized fee breakdown
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 asset_code:
 *                   type: string
 *                 operation:
 *                   type: string
 *                 amount:
 *                   type: number
 *                 fee:
 *                   type: number
 *                 fee_fixed:
 *                   type: number
 *                 fee_percent:
 *                   type: number
 *                 fee_details:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       name:
 *                         type: string
 *                       amount:
 *                         type: string
 *                       description:
 *                         type: string
 *       400:
 *         description: Missing or invalid query parameters
 */
router.get('/fee', validate({ query: sep24FeeQuerySchema }), (req: Request, res: Response) => {
  const { asset_code, operation, amount: amountRaw } = req.query as Record<string, string>;

  const amount = parseFloat(amountRaw);

  try {
    const result = feeService.calculateSep24Fee(asset_code, operation as 'deposit' | 'withdrawal', amount);
    return res.json({
      asset_code: result.assetCode,
      operation: result.operation,
      amount: result.inputAmount,
      fee: result.totalFee,
      fee_fixed: result.feeFixed,
      fee_percent: result.feePercent,
      fee_details: result.feeDetails,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to calculate fee';
    return res.status(400).json({ error: message });
  }
});

/**
 * @swagger
 * /sep24/transaction/sse:
 *   get:
 *     summary: SEP-24 transaction status SSE stream
 *     description: >
 *       Server-Sent Events endpoint that streams real-time transaction status
 *       updates for a given transaction ID. Subscribes to Redis Pub/Sub on the
 *       channel `sep24:tx:<id>` and forwards events to the connected client.
 *     tags: [SEP-24]
 *     parameters:
 *       - in: query
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Transaction ID to monitor
 *     responses:
 *       200:
 *         description: SSE stream opened
 *         content:
 *           text/event-stream:
 *             schema:
 *               type: string
 *       400:
 *         description: Missing transaction id parameter
 */
router.get('/transaction/sse', validate({ query: sep24StreamQuerySchema }), (req: Request, res: Response) => {
  const { id } = req.query as Record<string, string>;

  // Set SSE headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // disable nginx buffering
  res.flushHeaders();

  // Send an initial connected event so the client knows the stream is live
  res.write(`event: connected\ndata: ${JSON.stringify({ transactionId: id })}\n\n`);

  const channel = sep24StatusChannel(id);

  // Duplicate the Redis connection for subscribe mode (ioredis requirement)
  const subscriber = (redis as any).duplicate() as typeof redis;

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    try {
      (subscriber as any).unsubscribe?.(channel);
      (subscriber as any).removeAllListeners?.('message');
      (subscriber as any).quit?.();
    } catch {
      // Best-effort cleanup
    }
    req.removeListener('close', cleanup);
    req.removeListener('aborted', cleanup);
    res.removeListener('close', cleanup);
    metricsService.decrementSseConnections();
  };

  metricsService.incrementSseConnections();

  (subscriber as any).subscribe(channel, (err: Error | null) => {
    if (err) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: 'Failed to subscribe to updates' })}\n\n`);
      cleanup();
      res.end();
    }
  });

  (subscriber as any).on('message', (_channel: string, message: string) => {
    try {
      const payload = JSON.parse(message);
      res.write(`event: status_change\ndata: ${JSON.stringify(payload)}\n\n`);

      // Close stream on terminal statuses
      const terminalStatuses = ['completed', 'error', 'expired', 'refunded'];
      if (terminalStatuses.includes(payload.status?.toLowerCase())) {
        res.write(`event: done\ndata: ${JSON.stringify({ transactionId: id, status: payload.status })}\n\n`);
        cleanup();
        res.end();
      }
    } catch {
      // Malformed message — skip
    }
  });

  // Clean up subscription and listeners when the client disconnects
  req.on('close', cleanup);
  req.on('aborted', cleanup);
  res.on('close', cleanup);

  return;
});


/** Starts an interactive deposit or withdrawal. Duplicate submissions share one transaction. */
const interactiveHandler =
  (kind: Sep24Kind) => async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { asset_code, account, amount, lang = 'en', quote_id, redirect_url, on_change_callback, callback, memo, memo_type, nonce }: InteractiveRequest = req.body;

      const allowedDomains = process.env.SEP24_ALLOWED_CALLBACK_DOMAINS
        ? process.env.SEP24_ALLOWED_CALLBACK_DOMAINS.split(',').filter(Boolean)
        : [];

      if (redirect_url && allowedDomains.length > 0 && !Sep24Service.validateCallbackUrl(redirect_url, allowedDomains)) {
        return res.status(400).json({ error: 'invalid redirect_url domain' });
      }

      if (on_change_callback && allowedDomains.length > 0 && !Sep24Service.validateCallbackUrl(on_change_callback, allowedDomains)) {
        return res.status(400).json({ error: 'invalid on_change_callback domain' });
      }

      const memoError = validateMemoFields(memo, memo_type);
      if (memoError) {
        return res.status(400).json({ error: memoError });
      }

      if (nonce && !account) {
        return res.status(400).json({ error: 'account is required when nonce is supplied' });
      }

      const assetCode = normalizeAssetCode(asset_code);
      if (!isSupportedAsset(assetCode)) {
        return res.status(400).json(unsupportedAssetResponse(asset_code));
      }

      if (quote_id) {
        const quote = await prisma.quote.findUnique({ where: { id: quote_id } });
        if (!quote) {
          return res.status(400).json({ error: 'Quote not found' });
        }
        if (quote.status === QuoteStatus.EXPIRED || (quote.expiresAt && new Date() > quote.expiresAt)) {
          return res.status(400).json({ error: 'Quote has expired' });
        }
      }

      const requestId = getRequestId(req, res);
      const partnerCallback = on_change_callback || callback;

      let transactionId: string;
      let created = true;
      if (account) {
        ({ id: transactionId, created } = await createSep24Transaction({
          kind,
          account,
          assetCode,
          amount,
          quoteId: quote_id,
          nonce,
          requestDetails: [memo, memo_type, partnerCallback, redirect_url],
          requestId,
        }));
      } else {
        // Without an account there is no owner to record a transaction for.
        transactionId = randomUUID();
        logger.info('SEP-24 interactive flow started without an account', { transactionId, requestId, kind, assetCode });
      }

      // A duplicate must not overwrite what the first request stored, but it does
      // fill the gap if that request failed before storing its callback.
      if (partnerCallback && (created || !(await Sep24Service.getCallback(transactionId)))) {
        await Sep24Service.storeCallback(transactionId, {
          callbackUrl: partnerCallback,
          kind,
          assetCode,
          amount,
          account,
        });
      }

      const createUrl = kind === 'deposit' ? createDepositInteractiveUrl : createWithdrawInteractiveUrl;
      const response: InteractiveResponse = {
        type: 'interactive_customer_info_needed',
        url: createUrl({ baseUrl: getBaseInteractiveUrl(), transactionId, assetCode, account, amount, lang }),
        id: transactionId,
      };

      return res.json(response);
    } catch (error) {
      return next(error);
    }
  };

/**
 * @swagger
 * /sep24/transactions/deposit/interactive:
 *   post:
 *     summary: Interactive Deposit
 *     description: SEP-24 Interactive Deposit Endpoint. Returns a URL for the user to complete KYC/Deposit.
 *     tags: [SEP-24]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - asset_code
 *             properties:
 *               asset_code:
 *                 type: string
 *                 description: Asset code to deposit (e.g., USDC, USD, BTC, ETH)
 *                 example: USDC
 *               account:
 *                 type: string
 *                 description: Stellar Ed25519 public key (G...)
 *               amount:
 *                 type: string
 *                 description: Amount to deposit
 *               lang:
 *                 type: string
 *                 description: Language preference for the UI
 *                 default: en
 *               quote_id:
 *                 type: string
 *                 description: SEP-38 firm quote ID
 *               memo:
 *                 type: string
 *               memo_type:
 *                 type: string
 *                 enum: [text, id, hash]
 *               callback:
 *                 type: string
 *                 format: uri
 *                 description: HTTPS URL for status callbacks
 *               nonce:
 *                 type: string
 *                 description: >
 *                   Client-chosen id for this submission (requires account). Repeating it
 *                   returns the same transaction. Without it, identical requests within
 *                   60 seconds are treated as duplicates.
 *     responses:
 *       200:
 *         description: Interactive deposit URL generated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 type:
 *                   type: string
 *                   example: interactive_customer_info_needed
 *                 url:
 *                   type: string
 *                   description: URL for user to complete deposit
 *                 id:
 *                   type: string
 *                   description: Unique transaction identifier
 *       400:
 *         description: Invalid request parameters
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       409:
 *         description: >
 *           NONCE_REUSED, TRANSACTION_NOT_ACTIVE or CONCURRENT_MODIFICATION
 */
router.post(
  '/transactions/deposit/interactive',
  validate({ body: sep24InteractiveBodySchema }),
  interactiveHandler('deposit'),
);

/**
 * @swagger
 * /sep24/transactions/withdraw/interactive:
 *   post:
 *     summary: Interactive Withdrawal
 *     description: SEP-24 Interactive Withdraw Endpoint. Returns a URL for the user to complete KYC/Withdraw.
 *     tags: [SEP-24]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - asset_code
 *             properties:
 *               asset_code:
 *                 type: string
 *                 description: Asset code to withdraw (e.g., USDC, USD, BTC, ETH)
 *                 example: USDC
 *               account:
 *                 type: string
 *                 description: Destination Stellar Ed25519 public key (G...)
 *               amount:
 *                 type: string
 *                 description: Amount to withdraw
 *               lang:
 *                 type: string
 *                 description: Language preference for the UI
 *                 default: en
 *               quote_id:
 *                 type: string
 *                 description: SEP-38 firm quote ID
 *               memo:
 *                 type: string
 *               memo_type:
 *                 type: string
 *                 enum: [text, id, hash]
 *               callback:
 *                 type: string
 *                 format: uri
 *                 description: HTTPS URL for status callbacks
 *               nonce:
 *                 type: string
 *                 description: >
 *                   Client-chosen id for this submission (requires account). Repeating it
 *                   returns the same transaction. Without it, identical requests within
 *                   60 seconds are treated as duplicates.
 *     responses:
 *       200:
 *         description: Interactive withdrawal URL generated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 type:
 *                   type: string
 *                   example: interactive_customer_info_needed
 *                 url:
 *                   type: string
 *                   description: URL for user to complete withdraw
 *                 id:
 *                   type: string
 *                   description: Unique transaction identifier
 *       400:
 *         description: Invalid request parameters
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       409:
 *         description: >
 *           NONCE_REUSED, TRANSACTION_NOT_ACTIVE or CONCURRENT_MODIFICATION
 */
router.post(
  '/transactions/withdraw/interactive',
  validate({ body: sep24InteractiveBodySchema }),
  interactiveHandler('withdrawal'),
);

/**
 * @swagger
 * /sep24/transaction:
 *   get:
 *     summary: SEP-24 Transaction Status
 *     description: SEP-24 Transaction Status Endpoint. Returns details of a specific transaction by id, stellar_transaction_id, or external_transaction_id.
 *     tags: [SEP-24]
 *     parameters:
 *       - in: query
 *         name: id
 *         schema:
 *           type: string
 *         description: Anchor transaction ID
 *       - in: query
 *         name: stellar_transaction_id
 *         schema:
 *           type: string
 *         description: Stellar transaction hash
 *       - in: query
 *         name: external_transaction_id
 *         schema:
 *           type: string
 *         description: External transaction ID
 *     responses:
 *       200:
 *         description: Transaction details
 *       400:
 *         description: Missing query parameter or missing stellar transaction hash
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 *       404:
 *         description: Transaction not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SepError'
 */
router.get('/transaction', validate({ query: transactionLookupQuerySchema }), async (req: Request, res: Response) => {
  const { id, stellar_transaction_id, external_transaction_id } = req.query as Record<string, string>;

  if (!id && !stellar_transaction_id && !external_transaction_id) {
    return res.status(400).json({ error: 'One of id, stellar_transaction_id, or external_transaction_id is required' });
  }

  try {
    const transaction = await prisma.transaction.findFirst({
      where: {
        ...(id && { id }),
        ...(stellar_transaction_id && { stellarTxId: stellar_transaction_id }),
        ...(external_transaction_id && { externalId: external_transaction_id }),
      },
    });

    if (!transaction) {
      return res.status(404).json({ error: 'Transaction not found' });
    }

    // Strict null check guard for stellar transaction hash
    const stellarTxHash = transaction.stellarTxId ?? stellar_transaction_id ?? null;
    if (!stellarTxHash) {
      return res.status(400).json({ error: 'Stellar transaction hash is missing or invalid' });
    }

    const stored = await Sep24Service.getCallback(transaction.id);
    const validHash: string = stellarTxHash;

    const startedAt = toEpochSeconds((transaction as any).startedAt ?? transaction.createdAt);
    const completedAt = toEpochSeconds((transaction as any).completedAt ?? transaction.updatedAt);

    return res.json({
      transaction: {
        id: transaction.id,
        kind: transaction.type.toLowerCase(),
        status: transaction.status.toLowerCase(),
        amount_in: transaction.type === 'DEPOSIT' ? transaction.amount : undefined,
        started_at: startedAt ?? 0,
        ...(completedAt !== null ? { completed_at: completedAt } : {}),
        stellar_transaction_id: validHash,
        external_transaction_id: transaction.externalId ?? undefined,
        claimable_balance_id: stored?.claimableBalanceId ?? (transaction as any).claimableBalanceId ?? undefined,
      },
    });
  } catch (error) {
    return res.status(500).json({ error: 'Failed to fetch transaction' });
  }
});

/**
 * @swagger
 * /sep24/transactions/{id}/status:
 *   patch:
 *     summary: Update SEP-24 transaction status and notify partner webhook
 *     description: >
 *       Updates deposit/withdrawal status and emits an idempotent partner webhook
 *       (Idempotency-Key header, Redis delivery-hash dedupe, retry queue).
 *     tags: [SEP-24]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [status]
 *             properties:
 *               status:
 *                 type: string
 *               previous_status:
 *                 type: string
 *               claimable_balance_id:
 *                 type: string
 *                 description: Stellar claimable balance ID for deposit redemptions
 *               callback:
 *                 type: string
 *                 description: Optional override callback URL when not stored at interactive start
 *     responses:
 *       200:
 *         description: Status updated and webhook handled
 *       400:
 *         description: Invalid request
 *       404:
 *         description: Transaction / callback not found
 *       409:
 *         description: >
 *           INVALID_STATUS_TRANSITION, STATUS_CONFLICT (previous_status is not the
 *           current status) or CONCURRENT_MODIFICATION
 */
router.patch('/transactions/:id/status', validate({ params: z.object({ id: resourceId() }), body: sep24StatusBodySchema }), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { status, previous_status, callback: callbackOverride, claimable_balance_id } = req.body as {
      status: string;
      previous_status?: string;
      callback?: string;
      claimable_balance_id?: string;
    };

    const stored = await Sep24Service.getCallback(id);
    const callbackUrl = callbackOverride ?? stored?.callbackUrl ?? null;
    const effectiveClaimableBalanceId = claimable_balance_id || stored?.claimableBalanceId;

    // Rejected transitions throw here, before anyone is notified.
    const transition = await transitionSep24Transaction(id, status, {
      expectedStatus: previous_status,
      claimableBalanceId: effectiveClaimableBalanceId,
      requestId: getRequestId(req, res),
    });
    if (!transition) {
      // Flows started without an account have no row; the partner is still notified.
      if (!callbackUrl) {
        return res.status(404).json({
          error: 'No partner callback configured for this transaction',
        });
      }
      if (previous_status && previous_status.toLowerCase() !== status.toLowerCase()) {
        assertSep24Transition(previous_status, status);
      }
    }

    if (claimable_balance_id && stored) {
      stored.claimableBalanceId = claimable_balance_id;
      await Sep24Service.storeCallback(id, stored);
    }

    const updatedTransaction = transition?.transaction;
    const previousStatus = transition?.previousStatus ?? previous_status ?? 'pending_user';
    const kind = stored?.kind ?? (updatedTransaction?.type === 'WITHDRAW' ? 'withdrawal' : 'deposit');

    if (!transition || transition.changed) {
      if (updatedTransaction) {
        await adminAuditService.recordRequest(req, {
          action: 'TRANSACTION_STATUS_UPDATE',
          targetEntity: `transaction:${id}`,
          before: { status: previousStatus },
          after: { status: updatedTransaction.status },
          metadata: { flow: 'sep24', reportedPreviousStatus: previous_status ?? null },
        });
        emitTransactionStatusUpdate(updatedTransaction.userId, {
          id: updatedTransaction.id,
          status: updatedTransaction.status,
          updated_at: updatedTransaction.updatedAt,
          stellar_transaction_id: updatedTransaction.stellarTxId,
        });
      }

      // Fan out to any wallets listening on GET /transaction/sse.
      try {
        await redis.publish(
          sep24StatusChannel(id),
          JSON.stringify({
            id,
            status,
            previous_status: previousStatus,
            claimable_balance_id: effectiveClaimableBalanceId,
            updated_at: new Date().toISOString(),
          }),
        );
      } catch {
        // SSE fan-out is best-effort; polling via GET /transaction still works.
      }
    }

    const isClaimableEvent = status.toLowerCase() === 'pending_external' || !!effectiveClaimableBalanceId;

    const webhookDelivery = callbackUrl
      ? await Sep24Service.notifyStatusChange({
          transactionId: id,
          kind,
          previousStatus,
          // Lower case, so a repeated status is recognised as a no-op.
          nextStatus: status.toLowerCase(),
          callbackUrl,
          claimableBalanceId: effectiveClaimableBalanceId,
          event: isClaimableEvent ? 'sep24.transaction.claimable' : 'sep24.transaction.status_changed',
          amount: stored?.amount ?? updatedTransaction?.amount,
          assetCode: stored?.assetCode ?? updatedTransaction?.assetCode,
          stellarTransactionId: updatedTransaction?.stellarTxId ?? undefined,
          externalTransactionId: updatedTransaction?.externalId ?? undefined,
        })
      : null;

    return res.json({
      id,
      status,
      previous_status: previousStatus,
      claimable_balance_id: effectiveClaimableBalanceId,
      webhook: webhookDelivery,
    });
  } catch (error) {
    return next(error);
  }
});

export default router;