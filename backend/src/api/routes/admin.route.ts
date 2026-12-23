import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { validate } from '../middleware/validate.middleware';
import { idParams, integerString, optionalString } from '../schemas/common.schemas';
import { requireRole } from '../middleware/auth.middleware';
import {
  switchNetworkSchema,
  patchTransactionSchema,
  passwordResetRequestSchema,
  passwordResetConfirmSchema,
  purgeCacheSchema,
  createFeeScheduleSchema,
  adminMfaConfirmSchema,
  adminLoginSchema,
} from './admin.schemas';
import {
  setupAdminMfa,
  confirmAdminMfa,
  loginAdmin,
} from '../controllers/admin.controller';
import { stellarService } from '../../services/stellar.service';
import { NetworkType } from '../../config/networks';
import { SEP31Service } from '../../services/sep31.service';
import { createCallbackNotifier } from '../../services/sep31CallbackNotifier';
import logger from '../../utils/logger';
import {
  AdminPasswordResetService,
  InvalidResetTokenError,
} from '../../services/admin-password-reset.service';
import { purgeTomlCache } from '../../services/indexer/toml.fetcher';
import adminAuditService, {
  AdminAuditAction,
  getAuditActor,
} from '../../services/admin-audit.service';
import {
  listNotificationDlqJobs,
  retryNotificationDlqJob,
  listWebhookDlqJobs,
  retryFailedWebhooks,
} from '../../config/queue';

const router = Router();
const adminPasswordResetService = new AdminPasswordResetService();

// Singleton service instance
const sep31Service = new SEP31Service(createCallbackNotifier());

// Admin RBAC: read endpoints accept every role, destructive ones need SUPER_ADMIN or OPS
const requireReadAccess = requireRole('SUPER_ADMIN', 'OPS', 'READ_ONLY');
const requireWriteAccess = requireRole('SUPER_ADMIN', 'OPS');

/**
 * @swagger
 * /api/admin/login:
 *   post:
 *     summary: Authenticate an admin user
 *     description: Logs in an admin with email and password. Requires a TOTP code (or single-use backup code) when MFA is enabled.
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - password
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *               password:
 *                 type: string
 *               totpCode:
 *                 type: string
 *                 description: 6-digit TOTP code or single-use backup code when MFA is enabled
 *               code:
 *                 type: string
 *                 description: Alias for totpCode
 *     responses:
 *       200:
 *         description: Admin authenticated successfully
 *       400:
 *         description: Invalid request payload
 *       401:
 *         description: Invalid credentials, MFA required, or invalid TOTP code
 */
router.post('/login', validate({ body: adminLoginSchema }), loginAdmin);

/**
 * @swagger
 * /api/admin/mfa/setup:
 *   post:
 *     summary: Initialize TOTP MFA setup for the authenticated admin
 *     description: Generates a Base32 TOTP secret, QR code data URL, and 10 single-use backup codes.
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: TOTP secret, QR code, and backup codes generated
 *       401:
 *         description: Authentication required
 */
router.post('/mfa/setup', requireReadAccess, setupAdminMfa);

/**
 * @swagger
 * /api/admin/mfa/confirm:
 *   post:
 *     summary: Verify first TOTP code and enable MFA for the authenticated admin
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - code
 *             properties:
 *               code:
 *                 type: string
 *                 description: 6-digit TOTP code from authenticator app
 *     responses:
 *       200:
 *         description: MFA verified and enabled
 *       400:
 *         description: Invalid or expired TOTP code
 *       401:
 *         description: Authentication required
 */
router.post('/mfa/confirm', requireReadAccess, validate({ body: adminMfaConfirmSchema }), confirmAdminMfa);

/**
 * @swagger
 * /admin/network:
 *   get:
 *     summary: Get current Stellar network
 *     tags: [Admin]
 *     responses:
 *       200:
 *         description: Current network type
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 network:
 *                   type: string
 *                   example: TESTNET
 */
