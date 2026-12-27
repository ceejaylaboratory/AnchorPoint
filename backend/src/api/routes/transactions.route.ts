import { Router, Response } from 'express';
import { z } from 'zod';
import prisma from '../../lib/prisma';
import { authMiddleware, AuthRequest } from '../middleware/auth.middleware';
import { validate } from '../middleware/validate.middleware';
import { idParams } from '../schemas/common.schemas';
import { stellarService } from '../../services/stellar.service';
import { submissionLimiter } from '../middleware/rate-limit.middleware';
import { emitTxUpdated, emitTransactionStatusUpdate } from '../../lib/socket';
import adminAuditService from '../../services/admin-audit.service';


const router = Router();

const querySchema = z.object({
  page: z.string().optional().transform(v => parseInt(v || '1', 10)).pipe(z.number().min(1)),
  limit: z.string().optional().transform(v => parseInt(v || '10', 10)).pipe(z.number().min(1).max(50)),
  assetCode: z.string().max(12).optional(),
  sender: z.string().max(64).optional(),
  receiver: z.string().max(64).optional(),
  memo: z.string().max(88).optional(),
  cursor: z.string().max(128).optional(),
});

const submitSchema = z.strictObject({
  xdr: z.string().min(1, 'Transaction XDR is required').max(100_000, 'Transaction XDR is too large'),
});



/**
 * @swagger
 * /api/transactions:
 *   get:
 *     summary: Get transaction history
 *     description: Fetches transaction history for the authenticated user with pagination support.
 *     tags: [Transactions]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           minimum: 1
 *           default: 1
 *         description: Page number for pagination
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 50
 *           default: 10
 *         description: Number of items per page
 *       - in: query
 *         name: assetCode
 *         schema:
 *           type: string
 *         description: Filter transactions by asset code (e.g., USDC, BTC)
 *       - in: query
 *         name: sender
 *         schema:
 *           type: string
 *         description: Search for transactions with matching sender metadata in indexed events
 *       - in: query
 *         name: receiver
 *         schema:
 *           type: string
 *         description: Search for transactions with matching receiver metadata in indexed events
 *       - in: query
 *         name: memo
 *         schema:
 *           type: string
 *         description: Search for transactions by memo or indexed event text
 *     responses:
 *       200:
 *         description: Transaction history retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: success
 *                 data:
 *                   type: object
 *                   properties:
 *                     transactions:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/Transaction'
 *                     pagination:
 *                       $ref: '#/components/schemas/Pagination'
 *       401:
 *         description: Unauthorized - Invalid or missing authentication token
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
router.get('/', authMiddleware, validate({ query: querySchema }), async (req: AuthRequest, res: Response) => {
  const { page, limit, assetCode, sender, receiver, memo, cursor } = req.query as unknown as {
    page: number;
    limit: number;
    assetCode?: string;
    sender?: string;
    receiver?: string;
    memo?: string;
    cursor?: string;
  };
  const publicKey = req.user!.publicKey;

  try {
    const user = await prisma.user.findUnique({ where: { publicKey } });
    if (!user) {
      return res.status(404).json({ status: 'error', message: 'User not found' });
    }

    // Parameterized equivalent of the previous LIKE search on indexed events.
    // Uses Prisma `contains` filters so user-supplied values are bound as
    // parameters instead of interpolated into raw SQL.
    const eventAndClauses: any[] = [];
    if (sender) {
      eventAndClauses.push({ OR: [{ topics: { contains: sender } }, { value: { contains: sender } }] });
    }

    if (receiver) {
      eventAndClauses.push({ OR: [{ topics: { contains: receiver } }, { value: { contains: receiver } }] });
    }

    if (memo) {
      eventAndClauses.push({ OR: [{ topics: { contains: memo } }, { value: { contains: memo } }] });
    }

    let matchingTxHashes: string[] = [];

    if (eventAndClauses.length > 0) {
      const eventRows = await prisma.contractEvent.findMany({
        where: { AND: eventAndClauses },
        select: { txHash: true },
        distinct: ['txHash'],
      });

      matchingTxHashes = [...new Set(eventRows.map((row) => row.txHash).filter(Boolean))];
      if (matchingTxHashes.length === 0) {
        return res.json({
          status: 'success',
          data: {
            transactions: [],
            pagination: { total: 0, page, limit, totalPages: 0 },
          },
        });
      }
    }

    const whereClause: any = {
      userId: user.id,
      ...(assetCode && { assetCode }),
      ...(matchingTxHashes.length > 0 ? { stellarTxId: { in: matchingTxHashes } } : {}),
    };

    const skip = (page - 1) * limit;

    const [transactions, total] = await Promise.all([
      prisma.transaction.findMany({
        where: whereClause,
        orderBy: {
          createdAt: 'desc',
        },
        take: limit,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : { skip }),
      }),
      prisma.transaction.count({
        where: whereClause,
      }),
    ]);

    res.json({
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
  } catch (error) {
    console.error('Error fetching transactions:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to fetch transaction history',
    });
  }
});

/**
 * @swagger
 * /api/transactions/submit:
 *   post:
 *     summary: Submit a pre-signed transaction
 *     description: Validates and submits a pre-signed Stellar transaction XDR to the network.
 *     tags: [Transactions]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - xdr
 *             properties:
 *               xdr:
 *                 type: string
 *                 description: Base64 encoded transaction XDR
 *     responses:
 *       200:
 *         description: Transaction submitted successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: success
 *                 data:
 *                   type: object
 *                   properties:
 *                     hash:
 *                       type: string
 *                     ledger:
 *                       type: number
 *       400:
 *         description: Invalid transaction or disallowed operation
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       429:
 *         description: Rate limit exceeded
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/submit', authMiddleware, submissionLimiter, validate({ body: submitSchema }), async (req: AuthRequest, res: Response) => {
  const { xdr } = req.body;

  try {
    const result = await stellarService.submitTransaction(xdr);
    await adminAuditService.recordRequest(req, {
      action: 'PAYMENT_SUBMIT',
      targetEntity: `stellar_transaction:${result.hash}`,
      metadata: { operation: 'submit_xdr', ledger: result.ledger },
    });
    res.json({
      status: 'success',
      data: {
        hash: result.hash,
        ledger: result.ledger,
      },
    });
  } catch (error: any) {
    res.status(400).json({
      status: 'error',
      message: error.message,
    });
  }
});

const statusUpdateSchema = z.object({
  status: z.enum(['PENDING', 'COMPLETED', 'FAILED']),
});

/**
 * @swagger
 * /api/transactions/{id}/status:
 *   patch:
 *     summary: Update transaction status
 *     description: Updates the status of a transaction and emits a real-time WebSocket event.
 *     tags: [Transactions]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Transaction ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - status
 *             properties:
 *               status:
 *                 type: string
 *                 enum: [PENDING, COMPLETED, FAILED]
 *     responses:
 *       200:
 *         description: Transaction status updated successfully
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Transaction not found
 *       409:
 *         description: The transaction is managed by the SEP-24 flow
 */
