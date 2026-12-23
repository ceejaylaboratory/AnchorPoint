import { Request } from 'express';
import prisma from '../lib/prisma';
import { getRequestId } from '../utils/api-error';
import { isSensitiveKey, REDACTED, redactForAudit, redactText } from '../utils/audit-redaction';
import logger from '../utils/logger';

/**
 * Actions captured in the audit trail. `ADMIN_ROLE_CHANGE` is written by a
 * database trigger, because roles are only ever changed outside the API.
 */
export type AdminAuditAction =
  | 'CONFIG_UPDATE'
  | 'CONFIG_UI_UPDATE'
  | 'CONFIG_ROLLBACK'
  | 'ADMIN_NETWORK_SWITCH'
  | 'ADMIN_TRANSACTION_STATUS_UPDATE'
  | 'ADMIN_PASSWORD_RESET_CONFIRM'
  | 'ADMIN_TOML_CACHE_PURGE'
  | 'ADMIN_MFA_SETUP'
  | 'ADMIN_MFA_CONFIRM'
  | 'ADMIN_LOGIN'
  | 'FEATURE_FLAG_CREATE'
  | 'FEATURE_FLAG_UPDATE'
  | 'FEATURE_FLAG_ENABLE'
  | 'FEATURE_FLAG_DISABLE'
  | 'FEATURE_FLAG_ROLLOUT_UPDATE'
  | 'FEATURE_FLAG_TARGET_USERS_ADD'
  | 'FEATURE_FLAG_TARGET_USERS_REMOVE'
  | 'FEATURE_FLAG_DELETE'
  | 'ADMIN_NOTIFICATION_DLQ_RETRY'
  | 'ADMIN_WEBHOOK_DLQ_RETRY'
  | 'ADMIN_FEE_SCHEDULE_CREATE'
  | 'ADMIN_ROLE_CHANGE'
  | 'ADMIN_PROPOSAL_CREATE'
  | 'ADMIN_PROPOSAL_APPROVE'
  | 'ADMIN_PROPOSAL_REJECT'
  | 'ADMIN_PROPOSAL_EXECUTE'
  | 'KYC_STATUS_CHANGE'
  | 'KYC_CUSTOMER_DELETE'
  | 'KYC_CUSTOMER_PURGE'
  | 'WITHDRAWAL_CREATE'
  | 'PAYMENT_CREATE'
  | 'PAYMENT_SUBMIT'
  | 'TRANSACTION_STATUS_UPDATE'
  | 'MULTISIG_TRANSACTION_CREATE'
  | 'MULTISIG_TRANSACTION_SIGN'
  | 'MULTISIG_TRANSACTION_SUBMIT'
  | 'RECURRING_PAYMENT_CREATE'
  | 'RECURRING_PAYMENT_STATUS_UPDATE'
  | 'RECURRING_PAYMENT_DELETE'
  | 'RECURRING_PAYMENT_EXECUTE'
  | 'API_KEY_CREATE'
  | 'API_KEY_ROTATE'
  | 'API_KEY_REVOKE'
  | 'ENCRYPTION_KEY_ROTATE'
  | 'JWT_KEY_ROTATE';

/**
 * Outcome of the audited admin action.
 */
export type AdminAuditResult = 'success' | 'failure';

/**
 * Information about the administrator (or automated actor) responsible for a
 * privileged configuration change. Populated from the authenticated request
 * where available.
 */
export interface AuditActor {
  id?: string | null;
  email?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  requestId?: string | null;
}

/** Actor for changes made by a scheduler or worker rather than a person. */
export const systemActor = (component: string): AuditActor => ({ id: `system:${component}` });

