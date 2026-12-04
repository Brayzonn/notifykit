-- AlterTable
ALTER TABLE "customers" ADD COLUMN     "past_due_since" TIMESTAMP(3);

-- Backfill
UPDATE "customers" SET "past_due_since" = CURRENT_TIMESTAMP WHERE "subscription_status" = 'PAST_DUE';