router.get('/network', requireReadAccess, (req: Request, res: Response) => {
  res.json({ network: stellarService.getNetwork() });
});

/**
 * @swagger
 * /admin/network:
 *   post:
 *     summary: Switch Stellar network
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - network
 *             properties:
 *               network:
 *                 type: string
 *                 enum: [PUBLIC, TESTNET, FUTURENET]
 *     responses:
 *       200:
 *         description: Network switched successfully
 *       400:
 *         description: Invalid network type
 */
router.post('/network', requireWriteAccess, validate({ body: switchNetworkSchema }), async (req: Request, res: Response) => {
  const { network } = req.body;

  try {
    const previousNetwork = stellarService.getNetwork();
    stellarService.setNetwork(network as NetworkType);
    logger.info(`Switched to Stellar network: ${network}`);
    await adminAuditService.recordConfigChange({
      action: 'ADMIN_NETWORK_SWITCH',
      actor: getAuditActor(req),
      targetEntity: 'stellar_network',
      before: { network: previousNetwork },
      after: { network },
    });
    res.json({ message: `Switched to ${network} successfully`, network });
  } catch (error: any) {
    await adminAuditService.recordConfigChange({
      action: 'ADMIN_NETWORK_SWITCH',
      actor: getAuditActor(req),
      targetEntity: 'stellar_network',
      result: 'failure',
      metadata: { network, error: error.message },
    });
    res.status(500).json({ error: error.message });
  }
});

/**
 * @swagger
 * /api/admin/transactions/{id}:
 *   patch:
 *     summary: Update transaction status
 *     tags: [Admin]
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
 *             properties:
 *               status:
 *                 type: string
 *                 enum: [pending_sender, pending_stellar, pending_info_update, pending_receiver, pending_external, completed, error, refunded]
 *               stellar_transaction_id:
 *                 type: string
 *               external_transaction_id:
 *                 type: string
 *               amount_out:
 *                 type: string
 *               amount_fee:
 *                 type: string
 *     responses:
 *       200:
 *         description: Transaction status updated successfully
 */
router.patch('/transactions/:id', requireWriteAccess, validate({ params: idParams(), body: patchTransactionSchema }), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { status, stellar_transaction_id, external_transaction_id, amount_out, amount_fee } = req.body;

    const previous = await sep31Service.getTransaction(id);
    const updatedTransaction = await sep31Service.updateStatus(id, status, undefined, {
      stellarTxId: stellar_transaction_id,
      externalId: external_transaction_id,
      feeAmount: amount_fee,
    });

    await adminAuditService.recordConfigChange({
      action: 'ADMIN_TRANSACTION_STATUS_UPDATE',
      actor: getAuditActor(req),
      targetEntity: `transaction:${id}`,
      before: previous && {
        status: previous.status,
        stellar_transaction_id: previous.stellarTransactionId,
        external_transaction_id: previous.externalTransactionId,
        amount_fee: previous.amountFee,
      },
      // Only what updateStatus persists; fields left out of the request are unchanged.
      after: {
        status,
        stellar_transaction_id: stellar_transaction_id || previous?.stellarTransactionId,
        external_transaction_id: external_transaction_id || previous?.externalTransactionId,
        amount_fee: amount_fee || previous?.amountFee,
      },
    });

    res.json({ message: 'Transaction status updated successfully', transaction: updatedTransaction });
  } catch (error: any) {
    logger.error('Error updating transaction status', { error: error.message });
    await adminAuditService.recordConfigChange({
      action: 'ADMIN_TRANSACTION_STATUS_UPDATE',
      actor: getAuditActor(req),
      targetEntity: `transaction:${req.params.id}`,
      result: 'failure',
      metadata: { status: req.body?.status, error: error.message },
    });
    res.status(500).json({ error: error.message });
  }
});

