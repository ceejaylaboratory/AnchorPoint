// Must be the first import so OpenTelemetry instruments http/express/ioredis (#1201).
import { shutdownTracing } from './utils/tracing';
import dns from 'dns';
import http from 'http';
import express, { Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { config, hydrateEncryptedConfigSecrets } from './config/env';
import { swaggerSpec } from './config/swagger';
import logger from './utils/logger';
import transactionsRouter from './api/routes/transactions.route';
import adminRouter from './api/routes/admin.route';
import sep24Router from './api/routes/sep24.route';
import sep12Router from './api/routes/sep12.route';
import sep6Router from './api/routes/sep6.route';
import sep38Router from './api/routes/sep38.route';
import sep40Router from './api/routes/sep40.route';
import infoRouter from './api/routes/info.route';
import { getInfo } from './api/controllers/info.controller';
import metricsRouter from './api/routes/metrics.route';
import relayerRouter from './api/routes/relayer.route';
import recurringPaymentsRouter from './api/routes/recurring-payments.route';
import configRouter from './api/routes/config.route';
import multisigRouter from './api/routes/multisig.route';
import sep31Router from './api/routes/sep31.route';

import authRouter from './api/routes/auth.route';
import { errorHandler } from './api/middleware/error-handler.middleware';
import { apiVersionMiddleware, legacyApiDeprecationMiddleware } from './api/middleware/api-version.middleware';
import { metricsMiddleware, connectionTracker } from './api/middleware/metrics.middleware';
import { securityHeadersMiddleware } from './api/middleware/security-headers.middleware';
import { sanitizeRequestMiddleware } from './api/middleware/sanitize.middleware';
import { sanitizationMiddleware } from './api/middleware/sanitization.middleware';
import { tracingMiddleware } from './api/middleware/tracing.middleware';
import configService from './services/config.service';
import { stellarService } from './services/stellar.service';
import feeReportRouter from './api/routes/fee-report.route';
import feeRouter from './api/routes/fee.route';
import { feeReportScheduler } from './workers/fee-report.scheduler';
import eventRouter from './api/routes/event.route';
import notificationsRouter from './api/routes/notifications.route';
import { publicLimiter, authLimiter } from './api/middleware/rate-limit.middleware';
import { notificationService } from './services/notification.service';
import { createEmailProvider, createSmsProvider, createPushProvider } from './lib/notifications/providers';
import { NotificationType } from './services/notification.service';
import { validateKmsConfigOnStartup, verifyDecryptionCapabilityOnStartup, getKeyManagementService } from './lib/key-management.service';
import queueDashboardRouter, { dashboardQueues } from './api/routes/queue-dashboard.route';
import prisma from './lib/prisma';
import { redis, startRedisMonitor, stopRedisMonitor } from './lib/redis';
import { validateStorageConfigOnStartup } from './services/storage-provider.service';
import { uploadExpiryScheduler } from './workers/upload-expiry.scheduler';
import { dbMetricsScheduler } from './workers/db-metrics.scheduler';
import { databaseHealthService } from './services/database-health.service';
import { transactionReconcileScheduler } from './workers/transaction-reconcile.scheduler';
import { multisigReconcileScheduler } from './workers/multisig-reconcile.scheduler';
import { initSocket } from './lib/socket';
import { kycExpiryScheduler } from './workers/kyc-expiry.scheduler';
import { dataRetentionScheduler } from './workers/data-retention.scheduler';
import { cleanupWorker } from './workers/cleanup.worker';
import { feeReportWorker } from './workers/fee-report.worker';
import contractQueueService from './services/contract-queue.service';
import { checkMigrationsOnStartup } from './services/migration-check.service';
import { notifyServerStarted } from './services/startup-notify.service';
import * as Sentry from '@sentry/node';
import { httpRequestsTotal } from './utils/metrics';

// Prefer IPv4 for DNS resolution. Docker's embedded DNS can stall on AAAA lookups
// for container hostnames (stellar-core, soroban-rpc), causing ETIMEDOUT/ENOTFOUND
// errors. Setting this before any HTTP client is created avoids the IPv6 penalty.
dns.setDefaultResultOrder('ipv4first');

// Hostnames served by the local Docker network that are prone to intermittent
// DNS resolution failures. Outbound requests to these hosts are retried.
const DOCKER_DNS_HOSTS = ['stellar-core', 'soroban-rpc'];

function isDockerDnsHost(hostname: string | undefined | null): boolean {
  if (!hostname) {
    return false;
  }
  const normalized = hostname.toLowerCase();
  return DOCKER_DNS_HOSTS.some((host) => normalized === host || normalized.startsWith(`${host}.`));
}

/**
 * Wrap an outbound HTTP request so transient DNS failures (ENOTFOUND, EAI_AGAIN,
 * ETIMEDOUT) against local Docker hostnames are retried with backoff.
 */
function withDnsRetry<T extends http.Agent>(agent: T, maxRetries = 3): T {
  const originalCreateConnection = agent.createConnection.bind(agent);

  agent.createConnection = ((options: Record<string, unknown>, callback?: (...args: unknown[]) => void) => {
    const hostname = (options as { host?: string }).host;
    if (!isDockerDnsHost(hostname)) {
      return originalCreateConnection(options as never, callback as never);
    }

    let attempt = 0;
    const attemptConnection = (): void => {
      attempt += 1;
      const socket = originalCreateConnection(options as never, ((err: Error | null, ...rest: unknown[]) => {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        const retryable = code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ETIMEDOUT';
        if (err && retryable && attempt < maxRetries) {
          const delay = 50 * 2 ** (attempt - 1);
          logger.warn(
            `DNS resolution for ${hostname} failed (${code}), retrying in ${delay}ms (attempt ${attempt}/${maxRetries})`
          );
          setTimeout(attemptConnection, delay).unref();
          return;
        }
        if (callback) {
          callback(err, ...rest);
        }
      }) as never);
      return socket;
    };

    return attemptConnection();
  }) as T['createConnection'];

  return agent;
}

let server: ReturnType<typeof app.listen> | null = null;
let isShuttingDown = false;

async function gracefulShutdown(signal: string): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  logger.info(`${signal} received, initiating graceful shutdown`);

  const forceExitTimer = setTimeout(() => {
    logger.error('Graceful shutdown timed out, forcing exit');
    process.exit(1);
  }, 30000);
  forceExitTimer.unref();

  // Stop scheduling new work before tearing down the connections it depends on.
  feeReportScheduler.stop();
  uploadExpiryScheduler.stop();
  kycExpiryScheduler.stop();
  dataRetentionScheduler.stop();
  cleanupWorker.stop();
  dbMetricsScheduler.stop();
  databaseHealthService.stop();
  transactionReconcileScheduler.stop();
  multisigReconcileScheduler.stop();
  stellarService.stopFailoverMonitor();

  // Stop accepting new HTTP traffic; let in-flight requests finish.
  if (server) {
    await new Promise<void>((resolve) => {
      server!.close((err) => {
        if (err) {
          logger.error('Error closing HTTP server:', err);
        } else {
          logger.info('HTTP server closed');
        }
        resolve();
      });
    });
  }

  // Drain BullMQ queue connections, then close the database and Redis.
  const steps: Array<[string, () => Promise<unknown>]> = [
    ['fee report queue', () => feeReportScheduler.closeQueue()],
    ['fee report worker', () => feeReportWorker.close()],
    ['contract queue service', () => contractQueueService.close()],
    ...dashboardQueues.map(
      (queue): [string, () => Promise<unknown>] => [`${queue.name} queue`, () => queue.close()]
    ),
    ['Prisma client', () => prisma.$disconnect()],
    ['Redis failover monitor', () => stopRedisMonitor()],
    ['Redis connection', () => redis.quit()],
    ['OpenTelemetry tracing', () => shutdownTracing()],
  ];

  for (const [label, action] of steps) {
    try {
      await action();
      logger.info(`${label} closed`);
    } catch (err) {
      logger.error(`Error closing ${label}:`, err);
    }
  }

  clearTimeout(forceExitTimer);
  logger.info(`Graceful shutdown complete (${signal})`);
  process.exit(0);
}