router.patch('/:id/status', authMiddleware, validate({ params: idParams(), body: statusUpdateSchema }), async (req: AuthRequest, res: Response) => {
  const { id } = req.params;
  const { status } = req.body as { status: string };
  const publicKey = req.user!.publicKey;

  try {
    const user = await prisma.user.findUnique({ where: { publicKey } });
    if (!user) {
      return res.status(404).json({ status: 'error', message: 'User not found' });
    }

    const existing = await prisma.transaction.findFirst({ where: { id, userId: user.id } });
    if (!existing) {
      return res.status(404).json({ status: 'error', message: 'Transaction not found' });
    }

    // SEP-24 transactions follow a state machine that this endpoint would bypass.
    if (existing.sep24RequestKey) {
      return res.status(409).json({
        status: 'error',
        code: 'SEP24_STATUS_MANAGED',
        message: 'The status of a SEP-24 transaction cannot be changed through this endpoint',
      });
    }

    const tx = await prisma.transaction.update({
      where: { id },
      data: { status },
    });

    await adminAuditService.recordRequest(req, {
      action: 'TRANSACTION_STATUS_UPDATE',
      targetEntity: `transaction:${id}`,
      before: { status: existing.status },
      after: { status: tx.status },
    });

    emitTxUpdated({ id: tx.id, status: tx.status, assetCode: tx.assetCode, amount: tx.amount, type: tx.type });
    emitTransactionStatusUpdate([tx.userId, user.id, user.publicKey], {
      id: tx.id,
      status: tx.status,
      updated_at: tx.updatedAt,
      stellar_transaction_id: tx.stellarTxId,
    });

    return res.json({ status: 'success', data: tx });
  } catch (error) {
    console.error('Error updating transaction status:', error);
    return res.status(500).json({ status: 'error', message: 'Failed to update transaction status' });
  }
});

export default router;