/**
 * @swagger
 * /admin/password-reset/request:
 *   post:
 *     summary: Request admin password reset
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *     responses:
 *       200:
 *         description: Reset request accepted
 *       400:
 *         description: Invalid payload
 */
router.post('/password-reset/request', validate({ body: passwordResetRequestSchema }), async (req: Request, res: Response) => {
  try {
    await adminPasswordResetService.requestPasswordReset(req.body.email);
    return res.json({
      status: 'success',
      message: 'If an account exists for that email, a password reset link has been sent.',
    });
  } catch (error: any) {
    logger.error('Failed to request password reset', {
      message: error?.message,
    });
    return res.status(500).json({
      status: 'error',
      message: 'Unable to process password reset request.',
    });
  }
});

/**
 * @swagger
 * /admin/password-reset/confirm:
 *   post:
 *     summary: Confirm admin password reset
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - token
 *               - newPassword
 *             properties:
 *               token:
 *                 type: string
 *               newPassword:
 *                 type: string
 *                 minLength: 12
 *     responses:
 *       200:
 *         description: Password updated
 *       400:
 *         description: Invalid token or payload
 */
router.post('/password-reset/confirm', validate({ body: passwordResetConfirmSchema }), async (req: Request, res: Response) => {
  try {
    const adminId = await adminPasswordResetService.confirmPasswordReset(
      req.body.token,
      req.body.newPassword
    );

    await adminAuditService.recordConfigChange({
      action: 'ADMIN_PASSWORD_RESET_CONFIRM',
      actor: getAuditActor(req),
      targetEntity: `admin:${adminId}`,
    });

    return res.json({
      status: 'success',
      message: 'Password has been reset successfully.',
    });
  } catch (error: any) {
    await adminAuditService.recordConfigChange({
      action: 'ADMIN_PASSWORD_RESET_CONFIRM',
      actor: getAuditActor(req),
      targetEntity: 'admin_password',
      result: 'failure',
      metadata: { error: error?.message },
    });

    if (error instanceof InvalidResetTokenError) {
      return res.status(400).json({
        status: 'error',
        message: error.message,
      });
    }

    logger.error('Failed to confirm password reset', {
      message: error?.message,
    });
    return res.status(500).json({
      status: 'error',
      message: 'Unable to reset password.',
    });
  }
});

const adminTransactionsQuerySchema = z.object({
  page: z.string().optional().transform(v => parseInt(v || '1', 10)).pipe(z.number().min(1)),
  limit: z.string().optional().transform(v => parseInt(v || '10', 10)).pipe(z.number().min(1).max(100)),
});

/**
 * @swagger
 * /admin/transactions:
 *   get:
 *     summary: Get all transactions with pagination (Admin only)
 *     tags: [Admin]
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           minimum: 1
 *           default: 1
 *         description: Page number
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *           default: 10
 *         description: Items per page
 *     responses:
 *       200:
 *         description: A paginated list of transactions
 *       400:
 *         description: Invalid query parameters
 *       500:
 *         description: Internal server error
 */
router.get('/transactions', requireReadAccess, async (req: Request, res: Response) => {
  const parsed = adminTransactionsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({
      status: 'error',
      message: parsed.error.issues[0]?.message ?? 'Invalid query parameters',
    });
  }

  const { page, limit } = parsed.data;
  const skip = (page - 1) * limit;

  try {
    const [transactions, total] = await Promise.all([
      import('../../lib/prisma').then(m => m.default.transaction.findMany({
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip,
      })),
      import('../../lib/prisma').then(m => m.default.transaction.count()),
    ]);

    return res.json({
      status: 'success',
      data: {
        transactions,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      },
    });
  } catch (error: any) {
    logger.error('Failed to fetch admin transactions', { message: error?.message });
    return res.status(500).json({
      status: 'error',
      message: 'Unable to fetch transactions',
    });
  }
});

const purgeTomlCacheSchema = z.object({
  homeDomain: z.string().optional(),
});