process.on('SIGINT', () => { void gracefulShutdown('SIGINT'); });
process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });

// Optional Sentry error tracking (#1838). No-op when SENTRY_DSN is not configured.
const SENTRY_DSN = process.env.SENTRY_DSN;
const SENTRY_ENABLED = Boolean(SENTRY_DSN);

const SENSITIVE_KEY_PATTERN = /(authorization|cookie|secret|password|passwd|token|api[_-]?key|private[_-]?key|wallet|seed|mnemonic|signing[_-]?key|jwt)/i;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const STELLAR_SECRET_PATTERN = /\bS[A-Z2-7]{55}\b/g;
const REDACTED = '[REDACTED]';

function scrubString(value: string): string {
  return value
    .replace(EMAIL_PATTERN, REDACTED)
    .replace(STELLAR_SECRET_PATTERN, REDACTED);
}

function scrubValue(value: unknown, depth = 0): unknown {
  if (depth > 8) {
    return REDACTED;
  }
  if (typeof value === 'string') {
    return scrubString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubValue(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        result[key] = REDACTED;
      } else {
        result[key] = scrubValue(val, depth + 1);
      }
    }
    return result;
  }
  return value;
}

function scrubSentryEvent(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  if (event.request) {
    if (event.request.headers) {
      event.request.headers = scrubValue(event.request.headers) as Record<string, string>;
    }
    if (event.request.cookies) {
      event.request.cookies = REDACTED as unknown as Record<string, string>;
    }
    if (event.request.data) {
      event.request.data = scrubValue(event.request.data);
    }
    if (event.request.query_string) {
      event.request.query_string = scrubString(String(event.request.query_string));
    }
    delete event.request.env;
  }
  if (event.user) {
    event.user = {
      id: event.user.id,
    };
  }
  if (event.extra) {
    event.extra = scrubValue(event.extra) as Record<string, unknown>;
  }
  if (event.contexts) {
    event.contexts = scrubValue(event.contexts) as Record<string, unknown>;
  }
  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs.map((breadcrumb) => ({
      ...breadcrumb,
      message: breadcrumb.message ? scrubString(breadcrumb.message) : breadcrumb.message,
      data: breadcrumb.data ? (scrubValue(breadcrumb.data) as Record<string, unknown>) : breadcrumb.data,
    }));
  }
  return event;
}

