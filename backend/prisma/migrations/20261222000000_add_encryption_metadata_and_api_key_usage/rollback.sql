-- Rollback for 20261222000000_add_encryption_metadata_and_api_key_usage.
-- The KYC_EXPIRING_SOON enum value stays: PostgreSQL cannot drop a single enum value.

DROP TABLE IF EXISTS "KycDocument";
DROP TABLE IF EXISTS "AdminAuditLog";
DROP TABLE IF EXISTS "EncryptionKey";
ALTER TABLE "AdminUser" DROP COLUMN IF EXISTS "mfaBackupCodesKeyId";
ALTER TABLE "AdminUser" DROP COLUMN IF EXISTS "mfaSecretKeyId";
ALTER TABLE "ApiKey" DROP COLUMN IF EXISTS "scopes";
ALTER TABLE "ApiKey" DROP COLUMN IF EXISTS "usageCount";
ALTER TABLE "KycCustomer" DROP COLUMN IF EXISTS "emailKeyId";
ALTER TABLE "KycCustomer" DROP COLUMN IF EXISTS "extraFieldsKeyId";
ALTER TABLE "KycCustomer" DROP COLUMN IF EXISTS "firstNameKeyId";
ALTER TABLE "KycCustomer" DROP COLUMN IF EXISTS "lastNameKeyId";
ALTER TABLE "Notification" DROP COLUMN IF EXISTS "messageKeyId";
ALTER TABLE "Transaction" DROP COLUMN IF EXISTS "receiverInfoKeyId";
ALTER TABLE "Transaction" DROP COLUMN IF EXISTS "senderInfoKeyId";
ALTER TABLE "User" DROP COLUMN IF EXISTS "emailKeyId";
ALTER TABLE "User" DROP COLUMN IF EXISTS "phoneKeyId";
DROP INDEX IF EXISTS "Transaction_status_createdAt_idx";
DROP INDEX IF EXISTS "Transaction_userId_createdAt_idx";
DROP INDEX IF EXISTS "Transaction_status_updatedAt_idx";