/**
 * @swagger
 * /admin/cache/purge-toml:
 *   post:
 *     summary: Purge SEP-1 TOML cache
 *     tags: [Admin]
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               homeDomain:
 *                 type: string
 *                 description: Optional specific domain to purge. Omit to purge all entries.
 *     responses:
 *       200:
 *         description: Cache purged successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 purged:
 *                   type: integer
 *                   description: Number of cache entries removed
 */
router.post('/cache/purge-toml', requireWriteAccess, validate({ body: purgeCacheSchema }), async (req: Request, res: Response) => {
  const parsed = purgeTomlCacheSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      status: 'error',
      message: parsed.error.issues[0]?.message ?? 'Invalid request body',
    });
  }

  try {
    const purged = await purgeTomlCache(parsed.data.homeDomain);
    await adminAuditService.recordConfigChange({
      action: 'ADMIN_TOML_CACHE_PURGE',
      actor: getAuditActor(req),
      targetEntity: parsed.data.homeDomain ?? 'all',
      after: { purged },
    });
    res.json({ purged });
  } catch (error: any) {
    logger.error('Failed to purge TOML cache', { message: error?.message });
    await adminAuditService.recordConfigChange({
      action: 'ADMIN_TOML_CACHE_PURGE',
      actor: getAuditActor(req),
      targetEntity: parsed.data.homeDomain ?? 'all',
      result: 'failure',
      metadata: { error: error?.message },
    });
    res.status(500).json({ error: error.message });
  }
});

const auditLogsQuerySchema = z.object({
  action: optionalString('action', 64),
  actorId: optionalString('actorId', 128),
  targetEntity: optionalString('targetEntity'),
  requestId: optionalString('requestId', 128),
  result: z.enum(['success', 'failure'], 'result must be one of success, failure').optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  // Page size is capped at 200 by the service.
  limit: integerString('limit', { min: 1 }).optional(),
  offset: integerString('offset', { max: 2_147_483_647 }).optional(),
});

/**
 * @swagger
 * /admin/audit-log:
 *   get:
 *     summary: List administrative audit log entries (alias of /admin/audit-logs)
 *     tags: [Admin]
 *     description: Supports the same query parameters, including startDate/endDate range filtering.
 *     responses:
 *       200:
 *         description: Paginated list of audit log entries
 * /admin/audit-logs:
 *   get:
 *     summary: List administrative audit log entries
 *     tags: [Admin]
 *     parameters:
 *       - in: query
 *         name: action
 *         schema:
 *           type: string
 *         description: Filter by audit action
 *       - in: query
 *         name: actorId
 *         schema:
 *           type: string
 *       - in: query
 *         name: targetEntity
 *         schema:
 *           type: string
 *         description: Affected entity, e.g. `transaction:42`
 *       - in: query
 *         name: requestId
 *         schema:
 *           type: string
 *         description: X-Request-Id of the originating request
 *       - in: query
 *         name: result
 *         schema:
 *           type: string
 *           enum: [success, failure]
 *       - in: query
 *         name: startDate
 *         schema:
 *           type: string
 *           format: date-time
 *       - in: query
 *         name: endDate
 *         schema:
 *           type: string
 *           format: date-time
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *       - in: query
 *         name: offset
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Paginated list of audit log entries
 *       400:
 *         description: Invalid query parameters
 */