if (SENTRY_ENABLED) {
  Sentry.init({
    dsn: SENTRY_DSN,
    environment: process.env.SENTRY_ENVIRONMENT || config.NODE_ENV || process.env.NODE_ENV || 'development',
    release: process.env.SENTRY_RELEASE || process.env.APP_VERSION,
    tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? 0),
    sendDefaultPii: false,
    beforeSend: (event) => scrubSentryEvent(event),
  });

  process.on('unhandledRejection', (reason) => {
    Sentry.captureException(reason);
  });

  process.on('uncaughtException', (error) => {
    Sentry.captureException(error);
  });

  logger.info('Sentry error tracking enabled');
} else {
  logger.info('Sentry error tracking disabled (SENTRY_DSN not configured)');
}

// Initialize Notification Engine
notificationService.registerProvider(NotificationType.EMAIL, createEmailProvider());
notificationService.registerProvider(NotificationType.SMS, createSmsProvider());
notificationService.registerProvider(NotificationType.PUSH, createPushProvider());

const app = express();
const httpServer = http.createServer(app);
// Outbound agents for local Docker services, hardened against DNS timeouts.
const dockerHttpAgent = withDnsRetry(new http.Agent({ keepAlive: true }));
const dockerHttpsAgent = withDnsRetry(new http.Agent({ keepAlive: true }));
app.set('dockerHttpAgent', dockerHttpAgent);
app.set('dockerHttpsAgent', dockerHttpsAgent);
app.disable('x-powered-by');
app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    hsts: { maxAge: 63072000, includeSubDomains: true, preload: true },
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  })
);
app.use(securityHeadersMiddleware);
app.use(tracingMiddleware);
app.use((req: Request, res: Response, next) => {
  res.on('finish', () => {
    const routePath = (req.route?.path as string | undefined) || req.baseUrl || req.path || 'unknown';
    const statusClass = `${Math.floor(res.statusCode / 100)}xx`;
    httpRequestsTotal.inc({
      method: req.method,
      route: routePath,
      status_class: statusClass,
    });
  });
  next();
});
const PORT = config.PORT;

