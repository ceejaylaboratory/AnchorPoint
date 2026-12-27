/**
 * Batch Payment Routes
 * 
 * API routes for batch payment operations
 */

import { Router } from 'express';
import {
  executeBatchPayments,
  executeChunkedBatchPayments,
  retryFailedPayments,
} from '../controllers/batch.controller';
import { validate } from '../middleware/validate.middleware';
import {
  batchPaymentsBodySchema,
  chunkedBatchPaymentsBodySchema,
  retryPaymentsBodySchema,
} from '../schemas/payments.schemas';
import { authMiddleware } from '../middleware/auth.middleware';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Batch Payments
 *   description: Batch payment operations for reducing Stellar network fees
 */

// All batch payment routes require authentication
router.use(authMiddleware);

/**
 * POST /api/batch/payments
 * Execute multiple payments in a single Stellar transaction
 */
router.post('/payments', validate({ body: batchPaymentsBodySchema }, { extra: { success: false } }), executeBatchPayments);

/**
 * POST /api/batch/payments/chunked
 * Split large payment lists into multiple batches
 */
router.post('/payments/chunked', validate({ body: chunkedBatchPaymentsBodySchema }, { extra: { success: false } }), executeChunkedBatchPayments);

/**
 * POST /api/batch/payments/retry
 * Retry failed payment operations
 */
router.post('/payments/retry', validate({ body: retryPaymentsBodySchema }, { extra: { success: false } }), retryFailedPayments);

export default router;
