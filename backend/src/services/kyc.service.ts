import { SUPPORTED_ASSET_CODES, getAsset, isDepositSupported, isWithdrawSupported } from '../config/assets';
import {
  InteractiveFlow,
  signInteractiveToken,
} from './sep24-interactive-token.service';
import prisma from "../lib/prisma";
import { KYCStatus } from "@prisma/client";
import { config } from "../config/env";
import { sendKycExpirationWarning } from "./notification.service";
import logger from "../utils/logger";
import { decryptPii } from "../utils/pii-encryption";
import { adminAuditService, systemActor } from './admin-audit.service';

// Re-export for backward compatibility
export { SUPPORTED_ASSET_CODES as SUPPORTED_ASSETS };
export { getAsset, isDepositSupported, isWithdrawSupported };

/**
 * KYC upload constraints.
 *
 * These constants are the single source of truth for server-side KYC file
 * validation. The dashboard mirrors them in its client-side validation so
 * invalid files are rejected before any upload starts. Keep both in sync.
 */
export const KYC_UPLOAD_MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

export const KYC_UPLOAD_ACCEPTED_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
] as const;

export type KycUploadMimeType = (typeof KYC_UPLOAD_ACCEPTED_MIME_TYPES)[number];

export const KYC_UPLOAD_ACCEPTED_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp', '.pdf'] as const;

export type KycUploadErrorCode =
  | 'KYC_UPLOAD_FILE_TOO_LARGE'
  | 'KYC_UPLOAD_UNSUPPORTED_FILE_TYPE'
  | 'KYC_UPLOAD_EMPTY_FILE'
  | 'KYC_UPLOAD_MISSING_FILE';

export class KycUploadError extends Error {
  public readonly code: KycUploadErrorCode;
  public readonly statusCode: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: KycUploadErrorCode,
    message: string,
    statusCode: number = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'KycUploadError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface KycUploadFileLike {
  mimetype?: string;
  originalname?: string;
  size?: number;
}

export const isAcceptedKycMimeType = (mimeType?: string): boolean =>
  !!mimeType &&
  (KYC_UPLOAD_ACCEPTED_MIME_TYPES as readonly string[]).includes(mimeType.toLowerCase());

export const isAcceptedKycExtension = (filename?: string): boolean => {
  if (!filename) return false;
  const lower = filename.toLowerCase();
  return KYC_UPLOAD_ACCEPTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
};

/**
 * Validates a KYC upload file against the server-side rules and throws a
 * typed {@link KycUploadError} with a clear, user-facing message when invalid.
 */
export const validateKycUploadFile = (file?: KycUploadFileLike | null): void => {
  if (!file) {
    throw new KycUploadError(
      'KYC_UPLOAD_MISSING_FILE',
      'No file was provided. Please select a document to upload.',
      400,
    );
  }

  if (typeof file.size === 'number' && file.size <= 0) {
    throw new KycUploadError(
      'KYC_UPLOAD_EMPTY_FILE',
      'The selected file is empty. Please choose a non-empty document.',
      400,
    );
  }

  if (typeof file.size === 'number' && file.size > KYC_UPLOAD_MAX_FILE_SIZE_BYTES) {
    const maxMb = KYC_UPLOAD_MAX_FILE_SIZE_BYTES / (1024 * 1024);
    throw new KycUploadError(
      'KYC_UPLOAD_FILE_TOO_LARGE',
      `File is too large. Maximum allowed size is ${maxMb} MB.`,
      413,
      { maxFileSizeBytes: KYC_UPLOAD_MAX_FILE_SIZE_BYTES, actualSizeBytes: file.size },
    );
  }

  const mimeAccepted = isAcceptedKycMimeType(file.mimetype);
  const extensionAccepted = isAcceptedKycExtension(file.originalname);

  if (!mimeAccepted && !extensionAccepted) {
    throw new KycUploadError(
      'KYC_UPLOAD_UNSUPPORTED_FILE_TYPE',
      `Unsupported file type. Accepted formats: ${KYC_UPLOAD_ACCEPTED_MIME_TYPES.join(', ')}.`,
      415,
      { acceptedMimeTypes: [...KYC_UPLOAD_ACCEPTED_MIME_TYPES] },
    );
  }
};

/**
 * Serializes a {@link KycUploadError} into a consistent API error payload so
 * upload endpoints can return clear, typed errors to the dashboard.
 */