export interface RecordConfigChangeParams {
  action: AdminAuditAction;
  actor?: AuditActor;
  /** Identifier of the entity affected by this action (e.g. `transaction:42`). */
  targetEntity?: string | null;
  configVersion?: number | null;
  previousVersion?: number | null;
  /** Previous config object, used to compute a field-level diff. */
  before?: Record<string, unknown> | null;
  /** New config object, used to compute a field-level diff. */
  after?: Record<string, unknown> | null;
  /** Arbitrary extra context to persist alongside the entry. */
  metadata?: Record<string, unknown> | null;
  /** Outcome of the action. Defaults to `success`. */
  result?: AdminAuditResult;
}

export interface AuditLogQuery {
  action?: AdminAuditAction;
  actorId?: string;
  targetEntity?: string;
  requestId?: string;
  result?: AdminAuditResult;
  startDate?: Date;
  endDate?: Date;
  limit?: number;
  offset?: number;
}

export interface AuditChainStatus {
  valid: boolean;
  entries: number;
  /** Sequence number of the first entry that fails verification. */
  brokenAt: number | null;
  /** Hash of the newest entry; compare it with the last one seen in the logs. */
  headHash: string | null;
}

/**
 * Derives the acting administrator from the request. Falls back gracefully
 * when the request has not been augmented with an authenticated identity.
 */
export function getAuditActor(req: Request): AuditActor {
  const authed = req as Request & {
    admin?: { id?: string; email?: string; publicKey?: string };
    user?: { id?: string; email?: string; publicKey?: string };
    apiKey?: { id?: string; label?: string };
  };

  const identity = authed.admin ?? authed.user;
  const forwardedFor = req.headers?.['x-forwarded-for'];
  const ip = Array.isArray(forwardedFor)
    ? forwardedFor[0]
    : forwardedFor?.split(',')[0]?.trim() || req.ip;

  return {
    id: identity?.id ?? (identity as any)?.publicKey ?? authed.apiKey?.id ?? null,
    email: identity?.email ?? authed.apiKey?.label ?? null,
    ip: ip ?? null,
    userAgent: req.headers?.['user-agent'] ?? null,
    requestId: req.res ? getRequestId(req, req.res) : null,
  };
}

type FieldDiff = Record<string, { before: unknown; after: unknown }>;

/**
 * Computes a shallow, top-level diff between two configuration objects.
 * Returns the changed keys and a `{ before, after }` map for each of them.
 */
export function computeConfigDiff(
  before?: Record<string, unknown> | null,
  after?: Record<string, unknown> | null
): { changedKeys: string[]; diff: FieldDiff } {
  const diff: FieldDiff = {};

  if (!before && !after) {
    return { changedKeys: [], diff };
  }

  const keys = new Set<string>([
    ...Object.keys(before ?? {}),
    ...Object.keys(after ?? {}),
  ]);

  for (const key of keys) {
    const prevValue = before?.[key];
    const nextValue = after?.[key];

    // Compare by structural equality; JSON stringify is sufficient for the
    // plain-object configuration payloads handled here.
    if (JSON.stringify(prevValue) !== JSON.stringify(nextValue)) {
      diff[key] = { before: prevValue, after: nextValue };
    }
  }

  return { changedKeys: Object.keys(diff), diff };
}

/** Redacts a diff after it is computed, so a changed secret still shows as changed. */
function redactDiff(diff: FieldDiff): FieldDiff {
  return Object.fromEntries(
    Object.entries(diff).map(([key, { before, after }]) => [
      key,
      isSensitiveKey(key)
        ? { before: before == null ? before : REDACTED, after: after == null ? after : REDACTED }
        : redactForAudit({ before, after }),
    ])
  );
}

/**
 * Records and queries the audit trail of privileged and financial actions.
 *
 * Recording is intentionally best-effort: an audit write must never block or
 * fail the underlying configuration change, so failures are logged and
 * swallowed rather than propagated.
 *
 * Entries are append-only: this service exposes no update or delete path, and
 * the database rejects UPDATE/DELETE/TRUNCATE on the audit table. The database
 * also numbers each entry and hashes it together with its predecessor, so an
 * edit made by bypassing that protection is reported by `verifyChain`.
 */
