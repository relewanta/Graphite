ALTER TABLE "orders"
  ADD COLUMN "created_at" TIMESTAMPTZ(3),
  ADD COLUMN "hidden_at" TIMESTAMPTZ(3),
  ADD COLUMN "presented_at" TIMESTAMPTZ(3),
  ADD COLUMN "check_attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "access_expires_at" TIMESTAMPTZ(3);

-- Existing requests retain the deadline already sent to Platega.
UPDATE "orders" SET
  "created_at" = "link_expires_at" - INTERVAL '15 minutes',
  "presented_at" = CASE WHEN "link_url" IS NOT NULL THEN CURRENT_TIMESTAMP END,
  "hidden_at" = CASE
    WHEN "state" IN ('CLOSING', 'CLOSED', 'PAID', 'REVIEW') OR "close_requested"
      OR "link_expires_at" <= CURRENT_TIMESTAMP THEN CURRENT_TIMESTAMP
  END;

ALTER TABLE "orders"
  ALTER COLUMN "created_at" SET NOT NULL,
  ALTER COLUMN "created_at" SET DEFAULT CURRENT_TIMESTAMP;

DROP INDEX "orders_one_active_per_user";
CREATE UNIQUE INDEX "orders_one_active_per_user" ON "orders"("user_id") WHERE "hidden_at" IS NULL;
CREATE INDEX "orders_user_id_created_at_idx" ON "orders"("user_id", "created_at");

UPDATE "orders" SET "next_check_at" = LEAST(CURRENT_TIMESTAMP, "next_check_at")
WHERE "hidden_at" IS NOT NULL AND "state" IN ('CREATING', 'WAITING', 'CLOSING', 'UNKNOWN', 'REVIEW');

UPDATE "orders" SET "next_check_at" = CASE
  WHEN "state" = 'CLOSED' AND "applied_at" IS NULL AND EXISTS (
    SELECT 1 FROM "payments" WHERE "order_id" = "orders"."id" AND "status" = 'CONFIRMED'
  ) THEN CURRENT_TIMESTAMP
  ELSE NULL
END WHERE "state" IN ('CLOSED', 'PAID');

ALTER TABLE "billing_callbacks" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0;

UPDATE "billing_notices" SET "next_attempt_at" = NULL
WHERE "kind" IN ('review', 'user_review', 'extra_payment', 'after_application', 'DISPUTED')
  AND "next_attempt_at" IS NOT NULL;