export const toKycUploadErrorResponse = (error: KycUploadError) => ({
  error: {
    code: error.code,
    message: error.message,
    ...(error.details ? { details: error.details } : {}),
  },
});

export type SupportedAsset = string;

export const normalizeAssetCode = (assetCode: string): string =>
  assetCode.trim().toUpperCase();

export const isSupportedAsset = (assetCode: string): boolean =>
  getAsset(assetCode) !== undefined;

interface InteractiveUrlParams {
  baseUrl: string;
  transactionId: string;
  assetCode: string;
  account?: string;
  amount?: string;
  lang?: string;
  path: string;
  flow: InteractiveFlow;
}

export const buildInteractiveUrl = ({
  baseUrl,
  transactionId,
  assetCode,
  account,
  amount,
  lang = 'en',
  path,
  flow,
}: InteractiveUrlParams): string => {
  const token = signInteractiveToken({
    transactionId,
    account,
    assetCode,
    amount,
    lang,
    flow,
  });

  const url = new URL(path, baseUrl);
  url.searchParams.append('transaction_id', transactionId);
  url.searchParams.append('asset_code', assetCode);
  if (account) url.searchParams.append('account', account);
  if (amount) url.searchParams.append('amount', amount);
  url.searchParams.append('lang', lang);
  url.searchParams.append('token', token);
  return url.toString();
};

export const createDepositInteractiveUrl = (params: {
  baseUrl: string;
  transactionId: string;
  assetCode: string;
  account?: string;
  amount?: string;
  lang?: string;
}): string =>
  buildInteractiveUrl({
    ...params,
    path: '/kyc-deposit',
    assetCode: normalizeAssetCode(params.assetCode),
    flow: 'deposit',
  });

export const createWithdrawInteractiveUrl = (params: {
  baseUrl: string;
  transactionId: string;
  assetCode: string;
  account?: string;
  amount?: string;
  lang?: string;
}): string =>
  buildInteractiveUrl({
    ...params,
    path: '/kyc-withdraw',
    assetCode: normalizeAssetCode(params.assetCode),
    flow: 'withdraw',
  });

export const getExpiringKycCustomers = async (daysBeforeExpiration: number = 7) => {
  const expirationThreshold = new Date();
  expirationThreshold.setDate(expirationThreshold.getDate() + daysBeforeExpiration);

  const customers = await prisma.kycCustomer.findMany({
    where: {
      expiresAt: {
        lte: expirationThreshold,
        gte: new Date(),
      },
      status: KYCStatus.ACCEPTED,
    },
    include: {
      user: {
        select: {
          id: true,
          email: true,
        },
      },
    },
  });

  // Decrypt PII only within this authorized service path.
  return customers.map((customer) => ({
    ...customer,
    firstName: customer.firstName ? decryptPii(customer.firstName) : customer.firstName,
    lastName: customer.lastName ? decryptPii(customer.lastName) : customer.lastName,
    user: customer.user
      ? {
          ...customer.user,
          email: customer.user.email ? decryptPii(customer.user.email) : customer.user.email,
        }
      : customer.user,
  }));
};

export const updateKycStatus = async (customerId: string, status: KYCStatus) => {
  return prisma.kycCustomer.update({
    where: { id: customerId },
    data: { status },
  });
};

export const processKycExpirationGracePeriod = async (daysBeforeExpiration: number = 7) => {
  try {
    const expiringCustomers = await getExpiringKycCustomers(daysBeforeExpiration);

    for (const customer of expiringCustomers) {
      try {
        await updateKycStatus(customer.id, KYCStatus.KYC_EXPIRING_SOON);
        await adminAuditService.recordConfigChange({
          action: 'KYC_STATUS_CHANGE',
          actor: systemActor('kyc-expiry'),
          targetEntity: `kyc_customer:${customer.id}`,
          before: { status: customer.status },
          after: { status: KYCStatus.KYC_EXPIRING_SOON },
        });
        const renewalUrl = createDepositInteractiveUrl({
          baseUrl: config.INTERACTIVE_URL,
          transactionId: `kyc-renewal-${customer.id}`,
          assetCode: 'USDC',
        });
        await sendKycExpirationWarning(customer.user.id, renewalUrl);
        logger.info('Sent KYC expiration warning', { customerId: customer.id, userId: customer.user.id });
      } catch (error) {
        logger.error('Failed to process KYC expiration for customer', {
          customerId: customer.id,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    }

    return expiringCustomers.length;
  } catch (error) {
    logger.error('Failed to process KYC expiration grace period', { error });
    throw error;
  }
};