router.get(['/audit-log', '/audit-logs'], requireReadAccess, async (req: Request, res: Response) => {
  const parsed = auditLogsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({
      status: 'error',
      message: parsed.error.issues[0]?.message ?? 'Invalid query parameters',
    });
  }

  const { action, startDate, endDate, limit, offset, ...filters } = parsed.data;
  const parsedStartDate = startDate ? new Date(startDate) : undefined;
  const parsedEndDate = endDate ? new Date(endDate) : undefined;

  if ((startDate && isNaN(parsedStartDate!.getTime())) || (endDate && isNaN(parsedEndDate!.getTime()))) {
    return res.status(400).json({ status: 'error', message: 'Invalid date format' });
  }

  try {
    const result = await adminAuditService.listAuditLogs({
      action: action as AdminAuditAction | undefined,
      ...filters,
      startDate: parsedStartDate,
      endDate: parsedEndDate,
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined,
    });

    res.json({
      status: 'success',
      data: result.entries,
      pagination: {
        total: result.total,
        limit: result.limit,
        offset: result.offset,
      },
    });
  } catch (error: any) {
    logger.error('Failed to fetch admin audit logs', { message: error?.message });
    res.status(500).json({ status: 'error', message: 'Failed to fetch audit logs' });
  }
});

/**
 * @swagger
 * /admin/audit-logs/verify:
 *   get:
 *     summary: Recompute the audit log hash chain
 *     description: Reports the first entry that was altered, removed or reordered, if any.
 *     tags: [Admin]
 *     responses:
 *       200:
 *         description: Verification result (`valid`, `entries`, `brokenAt`, `headHash`)
 */
router.get('/audit-logs/verify', requireReadAccess, async (_req: Request, res: Response) => {
  try {
    const status = await adminAuditService.verifyChain();
    if (!status.valid) {
      logger.error('Audit log hash chain is broken', { brokenAt: status.brokenAt });
    }
    res.json({ status: 'success', data: status });
  } catch (error: any) {
    logger.error('Failed to verify audit log chain', { message: error?.message });
    res.status(500).json({ status: 'error', message: 'Failed to verify audit logs' });
  }
});

/**
 * @swagger
 * /api/admin/queues/notification-dlq:
 *   get:
 *     summary: List dead-lettered notification jobs
 *     description: Returns notification jobs that exhausted their retries and were moved to the notification-dlq queue.
 *     tags: [Admin]
 *     parameters:
 *       - in: query
 *         name: start
 *         schema:
 *           type: integer
 *           minimum: 0
 *           default: 0
 *       - in: query
 *         name: end
 *         schema:
 *           type: integer
 *           minimum: 0
 *           default: 49
 *     responses:
 *       200:
 *         description: Dead-lettered notification jobs
 *       400:
 *         description: Invalid query parameters
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
const dlqListQuerySchema = z.object({
  start: z.coerce.number().int().min(0).default(0),
  end: z.coerce.number().int().min(0).default(49),
});

router.get('/queues/notification-dlq', requireReadAccess, async (req: Request, res: Response) => {
  const parsed = dlqListQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({
      status: 'error',
      message: parsed.error.issues[0]?.message ?? 'Invalid query parameters',
    });
  }

  try {
    const jobs = await listNotificationDlqJobs(parsed.data.start, parsed.data.end);
    res.json({
      status: 'success',
      data: jobs.map((job) => ({ id: job.id, ...job.data })),
    });
  } catch (error: any) {
    logger.error('Failed to list notification DLQ jobs', { message: error?.message });
    res.status(500).json({ status: 'error', message: 'Failed to list notification DLQ jobs' });
  }
});

/**
 * @swagger
 * /api/admin/queues/notification-dlq/{jobId}/retry:
 *   post:
 *     summary: Retry a dead-lettered notification job
 *     description: Re-enqueues the job on the notifications queue and removes it from the DLQ.
 *     tags: [Admin]
 *     parameters:
 *       - in: path
 *         name: jobId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Job re-enqueued
 *       404:
 *         description: DLQ job not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/queues/notification-dlq/:jobId/retry', requireWriteAccess, validate({ params: idParams('jobId') }), async (req: Request, res: Response) => {
  try {
    const retried = await retryNotificationDlqJob(req.params.jobId);
    if (!retried) {
      await adminAuditService.recordConfigChange({
        action: 'ADMIN_NOTIFICATION_DLQ_RETRY',
        actor: getAuditActor(req),
        targetEntity: `notification_dlq_job:${req.params.jobId}`,
        result: 'failure',
        metadata: { error: 'DLQ job not found' },
      });
      return res.status(404).json({ status: 'error', message: 'DLQ job not found' });
    }
    logger.info('Retried notification DLQ job', { dlqJobId: req.params.jobId, jobId: retried.id });
    await adminAuditService.recordConfigChange({
      action: 'ADMIN_NOTIFICATION_DLQ_RETRY',
      actor: getAuditActor(req),
      targetEntity: `notification_dlq_job:${req.params.jobId}`,
      after: { jobId: retried.id },
    });
    res.json({ status: 'success', data: { jobId: retried.id } });
  } catch (error: any) {
    logger.error('Failed to retry notification DLQ job', { message: error?.message });
    await adminAuditService.recordConfigChange({
      action: 'ADMIN_NOTIFICATION_DLQ_RETRY',
      actor: getAuditActor(req),
      targetEntity: `notification_dlq_job:${req.params.jobId}`,
      result: 'failure',
      metadata: { error: error?.message },
    });
    res.status(500).json({ status: 'error', message: 'Failed to retry notification DLQ job' });
  }
});

/**
 * @swagger
 * /api/admin/webhooks/retry-failed:
 *   post:
 *     summary: Redeliver failed webhook jobs from the dead-letter queue
 *     description: Re-enqueues a single dead-lettered webhook (jobId) or a batch of them (limit).
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: false
 *             properties:
 *               jobId:
 *                 type: string
 *               limit:
 *                 type: integer
 *                 minimum: 1
 *                 maximum: 100
 *     responses:
 *       200:
 *         description: Webhook jobs re-enqueued
 *       400:
 *         description: Invalid request payload
 *       404:
 *         description: DLQ job not found
 */
