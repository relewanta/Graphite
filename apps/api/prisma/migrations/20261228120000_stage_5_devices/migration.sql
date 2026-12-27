ALTER TYPE "OrderKind" ADD VALUE 'DEVICE_ADDON';

ALTER TABLE "orders"
    ADD COLUMN "device_baseline" INTEGER,
    ADD COLUMN "device_term_ends_at" TIMESTAMPTZ(3),
    ADD COLUMN "reduction_version" INTEGER;

ALTER TABLE "subscriptions"
    ADD COLUMN "device_limit" INTEGER NOT NULL DEFAULT 3 CHECK ("device_limit" BETWEEN 3 AND 10),
    ADD COLUMN "confirmed_device_limit" INTEGER NOT NULL DEFAULT 3 CHECK ("confirmed_device_limit" BETWEEN 3 AND 10),
    ADD COLUMN "device_reset_revision" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "confirmed_reset_revision" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "devices_to_remove" INTEGER NOT NULL DEFAULT 0 CHECK ("devices_to_remove" BETWEEN 0 AND 7),
    ADD COLUMN "reduction_version" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "white_access"
    ADD COLUMN "device_limit" INTEGER NOT NULL DEFAULT 3 CHECK ("device_limit" BETWEEN 3 AND 10),
    ADD COLUMN "device_reset_revision" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "device_changes" (
    "subscription_id" UUID NOT NULL REFERENCES "subscriptions"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "effective_at" TIMESTAMPTZ(3) NOT NULL,
    "device_limit" INTEGER NOT NULL CHECK ("device_limit" BETWEEN 3 AND 10),
    CONSTRAINT "device_changes_pkey" PRIMARY KEY ("subscription_id", "effective_at")
);

CREATE INDEX "device_changes_effective_at_idx" ON "device_changes"("effective_at");