const configuredOrigins = process.env.ALLOWED_ORIGINS || process.env.PRODUCTION_CORS_ORIGINS || '';
const allowedOrigins = configuredOrigins
  .split(',')
  .map((origin) => origin.trim())
  .filter((origin) => origin.length > 0);

if (process.env.NODE_ENV === 'production' && allowedOrigins.length === 0) {
  throw new Error('ALLOWED_ORIGINS (or PRODUCTION_CORS_ORIGINS) must be configured in production.');
}

const fallbackLocalOrigins = ['http://localhost:3000', 'http://127.0.0.1:3000'];
const effectiveAllowedOrigins = allowedOrigins.length > 0 ? allowedOrigins : fallbackLocalOrigins;

const corsOptions = {
  origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
    if (!origin) {
      return callback(null, true);
    }

    if (effectiveAllowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    logger.warn(`Blocked CORS origin: ${origin}`);
    return callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  optionsSuccessStatus: 200,
};
app.use(cors(corsOptions));
app.use(
  express.json({
    verify: (req: Request & { rawBody?: string }, _res: Response, buf: Buffer) => {
      req.rawBody = buf.toString('utf8');
    },
  }),
);
app.use(express.urlencoded({ extended: true }));
app.use(sanitizationMiddleware());
app.use(sanitizeRequestMiddleware);

/**
 * @swagger
 * /:
 *   get:
 *     summary: Root endpoint
 *     description: Welcome message for the AnchorPoint API
 *     tags: [Health]
 *     responses:
 *       200:
 *         description: Welcome message
 *         content:
 *           text/plain:
 *             schema:
 *               type: string
 *               example: AnchorPoint Backend API is running.
 */
app.get('/', (req: Request, res: Response) => {
  res.send('AnchorPoint Backend API is running.');
});

/**
 * @swagger
 * /health:
 *   get:
 *     summary: Health check
 *     description: Check if the API server and its backend dependencies (database, Redis, Soroban RPC, Horizon, KMS, KYC provider) are running
 *     tags: [Health]
 *     responses:
 *       200:
 *         description: Server and all dependencies are healthy
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: UP
 *                 timestamp:
 *                   type: string
 *                   format: date-time
 *                 services:
 *                   type: object
 *                   properties:
 *                     database:
 *                       type: string
 *                       example: UP
 *                     redis:
 *                       type: string
 *                       example: UP
 *                     sorobanRpc:
 *                       type: string
 *                       example: UP
 *                     horizon:
 *                       type: string
 *                       example: UP
 *                     kms:
 *                       type: string
 *                       example: UP
 *                     kycProvider:
 *                       type: string
 *                       example: UP
 *                     databasePool:
 *                       type: object
 *                       properties:
 *                         active:
 *                           type: integer
 *                           nullable: true
 *                         limit:
 *                           type: integer
 *                         utilization:
 *                           type: number
 *                           nullable: true
 *       503:
 *         description: One or more backend dependencies are down
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: DOWN
 *                 timestamp:
 *                   type: string
 *                   format: date-time
 *                 services:
 *                   type: object
 *                   properties:
 *                     database:
 *                       type: string
 *                       example: DOWN
 *                     redis:
 *                       type: string
 *                       example: UP
 *                     sorobanRpc:
 *                       type: string
 *                       example: DOWN
 *                     horizon:
 *                       type: string
 *                       example: DOWN
 *                     kms:
 *                       type: string
 *                       example: UP
 *                     kycProvider:
 *                       type: string
 *                       example: UP
 */
const HEALTH_CHECK_TIMEOUT_MS = 2000;

function withHealthTimeout<T>(promise: Promise<T>, name: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${name} health check timed out after ${HEALTH_CHECK_TIMEOUT_MS}ms`)),
      HEALTH_CHECK_TIMEOUT_MS
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

app.get('/health', async (req: Request, res: Response) => {
  let dbStatus = 'UP';
  let redisStatus = 'UP';
  let redisLatency = 0;
  let sorobanRpcStatus = 'UP';
  let horizonStatus = 'UP';
  let kmsStatus = 'UP';
  let kycProviderStatus = 'UP';
  let isHealthy = true;

  try {
    await withHealthTimeout(prisma.$queryRaw`SELECT 1`, 'Database');
  } catch (err) {
    dbStatus = 'DOWN';
    isHealthy = false;
    logger.error('Health Check - Database connection failed:', err);
  }

  try {
    const start = Date.now();
    const pong = await withHealthTimeout(redis.ping(), 'Redis');
    if (pong !== 'PONG') {
      redisStatus = 'DOWN';
      isHealthy = false;
    } else {
      redisLatency = Date.now() - start;
    }
  } catch (err) {
    redisStatus = 'DOWN';
    isHealthy = false;
    logger.error('Health Check - Redis connection failed:', err);
  }

  try {
    const rpcHealth = await withHealthTimeout(stellarService.getHealth(), 'Soroban RPC');
    sorobanRpcStatus = rpcHealth.status;
    if (rpcHealth.status === 'DOWN') {
      isHealthy = false;
    }
  } catch (err) {
    sorobanRpcStatus = 'DOWN';
    isHealthy = false;
    logger.error('Health Check - Soroban RPC connection failed:', err);
  }

  try {
    const horizonHealth = await withHealthTimeout(stellarService.getHorizonHealth(), 'Horizon');
    horizonStatus = horizonHealth.status;
    if (horizonHealth.status === 'DOWN') {
      isHealthy = false;
    }
  } catch (err) {
    horizonStatus = 'DOWN';
    isHealthy = false;
    logger.error('Health Check - Horizon connection failed:', err);
  }

  let kmsService: ReturnType<typeof getKeyManagementService> | null = null;
  try {
    kmsService = getKeyManagementService();
  } catch {
    // Key management is optional; report it as not configured rather than failing.
    kmsStatus = 'NOT_CONFIGURED';
  }
  if (kmsService) {
    try {
      const kmsHealthy = await withHealthTimeout(kmsService.isHealthy(), 'KMS');
      if (!kmsHealthy) {
        kmsStatus = 'DOWN';
        isHealthy = false;
      }
    } catch (err) {
      kmsStatus = 'DOWN';
      isHealthy = false;
      logger.error('Health Check - KMS connection failed:', err);
    }
  }

  // The KYC provider is an external third party, so it is reported but not treated as critical.
  const kycProviderUrls: Record<string, string> = {
    persona: config.PERSONA_API_URL,
    shufti: config.SHUFTI_API_URL,
  };
  const kycProviderUrl = kycProviderUrls[config.KYC_PROVIDER];
  if (kycProviderUrl) {
    try {
      await withHealthTimeout(fetch(kycProviderUrl, { method: 'HEAD' }), 'KYC provider');
    } catch (err) {
      kycProviderStatus = 'DOWN';
      logger.error('Health Check - KYC provider connection failed:', err);
    }
  }

  const responsePayload = {
    status: isHealthy ? 'UP' : 'DOWN',
    timestamp: new Date().toISOString(),
    services: {
      database: dbStatus,
      redis: { status: redisStatus, latencyMs: redisLatency },
      sorobanRpc: sorobanRpcStatus,
      horizon: horizonStatus,
      kms: kmsStatus,
      kycProvider: kycProviderStatus,
      databasePool: dbMetricsScheduler.getPoolUtilization(),
    },
  };

  if (!isHealthy) {
    return res.status(503).json(responsePayload);
  }

  return res.status(200).json(responsePayload);
});

// Kubernetes liveness probe — never fails if the process is running. No auth.
app.get('/health/live', (_req: Request, res: Response) => {
  return res.status(200).json({ status: 'UP', timestamp: new Date().toISOString() });
});

// Kubernetes readiness probe — DB pool + Soroban RPC (cached, 10s TTL). No auth.
let sorobanReadyCache: { status: 'UP' | 'DOWN'; checkedAt: number } | null = null;
const SOROBAN_READY_TTL_MS = 10_000;

async function getCachedSorobanStatus(): Promise<'UP' | 'DOWN'> {
  const now = Date.now();
  if (sorobanReadyCache && now - sorobanReadyCache.checkedAt < SOROBAN_READY_TTL_MS) {
    return sorobanReadyCache.status;
  }
  try {
    const rpcHealth = await withHealthTimeout(stellarService.getHealth(), 'Soroban RPC');
    sorobanReadyCache = { status: rpcHealth.status, checkedAt: now };
  } catch {
    sorobanReadyCache = { status: 'DOWN', checkedAt: now };
  }
  return sorobanReadyCache.status;
}

app.get('/health/ready', async (_req: Request, res: Response) => {
  const dependencies: Record<string, string> = {};
  let ready = true;

  try {
    await withHealthTimeout(prisma.$queryRaw`SELECT 1`, 'Database');
    dependencies.database = 'UP';
  } catch {
    dependencies.database = 'DOWN';
    ready = false;
  }

  const sorobanRpc = await getCachedSorobanStatus();
  dependencies.sorobanRpc = sorobanRpc;
  if (sorobanRpc !== 'UP') {
    ready = false;
  }

  const dbPoolHealth = databaseHealthService.getState();
  dependencies.databasePool = dbPoolHealth.healthy ? 'UP' : 'DOWN';
  if (!dbPoolHealth.healthy) {
    ready = false;
  }

  const payload = {
    status: ready ? 'UP' : 'DOWN',
    timestamp: new Date().toISOString(),
    dependencies,
    databasePool: dbPoolHealth,
  };
  return res.status(ready ? 200 : 503).json(payload);
});

// Swagger API Documentation
/**
 * @swagger
 * /api-docs:
 *   get:
 *     summary: API Documentation
 *     description: Interactive Swagger UI documentation for the AnchorPoint API
 *     tags: [Documentation]
 *     responses:
 *       200:
 *         description: Swagger UI HTML page
 */
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
  customCss: '.swagger-ui .topbar { display: none }',
  customSiteTitle: 'AnchorPoint API Documentation',
  swaggerOptions: {
    persistAuthorization: true,
    displayOperationId: true,
    filter: true,
  },
}));

// API Documentation JSON endpoint
app.get('/api-docs.json', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json');
  res.send(swaggerSpec);
});

// Apply metrics tracking middleware
app.use(connectionTracker);
app.use(metricsMiddleware);

// Versioned API routes (/api/v1/* and /v1/*)
const v1ApiRouter = express.Router();
v1ApiRouter.use(apiVersionMiddleware);
v1ApiRouter.use('/transactions', transactionsRouter);
v1ApiRouter.use('/admin', adminRouter);
v1ApiRouter.use('/config', configRouter);
v1ApiRouter.use('/reports', feeReportRouter);
v1ApiRouter.use('/events', eventRouter);
v1ApiRouter.use('/notifications', notificationsRouter);
v1ApiRouter.use('/multisig', multisigRouter);
v1ApiRouter.use('/relayer', relayerRouter);
v1ApiRouter.use('/recurring-payments', recurringPaymentsRouter);
v1ApiRouter.use('/queue-dashboard', queueDashboardRouter);
app.use('/api/v1', v1ApiRouter);
app.use('/v1', v1ApiRouter);

// Backward-compatible unversioned aliases with Deprecation & Sunset headers
app.use('/api', (req, res, next) => {
  if (req.path === '/v1' || req.path.startsWith('/v1/')) return next();
  return legacyApiDeprecationMiddleware(req, res, next);
});

app.use('/api/transactions', transactionsRouter);
app.use('/api/admin', adminRouter);
app.use('/admin', adminRouter);
app.use('/api/config', configRouter);
app.use('/api/reports', feeReportRouter);
app.use('/api/events', eventRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/multisig', multisigRouter);

// Relayer API for gasless token approvals

app.use('/api/relayer', relayerRouter);

// SEP-40 Swap Rates API
app.use('/sep40', sep40Router);

// SEP-10 Auth routes (SEP-10 WEB_AUTH_ENDPOINT is /auth; /sep10 is kept for compatibility)
app.use('/auth', authLimiter, authRouter);
app.use('/sep10', authLimiter, authRouter);

// SEP-12 KYC routes
app.use('/sep12', sep12Router);

// Public endpoints — mounted once with shared Redis-backed rate limiting
const publicRoutes: Array<[string, express.Router]> = [
  ['/sep31', sep31Router],
  ['/sep38', sep38Router],
  ['/info', infoRouter],
  ['/sep24', sep24Router],
  ['/sep6', sep6Router],
  ['/fees', feeRouter],
  ['/metrics', metricsRouter],
];

publicRoutes.forEach(([path, router]) => {
  app.use(path, publicLimiter, router);
});

// SEP-1 stellar.toml at the well-known path
app.get('/.well-known/stellar.toml', publicLimiter, getInfo);

app.use('/api/recurring-payments', recurringPaymentsRouter);

// BullMQ queue monitoring dashboard (#362) — admin-only in production
app.use('/api/queue-dashboard', queueDashboardRouter);

// Sentry error handler must be registered before the custom error handler.
if (SENTRY_ENABLED) {
  Sentry.setupExpressErrorHandler(app);
}

// Global error handling middleware (must be last)
app.use(errorHandler);

/* istanbul ignore next */
if (process.env.NODE_ENV !== 'test') {
  (async () => {
    // Check migrations first
    await checkMigrationsOnStartup();

    // Validate and hydrate config
    validateKmsConfigOnStartup(config);
    await hydrateEncryptedConfigSecrets();
    const decryptionOk = await verifyDecryptionCapabilityOnStartup({
      NODE_ENV: config.NODE_ENV,
      DATABASE_URL: process.env.DATABASE_URL,
      JWT_SECRET: process.env.JWT_SECRET,
      ANCHOR_SECRET_KEY: process.env.ANCHOR_SECRET_KEY,
      STELLAR_DISTRIBUTION_SECRET: process.env.STELLAR_DISTRIBUTION_SECRET,
      STELLAR_FEE_BUMP_SECRET: process.env.STELLAR_FEE_BUMP_SECRET,
      RELAYER_SECRET_KEY: process.env.RELAYER_SECRET_KEY,
      WEBHOOK_SECRET: process.env.WEBHOOK_SECRET,
      HORIZON_WEBHOOK_SECRET: process.env.HORIZON_WEBHOOK_SECRET,
      SIGNING_KEY: process.env.SIGNING_KEY,
    });

    if (!decryptionOk && config.NODE_ENV === 'production') {
      logger.error('Aborting startup: encrypted config secrets could not be decrypted');
      process.exit(1);
    }

    validateStorageConfigOnStartup();

    configService.initialize()
      .catch((error) => {
        logger.error('Failed to initialize config service:', error);
      })
      .finally(() => {
        initSocket(httpServer);
        server = httpServer.listen(PORT, () => {
          logger.info(`Backend service listening at http://localhost:${PORT}`);
          logger.info(`API Documentation available at http://localhost:${PORT}/api-docs`);
          if (process.env.NODE_ENV !== 'test') {
            startRedisMonitor();
            logger.info('Redis failover monitor enabled');
          } else {
            logger.info('Redis failover monitor skipped (test environment)');
          }
          void notifyServerStarted();
          feeReportScheduler.start();
          uploadExpiryScheduler.start();
          kycExpiryScheduler.start();
          dataRetentionScheduler.start();
          dbMetricsScheduler.start();
          databaseHealthService.start();
          transactionReconcileScheduler.start();
          multisigReconcileScheduler.start();
          cleanupWorker.start();
          stellarService.startFailoverMonitor();
        });
      });
  })().catch((error) => {
    logger.error('Fatal startup error during secret hydration:', error);
    if (SENTRY_ENABLED) {
      Sentry.captureException(error);
    }
    process.exit(1);
  });
}

export default app;