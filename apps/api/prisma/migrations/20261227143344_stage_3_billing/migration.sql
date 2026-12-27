-- CreateEnum
CREATE TYPE "OrderState" AS ENUM ('CREATING', 'WAITING', 'CLOSING', 'UNKNOWN', 'CLOSED', 'PAID', 'REVIEW');

-- AlterTable
ALTER TABLE "subscriptions" ADD COLUMN     "paid_until" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "orders" (
    "id" UUID NOT NULL,
    "sequence" BIGSERIAL NOT NULL,
    "user_id" UUID NOT NULL,
    "telegram_id" BIGINT NOT NULL,
    "amount_kopecks" INTEGER NOT NULL,
    "days" INTEGER NOT NULL,
    "devices" INTEGER NOT NULL,
    "main_squad_uuid" UUID NOT NULL,
    "traffic_bytes" BIGINT NOT NULL,
    "state" "OrderState" NOT NULL DEFAULT 'CREATING',
    "idempotency_key" UUID NOT NULL,
    "request_body" TEXT NOT NULL,
    "create_started_at" TIMESTAMPTZ(3),
    "create_blocked" BOOLEAN NOT NULL DEFAULT false,
    "link_id" UUID,
    "link_url" TEXT,
    "link_expires_at" TIMESTAMPTZ(3) NOT NULL,
    "payment_deadline" TIMESTAMPTZ(3),
    "can_cancel" BOOLEAN NOT NULL DEFAULT false,
    "close_requested" BOOLEAN NOT NULL DEFAULT false,
    "superseded" BOOLEAN NOT NULL DEFAULT false,
    "applied_at" TIMESTAMPTZ(3),
    "next_check_at" TIMESTAMPTZ(3) DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payments" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "status" TEXT NOT NULL,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_callbacks" (
    "key" TEXT NOT NULL,
    "order_id" UUID NOT NULL,
    "link_id" UUID NOT NULL,
    "payment_id" UUID NOT NULL,
    "body" JSONB NOT NULL,
    "next_check_at" TIMESTAMPTZ(3) DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_callbacks_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "billing_notices" (
    "order_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "telegram_id" BIGINT NOT NULL,
    "text" TEXT NOT NULL,
    "next_attempt_at" TIMESTAMPTZ(3) DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_notices_pkey" PRIMARY KEY ("order_id","kind")
);

-- CreateIndex
CREATE UNIQUE INDEX "orders_sequence_key" ON "orders"("sequence");

-- CreateIndex
CREATE UNIQUE INDEX "orders_idempotency_key_key" ON "orders"("idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "orders_link_id_key" ON "orders"("link_id");

-- CreateIndex
CREATE INDEX "orders_user_id_sequence_idx" ON "orders"("user_id", "sequence");

-- CreateIndex
CREATE INDEX "orders_next_check_at_idx" ON "orders"("next_check_at");

-- CreateIndex
CREATE UNIQUE INDEX "payments_order_id_key" ON "payments"("order_id");

-- CreateIndex
CREATE INDEX "billing_callbacks_next_check_at_idx" ON "billing_callbacks"("next_check_at");

-- CreateIndex
CREATE INDEX "billing_notices_next_attempt_at_idx" ON "billing_notices"("next_attempt_at");

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_callbacks" ADD CONSTRAINT "billing_callbacks_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_notices" ADD CONSTRAINT "billing_notices_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
