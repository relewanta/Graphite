-- DropForeignKey
ALTER TABLE "billing_callbacks" DROP CONSTRAINT "billing_callbacks_order_id_fkey";

-- AlterTable
ALTER TABLE "billing_callbacks" ALTER COLUMN "order_id" DROP NOT NULL,
ALTER COLUMN "link_id" DROP NOT NULL;

-- CreateTable
CREATE TABLE "audit_log" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_log_pkey" PRIMARY KEY ("id")
);

-- AddForeignKey
ALTER TABLE "billing_callbacks" ADD CONSTRAINT "billing_callbacks_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;
