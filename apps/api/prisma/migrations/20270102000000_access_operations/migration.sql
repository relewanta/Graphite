CREATE TYPE "AccessOperationStep" AS ENUM ('DETACH', 'MAIN_REVOKE', 'MAIN_RESET', 'WHITE_LOOKUP', 'WHITE_REVOKE', 'WHITE_RESET');

CREATE TABLE "access_operations" (
    "id" UUID NOT NULL,
    "subscription_id" UUID NOT NULL,
    "step" "AccessOperationStep" NOT NULL,
    "device_id" TEXT,
    "hwid" TEXT,
    "attached_at" TIMESTAMPTZ(3),
    "white_user_id" BIGINT,
    "white_previous_url" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(3),
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "access_operations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "access_operations_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "subscriptions"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "access_operations_subscription_id_created_at_idx" ON "access_operations"("subscription_id", "created_at");
CREATE INDEX "access_operations_completed_at_next_attempt_at_idx" ON "access_operations"("completed_at", "next_attempt_at");
CREATE UNIQUE INDEX "access_operations_one_pending" ON "access_operations"("subscription_id") WHERE "completed_at" IS NULL;

ALTER TABLE "white_access"
    ALTER COLUMN "device_limit" SET DEFAULT 0,
    DROP CONSTRAINT "white_access_device_limit_check",
    ADD CONSTRAINT "white_access_device_limit_check" CHECK ("device_limit" IN (0, 1) OR "device_limit" BETWEEN 3 AND 10);
UPDATE "white_access"
SET "next_attempt_at" = CURRENT_TIMESTAMP, "attempts" = 0
WHERE "panel_user_id" IS NOT NULL AND "device_limit" <> 0;
