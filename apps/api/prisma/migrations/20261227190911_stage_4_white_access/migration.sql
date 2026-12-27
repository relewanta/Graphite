-- CreateEnum
CREATE TYPE "ReminderState" AS ENUM ('PENDING', 'UNKNOWN', 'SENT', 'SKIPPED', 'BLOCKED');

-- CreateEnum
CREATE TYPE "OrderKind" AS ENUM ('SUBSCRIPTION', 'TRAFFIC_PACKAGE');

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "kind" "OrderKind" NOT NULL DEFAULT 'SUBSCRIPTION';

-- CreateTable
CREATE TABLE "white_access" (
    "subscription_id" UUID NOT NULL,
    "telegram_id" BIGINT NOT NULL,
    "target_bytes" BIGINT NOT NULL,
    "trial_granted" BOOLEAN NOT NULL DEFAULT false,
    "panel_user_id" BIGINT,
    "subscription_url" TEXT,
    "expires_at" TIMESTAMPTZ(3),
    "issued_at" TIMESTAMPTZ(3),
    "revision" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "white_access_pkey" PRIMARY KEY ("subscription_id")
);

-- CreateTable
CREATE TABLE "subscription_reminders" (
    "subscription_id" UUID NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "days" INTEGER NOT NULL,
    "telegram_id" BIGINT NOT NULL,
    "state" "ReminderState" NOT NULL DEFAULT 'PENDING',
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "subscription_reminders_pkey" PRIMARY KEY ("subscription_id","expires_at","days")
);

-- CreateIndex
CREATE UNIQUE INDEX "white_access_panel_user_id_key" ON "white_access"("panel_user_id");

-- CreateIndex
CREATE INDEX "white_access_next_attempt_at_idx" ON "white_access"("next_attempt_at");

-- CreateIndex
CREATE INDEX "subscription_reminders_state_next_attempt_at_idx" ON "subscription_reminders"("state", "next_attempt_at");

-- AddForeignKey
ALTER TABLE "white_access" ADD CONSTRAINT "white_access_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "subscriptions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscription_reminders" ADD CONSTRAINT "subscription_reminders_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "subscriptions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
