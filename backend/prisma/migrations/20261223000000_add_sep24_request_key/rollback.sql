-- Rollback for 20261223000000_add_sep24_request_key.

DROP INDEX IF EXISTS "Transaction_sep24RequestKey_key";
ALTER TABLE "Transaction" DROP COLUMN IF EXISTS "sep24RequestKey";