const webhookRetryFailedSchema = z
  .object({
    jobId: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(100).default(50),
  })
  .strict();

router.post(
  '/webhooks/retry-failed',
  requireWriteAccess,
  validate({ body: webhookRetryFailedSchema }),
  async (req: Request, res: Response) => {
    const { jobId, limit } = req.body as z.infer<typeof webhookRetryFailedSchema>;
    try {
      const retried = await retryFailedWebhooks(jobId, limit);
      if (jobId && retried.length === 0) {
        return res.status(404).json({ status: 'error', message: 'DLQ job not found' });
      }
      await adminAuditService.recordConfigChange({
        action: 'ADMIN_WEBHOOK_DLQ_RETRY',
        actor: getAuditActor(req),
        targetEntity: jobId ? `webhook_dlq_job:${jobId}` : 'webhook_dlq',
        after: { retried },
      });
      return res.json({ status: 'success', data: { retried, count: retried.length } });
    } catch (error: any) {
      logger.error('Failed to retry webhook DLQ jobs', { message: error?.message });
      return res.status(500).json({ status: 'error', message: 'Failed to retry webhook DLQ jobs' });
    }
  }
);

/**
 * @swagger
 * /api/admin/webhooks/dlq:
 *   get:
 *     summary: List dead-lettered webhook jobs
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Dead-lettered webhook jobs
 */
router.get('/webhooks/dlq', requireReadAccess, async (_req: Request, res: Response) => {
  try {
    const jobs = await listWebhookDlqJobs();
    return res.json({
      status: 'success',
      data: jobs.map((job) => ({ id: job.id, ...job.data })),
    });
  } catch (error: any) {
    logger.error('Failed to list webhook DLQ jobs', { message: error?.message });
    return res.status(500).json({ status: 'error', message: 'Failed to list webhook DLQ jobs' });
  }
});

