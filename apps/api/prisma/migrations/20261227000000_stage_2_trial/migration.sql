-- CreateEnum
CREATE TYPE "TrialState" AS ENUM ('PENDING', 'ISSUED', 'FAILED');

-- CreateEnum
CREATE TYPE "PanelTaskState" AS ENUM ('PENDING', 'DONE', 'FAILED');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth_identities" (
    "provider" TEXT NOT NULL,
    "external_id" TEXT NOT NULL,
    "user_id" UUID NOT NULL,

    CONSTRAINT "auth_identities_pkey" PRIMARY KEY ("provider","external_id")
);

-- CreateTable
CREATE TABLE "subscriptions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "state" "TrialState" NOT NULL DEFAULT 'PENDING',
    "expires_at" TIMESTAMPTZ(3),
    "panel_user_id" BIGINT,
    "subscription_url" TEXT,

    CONSTRAINT "subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "panel_tasks" (
    "id" UUID NOT NULL,
    "subscription_id" UUID NOT NULL,
    "username" TEXT NOT NULL,
    "telegram_id" BIGINT NOT NULL,
    "main_squad_uuid" UUID NOT NULL,
    "state" "PanelTaskState" NOT NULL DEFAULT 'PENDING',
    "expires_at" TIMESTAMPTZ(3),
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "panel_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "subscriptions_user_id_key" ON "subscriptions"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "subscriptions_panel_user_id_key" ON "subscriptions"("panel_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "panel_tasks_subscription_id_key" ON "panel_tasks"("subscription_id");

-- CreateIndex
CREATE UNIQUE INDEX "panel_tasks_username_key" ON "panel_tasks"("username");

-- CreateIndex
CREATE INDEX "panel_tasks_state_next_attempt_at_idx" ON "panel_tasks"("state", "next_attempt_at");

-- AddForeignKey
ALTER TABLE "auth_identities" ADD CONSTRAINT "auth_identities_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "panel_tasks" ADD CONSTRAINT "panel_tasks_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "subscriptions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

