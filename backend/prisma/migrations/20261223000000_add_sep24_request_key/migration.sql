-- Deduplicates concurrent SEP-24 interactive requests. NULL for every other transaction.
ALTER TABLE "Transaction" ADD COLUMN "sep24RequestKey" TEXT;

CREATE UNIQUE INDEX "Transaction_sep24RequestKey_key" ON "Transaction"("sep24RequestKey");