/**
 * @swagger
 * /api/admin/fees/schedule:
 *   post:
 *     summary: Add new fee schedule version with future effective date
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - assetCode
 *               - feeType
 *               - effectiveFrom
 *             properties:
 *               assetCode:
 *                 type: string
 *                 example: USDC
 *               feeType:
 *                 type: string
 *                 enum: [flat, percentage, tiered]
 *                 example: flat
 *               feeFixed:
 *                 type: number
 *                 example: 0.5
 *               feePercent:
 *                 type: number
 *                 example: 0.005
 *               feeMinimum:
 *                 type: number
 *                 example: 0.5
 *               effectiveFrom:
 *                 type: string
 *                 format: date-time
 *     responses:
 *       201:
 *         description: Fee schedule created successfully
 *       400:
 *         description: Validation error or non-future date
 */
router.post('/fees/schedule', requireWriteAccess, validate({ body: createFeeScheduleSchema }), async (req: Request, res: Response) => {
  try {
    const { default: prisma } = await import('../../lib/prisma');
    const { assetCode, feeType, feeFixed, feePercent, feeMinimum, effectiveFrom, effective_from } = req.body;
    const effectiveDate = new Date(effectiveFrom || effective_from);

    const schedule = await prisma.feeSchedule.create({
      data: {
        assetCode,
        feeType,
        feeFixed: feeFixed ?? 0,
        feePercent: feePercent ?? 0,
        feeMinimum: feeMinimum ?? 0,
        effectiveFrom: effectiveDate,
      },
    });

    await adminAuditService.recordConfigChange({
      action: 'ADMIN_FEE_SCHEDULE_CREATE',
      actor: getAuditActor(req),
      targetEntity: `fee_schedule:${schedule.id}`,
      after: schedule,
    });

    res.status(201).json({
      status: 'success',
      data: schedule,
    });
  } catch (error: any) {
    logger.error('Failed to create fee schedule', { error: error.message });
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: error.message || 'Failed to create fee schedule',
      },
    });
  }
});

// Alias for plural endpoint
router.post('/fee-schedules', requireWriteAccess, validate({ body: createFeeScheduleSchema }), async (req: Request, res: Response) => {
  try {
    const { default: prisma } = await import('../../lib/prisma');
    const { assetCode, feeType, feeFixed, feePercent, feeMinimum, effectiveFrom, effective_from } = req.body;
    const effectiveDate = new Date(effectiveFrom || effective_from);

    const schedule = await prisma.feeSchedule.create({
      data: {
        assetCode,
        feeType,
        feeFixed: feeFixed ?? 0,
        feePercent: feePercent ?? 0,
        feeMinimum: feeMinimum ?? 0,
        effectiveFrom: effectiveDate,
      },
    });

    await adminAuditService.recordConfigChange({
      action: 'ADMIN_FEE_SCHEDULE_CREATE',
      actor: getAuditActor(req),
      targetEntity: `fee_schedule:${schedule.id}`,
      after: schedule,
    });

    res.status(201).json({
      status: 'success',
      data: schedule,
    });
  } catch (error: any) {
    logger.error('Failed to create fee schedule', { error: error.message });
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: error.message || 'Failed to create fee schedule',
      },
    });
  }
});

/**
 * @swagger
 * /api/admin/fees/schedules:
 *   get:
 *     summary: List versioned fee schedules
 *     tags: [Admin]
 *     parameters:
 *       - in: query
 *         name: asset
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: List of fee schedules
 */
router.get('/fees/schedules', requireReadAccess, async (req: Request, res: Response) => {
  try {
    const { default: prisma } = await import('../../lib/prisma');
    const asset = req.query.asset as string | undefined;
    const schedules = await prisma.feeSchedule.findMany({
      where: asset ? { assetCode: asset.toUpperCase() } : undefined,
      orderBy: { effectiveFrom: 'desc' },
    });

    res.json({
      status: 'success',
      data: schedules,
    });
  } catch (error: any) {
    logger.error('Failed to list fee schedules', { error: error.message });
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: error.message || 'Failed to list fee schedules',
      },
    });
  }
});

export default router;