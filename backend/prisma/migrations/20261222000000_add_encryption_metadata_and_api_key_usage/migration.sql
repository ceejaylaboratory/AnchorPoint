-- Additive only: creates the columns and tables that schema.prisma already declares
-- (per-field encryption key ids, KYC documents, key registry, admin audit log)
-- plus the ApiKey scopes and usage counter the API key code reads.

-- AlterEnum
ALTER TYPE "KYCStatus" ADD VALUE 'KYC_EXPIRING_SOON';

-- AlterTable
ALTER TABLE "AdminUser" ADD COLUMN     "mfaBackupCodesKeyId" TEXT,
ADD COLUMN     "mfaSecretKeyId" TEXT;

-- AlterTable
ALTER TABLE "ApiKey" ADD COLUMN     "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "usageCount" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "KycCustomer" ADD COLUMN     "emailKeyId" TEXT,
ADD COLUMN     "extraFieldsKeyId" TEXT,
ADD COLUMN     "firstNameKeyId" TEXT,
ADD COLUMN     "lastNameKeyId" TEXT;

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN     "messageKeyId" TEXT;

-- AlterTable
ALTER TABLE "Transaction" ADD COLUMN     "receiverInfoKeyId" TEXT,
ADD COLUMN     "senderInfoKeyId" TEXT;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "emailKeyId" TEXT,
ADD COLUMN     "phoneKeyId" TEXT;

-- CreateTable
CREATE TABLE "KycDocument" (
    "id" TEXT NOT NULL,
    "kycCustomerId" TEXT NOT NULL,
    "documentType" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "sizeBytes" INTEGER,
    "checksumSha256" TEXT,
    "keyId" TEXT NOT NULL,
    "wrappedDataKey" TEXT NOT NULL,
    "encryptionAlg" TEXT NOT NULL DEFAULT 'aes-256-gcm',
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "uploadedAt" TIMESTAMP(3),
    "verifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "KycDocument_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdminAuditLog" (
    "id" TEXT NOT NULL,
    "actorId" TEXT,
    "actorEmail" TEXT,
    "action" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "resourceId" TEXT,
    "beforeState" JSONB,
    "afterState" JSONB,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "hash" TEXT NOT NULL,
    "previousHash" TEXT,

    CONSTRAINT "AdminAuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EncryptionKey" (
    "id" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'kms',
    "algorithm" TEXT NOT NULL DEFAULT 'aes-256-gcm',
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "activatedAt" TIMESTAMP(3),
    "retiredAt" TIMESTAMP(3),
    "rotatedFrom" TEXT,
    "metadata" JSONB,

    CONSTRAINT "EncryptionKey_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "KycDocument_storageKey_key" ON "KycDocument"("storageKey");

-- CreateIndex
CREATE INDEX "KycDocument_kycCustomerId_idx" ON "KycDocument"("kycCustomerId");

-- CreateIndex
CREATE INDEX "KycDocument_documentType_idx" ON "KycDocument"("documentType");

-- CreateIndex
CREATE INDEX "KycDocument_status_idx" ON "KycDocument"("status");

-- CreateIndex
CREATE INDEX "KycDocument_keyId_idx" ON "KycDocument"("keyId");

-- CreateIndex
CREATE INDEX "KycDocument_deletedAt_idx" ON "KycDocument"("deletedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AdminAuditLog_hash_key" ON "AdminAuditLog"("hash");

-- CreateIndex
CREATE INDEX "AdminAuditLog_actorId_idx" ON "AdminAuditLog"("actorId");

-- CreateIndex
CREATE INDEX "AdminAuditLog_action_idx" ON "AdminAuditLog"("action");

-- CreateIndex
CREATE INDEX "AdminAuditLog_resource_resourceId_idx" ON "AdminAuditLog"("resource", "resourceId");

-- CreateIndex
CREATE INDEX "AdminAuditLog_timestamp_idx" ON "AdminAuditLog"("timestamp");

-- CreateIndex
CREATE INDEX "AdminAuditLog_previousHash_idx" ON "AdminAuditLog"("previousHash");

-- CreateIndex
CREATE UNIQUE INDEX "EncryptionKey_keyId_key" ON "EncryptionKey"("keyId");

-- CreateIndex
CREATE INDEX "EncryptionKey_status_idx" ON "EncryptionKey"("status");

-- CreateIndex
CREATE INDEX "EncryptionKey_provider_idx" ON "EncryptionKey"("provider");

-- CreateIndex
CREATE INDEX "EncryptionKey_createdAt_idx" ON "EncryptionKey"("createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Transaction_status_createdAt_idx" ON "Transaction"("status", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Transaction_userId_createdAt_idx" ON "Transaction"("userId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Transaction_status_updatedAt_idx" ON "Transaction"("status", "updatedAt");

-- AddForeignKey
ALTER TABLE "KycDocument" ADD CONSTRAINT "KycDocument_kycCustomerId_fkey" FOREIGN KEY ("kycCustomerId") REFERENCES "KycCustomer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
