import { Router, Request, Response } from 'express';
import { RedisService } from '../../services/redis.service';
import { getChallenge, getToken, refreshToken } from '../controllers/auth.controller';
import { sep10ChallengeLimiter } from '../middleware/rate-limit.middleware';
import { sepFlowMetricsMiddleware } from '../middleware/sep-flow-metrics.middleware';
import { validate } from '../middleware/validate.middleware';
import {
  authBodySchema,
  challengeQuerySchema,
  refreshBodySchema,
  tokenBodySchema,
} from '../schemas/auth.schemas';
import { revokeToken } from '../../services/jwt-blacklist.service';

const challengeLimiter = (req: Request, res: Response, next: any) =>
  typeof sep10ChallengeLimiter === 'function' ? sep10ChallengeLimiter(req, res, next) : next();

const router = Router();

router.use(sepFlowMetricsMiddleware('sep10'));

// Mock Redis client for demonstration
// In a real implementation, you would inject the actual Redis client
// In-memory fallback Redis client when an external Redis client is not injected
const memoryStore = new Map<string, string>();
const mockRedisClient = {
  get: async (key: string) => memoryStore.get(key) ?? null,
  set: async (key: string, value: string) => {
    memoryStore.set(key, value);
    return 'OK';
  },
  del: async (key: string) => (memoryStore.delete(key) ? 1 : 0),
  expire: async () => 1
};

export const redisService = new RedisService(mockRedisClient);

// Explicitly handle CORS pre-flight for SEP-10 endpoints to ensure
// external web wallets can perform OPTIONS pre-flight checks.
router.options('/', (req: Request, res: Response) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  return res.sendStatus(204);
});

router.options('/token', (req: Request, res: Response) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  return res.sendStatus(204);
});

router.options('/auth', (req: Request, res: Response) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  return res.sendStatus(204);
});

router.options('/refresh', (req: Request, res: Response) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  return res.sendStatus(204);
});

/**
 * @swagger
 * /auth:
 *   post:
 *     summary: SEP-10 Challenge Endpoint
 *     description: Generates a SEP-10 challenge transaction for client authentication with multi-key support
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - account
 *             properties:
 *               account:
 *                 type: string
 *                 description: Stellar account public key
 *                 example: GXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX
 *               multiKey:
 *                 type: boolean
 *                 description: Enable multi-key authentication
 *                 default: false
 *               signers:
 *                 type: array
 *                 description: List of signers for multi-key authentication
 *                 items:
 *                   type: object
 *                   properties:
 *                     publicKey:
 *                       type: string
 *                       description: Signer public key
 *                     weight:
 *                       type: number
 *                       description: Signer weight
 *                     signed:
 *                       type: boolean
 *                       description: Whether signer has signed
 *               threshold:
 *                 type: string
 *                 enum: [low, medium, high]
 *                 description: Authentication threshold level
 *                 default: medium
 *               home_domain:
 *                 type: string
 *                 description: Home domain for the challenge
 *               client_domain:
 *                 type: string
 *                 description: Client domain
 *     responses:
 *       200:
 *         description: Challenge transaction generated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 transaction:
 *                   type: string
 *                   description: Base64 encoded challenge transaction
 *                 network_passphrase:
 *                   type: string
 *                   description: Stellar network passphrase
 *                 multiKeyChallenge:
 *                   type: object
 *                   description: Multi-key challenge requirements
 *                   properties:
 *                     requiredSigners:
 *                       type: number
 *                       description: Number of signers required
 *                     threshold:
 *                       type: string
 *                       description: Authentication threshold
 *                     signers:
 *                       type: array
 *                       description: Signer information
 *       400:
 *         description: Invalid request parameters
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/', challengeLimiter, validate({ query: challengeQuerySchema, body: authBodySchema }), async (req: Request, res: Response) => {
  if (typeof req.body?.transaction === 'string' && !req.body?.account && !req.query?.account) {
    return getToken(req, res, redisService);
  }
  return getChallenge(req, res, redisService);
});

/**
 * @swagger
 * /auth:
 *   get:
 *     summary: SEP-10 Challenge Endpoint (GET)
 *     description: Generates a SEP-10 challenge transaction. Account is supplied as a query parameter.
 *     tags: [Auth]
 *     parameters:
 *       - in: query
 *         name: account
 *         required: true
 *         schema:
 *           type: string
 *         description: Stellar account public key
 *     responses:
 *       200:
 *         description: Challenge transaction generated
 *       400:
 *         description: Invalid request parameters
 */
