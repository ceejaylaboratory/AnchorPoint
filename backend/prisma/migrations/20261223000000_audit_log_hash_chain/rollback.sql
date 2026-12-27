-- Rollback for 20261223000000_audit_log_hash_chain. Entries are kept; the chain,
-- request ids and target column (for entries written since) are lost.

DROP TRIGGER IF EXISTS "AdminUser_audit_role" ON "AdminUser";
DROP TRIGGER IF EXISTS "AdminConfigAuditLog_no_truncate" ON "AdminConfigAuditLog";
DROP TRIGGER IF EXISTS "AdminConfigAuditLog_chain" ON "AdminConfigAuditLog";
DROP FUNCTION IF EXISTS "audit_admin_role_change"();
DROP FUNCTION IF EXISTS "verify_admin_audit_chain"();
DROP FUNCTION IF EXISTS "chain_admin_audit_log"();
DROP FUNCTION IF EXISTS "admin_audit_row_hash"("AdminConfigAuditLog");
ALTER TABLE "AdminConfigAuditLog" DROP COLUMN IF EXISTS "previousHash";
ALTER TABLE "AdminConfigAuditLog" DROP COLUMN IF EXISTS "hash";
ALTER TABLE "AdminConfigAuditLog" DROP COLUMN IF EXISTS "sequence";
ALTER TABLE "AdminConfigAuditLog" DROP COLUMN IF EXISTS "requestId";
ALTER TABLE "AdminConfigAuditLog" DROP COLUMN IF EXISTS "targetEntity";
