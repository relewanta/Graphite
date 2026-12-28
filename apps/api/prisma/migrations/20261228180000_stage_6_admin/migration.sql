-- AlterTable
ALTER TABLE "auth_identities" ADD COLUMN     "blocked_at" TIMESTAMPTZ(3),
ADD COLUMN     "chat_status_at" TIMESTAMPTZ(3),
ADD COLUMN     "username" TEXT,
ADD COLUMN     "username_seen_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "subscriptions" ADD COLUMN     "manual_until" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "audit_log" ADD COLUMN     "actor" TEXT NOT NULL DEFAULT 'CLI';

-- CreateTable
CREATE TABLE "admin_accounts" (
    "login" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "totp_secret" TEXT NOT NULL,
    "last_step" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "admin_accounts_pkey" PRIMARY KEY ("login")
);

-- CreateTable
CREATE TABLE "admin_sessions" (
    "token_hash" TEXT NOT NULL,
    "login" TEXT NOT NULL,
    "csrf" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "admin_sessions_pkey" PRIMARY KEY ("token_hash")
);

-- CreateTable
CREATE TABLE "admin_login_attempts" (
    "id" BIGSERIAL NOT NULL,
    "ip" TEXT NOT NULL,
    "login" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_login_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_audit" (
    "id" UUID NOT NULL,
    "actor" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    "detail" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_audit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_notifications" (
    "id" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "next_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "state" TEXT NOT NULL DEFAULT 'PENDING',

    CONSTRAINT "admin_notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "broadcasts" (
    "id" UUID NOT NULL,
    "actor" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "audience" TEXT NOT NULL,
    "media_type" TEXT,
    "media" BYTEA,
    "file_id" TEXT,
    "test_state" TEXT,
    "test_next_at" TIMESTAMPTZ(3),
    "launched_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "broadcasts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "broadcast_deliveries" (
    "broadcast_id" UUID NOT NULL,
    "chat_id" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'PENDING',
    "next_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reason" TEXT,

    CONSTRAINT "broadcast_deliveries_pkey" PRIMARY KEY ("broadcast_id","chat_id")
);

-- CreateTable
CREATE TABLE "admin_send_limits" (
    "key" TEXT NOT NULL,
    "next_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "admin_send_limits_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE INDEX "admin_sessions_expires_at_idx" ON "admin_sessions"("expires_at");

-- CreateIndex
CREATE INDEX "admin_login_attempts_ip_created_at_idx" ON "admin_login_attempts"("ip", "created_at");

-- CreateIndex
CREATE INDEX "admin_login_attempts_login_created_at_idx" ON "admin_login_attempts"("login", "created_at");

-- CreateIndex
CREATE INDEX "admin_login_attempts_created_at_idx" ON "admin_login_attempts"("created_at");

-- CreateIndex
CREATE INDEX "admin_audit_created_at_idx" ON "admin_audit"("created_at");

-- CreateIndex
CREATE INDEX "admin_notifications_state_next_at_idx" ON "admin_notifications"("state", "next_at");

-- CreateIndex
CREATE INDEX "broadcasts_test_state_test_next_at_idx" ON "broadcasts"("test_state", "test_next_at");

-- CreateIndex
CREATE INDEX "broadcast_deliveries_state_next_at_idx" ON "broadcast_deliveries"("state", "next_at");

-- CreateIndex
CREATE INDEX "broadcast_deliveries_chat_id_idx" ON "broadcast_deliveries"("chat_id");

-- CreateIndex
CREATE INDEX "auth_identities_provider_username_idx" ON "auth_identities"("provider", "username");

-- AddForeignKey
ALTER TABLE "admin_sessions" ADD CONSTRAINT "admin_sessions_login_fkey" FOREIGN KEY ("login") REFERENCES "admin_accounts"("login") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "broadcast_deliveries" ADD CONSTRAINT "broadcast_deliveries_broadcast_id_fkey" FOREIGN KEY ("broadcast_id") REFERENCES "broadcasts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