router.get('/', challengeLimiter, validate({ query: challengeQuerySchema }), async (req: Request, res: Response) => {
  return getChallenge(req, res, redisService);
});

/**
 * @swagger
 * /auth/token:
 *   post:
 *     summary: SEP-10 Token Endpoint
 *     description: Validates a signed challenge transaction and returns a JWT token with multi-key support
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - transaction
 *             properties:
 *               transaction:
 *                 type: string
 *                 description: Signed SEP-10 challenge transaction XDR
 *               signatures:
 *                 type: array
 *                 description: Multi-key signatures for authentication
 *                 items:
 *                   type: object
 *                   properties:
 *                     publicKey:
 *                       type: string
 *                       description: Signer public key
 *                     signature:
 *                       type: string
 *                       description: Signature data
 *                     weight:
 *                       type: number
 *                       description: Signer weight
 *               threshold:
 *                 type: string
 *                 enum: [low, medium, high]
 *                 description: Authentication threshold level
 *                 default: medium
 *               client_signature:
 *                 type: string
 *                 description: Client signature (for single-key auth)
 *     responses:
 *       200:
 *         description: Authentication successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 token:
 *                   type: string
 *                   description: JWT authentication token
 *                 type:
 *                   type: string
 *                   description: Token type
 *                   enum: [bearer]
 *                 expires_in:
 *                   type: number
 *                   description: Token expiration time in seconds
 *                 authLevel:
 *                   type: string
 *                   description: Authentication level achieved
 *                   enum: [partial, medium, full]
 *                 signers:
 *                   type: array
 *                   description: List of signer public keys
 *                   items:
 *                     type: string
 *       400:
 *         description: Invalid or expired challenge
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         description: Invalid signature
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/token', validate({ body: tokenBodySchema }), async (req: Request, res: Response) => {
  return getToken(req, res, redisService);
});

/**
 * @swagger
 * /sep10/auth:
 *   post:
 *     summary: SEP-10 Auth Token Endpoint
 *     description: Validates a signed SEP-10 challenge transaction and returns access_token (15 min TTL) and refresh_token (7 day TTL)
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - transaction
 *             properties:
 *               transaction:
 *                 type: string
 *                 description: Signed SEP-10 challenge transaction XDR
 *     responses:
 *       200:
 *         description: Authentication successful
 *       400:
 *         description: Invalid or expired challenge
 */
router.post('/auth', validate({ query: challengeQuerySchema, body: authBodySchema }), async (req: Request, res: Response) => {
  if (typeof req.body?.account === 'string' || typeof req.query?.account === 'string') {
    return getChallenge(req, res, redisService);
  }
  return getToken(req, res, redisService);
});

/**
 * @swagger
 * /auth/refresh:
 *   post:
 *     summary: SEP-10 Token Refresh Endpoint
 *     description: Rotates a valid refresh token and returns a new access/refresh token pair; invalidates the old refresh token
 *     tags: [Auth]
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               refresh_token:
 *                 type: string
 *                 description: Refresh token issued during authentication or prior refresh
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Token successfully refreshed
 *       401:
 *         description: Invalid, expired, or reused refresh token
 */
router.post('/refresh', validate({ body: refreshBodySchema }), async (req: Request, res: Response) => {
  return refreshToken(req, res, redisService);
});

/**
 * @swagger
 * /auth/logout:
 *   post:
 *     summary: Logout and revoke JWT token
 *     description: Revokes the current JWT token so it can no longer be used for authentication.
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Token successfully revoked
 *       401:
 *         description: Invalid or missing token
 */
router.post('/logout', async (req: Request, res: Response) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or invalid Authorization header' });
  }
  const token = authHeader.split(' ')[1];
  try {
    const jwt = require('jsonwebtoken');
    const decoded = jwt.verify(token, process.env.JWT_SECRET || '') as any;
    const expiresIn = decoded.exp ? decoded.exp - Math.floor(Date.now() / 1000) : 3600;
    await revokeToken(redisService, token, Math.max(expiresIn, 1));
    return res.json({ message: 'Token revoked successfully' });
  } catch (err) {
    return res.status(401).json({ error: 'Invalid token' });
  }
});

export default router;