export class AdminAuditService {
  async recordConfigChange(params: RecordConfigChangeParams): Promise<void> {
    try {
      const { changedKeys, diff } = computeConfigDiff(params.before, params.after);
      const metadata = params.metadata ? redactForAudit(params.metadata) : null;

      const entry = await prisma.adminConfigAuditLog.create({
        data: {
          action: params.action,
          actorId: params.actor?.id ?? null,
          actorEmail: params.actor?.email ?? null,
          actorIp: params.actor?.ip ?? null,
          userAgent: params.actor?.userAgent ? redactText(params.actor.userAgent) : null,
          requestId: params.actor?.requestId ?? null,
          targetEntity: params.targetEntity ?? null,
          ipAddress: params.actor?.ip ?? null,
          result: params.result ?? 'success',
          configVersion: params.configVersion ?? null,
          previousVersion: params.previousVersion ?? null,
          changedKeys: changedKeys.length > 0 ? JSON.stringify(changedKeys) : null,
          diff: Object.keys(diff).length > 0 ? JSON.stringify(redactDiff(diff)) : null,
          metadata: metadata ? JSON.stringify(metadata) : null,
        },
      });

      logger.info('Recorded admin config audit entry', {
        action: params.action,
        actorId: params.actor?.id ?? undefined,
        result: params.result ?? 'success',
        configVersion: params.configVersion ?? undefined,
        changedKeys,
        // Shipped with the logs so that the chain can be checked against a copy
        // held outside the database (a rewritten or truncated chain is self-consistent).
        sequence: entry?.sequence,
        hash: entry?.hash,
      });
    } catch (error) {
      // Never let auditing break the primary operation.
      logger.error('Failed to record admin config audit entry', {
        action: params.action,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Records an action performed through an HTTP request. Safe to await in a
   * handler: like `recordConfigChange`, it never throws.
   */
  async recordRequest(req: Request, params: Omit<RecordConfigChangeParams, 'actor'>): Promise<void> {
    return this.recordConfigChange({ ...params, actor: getAuditActor(req) });
  }

  /** Recomputes the hash chain over the whole table. */
  async verifyChain(): Promise<AuditChainStatus> {
    const [status] = await prisma.$queryRaw<AuditChainStatus[]>`SELECT * FROM "verify_admin_audit_chain"()`;
    return status;
  }

  async listAuditLogs(query: AuditLogQuery = {}) {
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const offset = Math.max(query.offset ?? 0, 0);

    const where: Record<string, unknown> = {};
    if (query.action) {
      where.action = query.action;
    }
    if (query.actorId) {
      where.actorId = query.actorId;
    }
    if (query.targetEntity) {
      where.targetEntity = query.targetEntity;
    }
    if (query.requestId) {
      where.requestId = query.requestId;
    }
    if (query.result) {
      where.result = query.result;
    }
    if (query.startDate || query.endDate) {
      where.createdAt = {
        ...(query.startDate ? { gte: query.startDate } : {}),
        ...(query.endDate ? { lte: query.endDate } : {}),
      };
    }

    const [rows, total] = await Promise.all([
      prisma.adminConfigAuditLog.findMany({
        where,
        orderBy: { sequence: 'desc' },
        take: limit,
        skip: offset,
      }),
      prisma.adminConfigAuditLog.count({ where }),
    ]);

    const entries = rows.map((row: any) => ({
      ...row,
      changedKeys: safeJsonParse(row.changedKeys),
      // Entries written before redaction existed may hold raw values.
      diff: redactForAudit(safeJsonParse(row.diff)),
      metadata: redactForAudit(safeJsonParse(row.metadata)),
    }));

    return { entries, total, limit, offset };
  }
}

function safeJsonParse(value: string | null): unknown {
  if (!value) {
    return null;
  }
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export const adminAuditService = new AdminAuditService();
export default adminAuditService;
