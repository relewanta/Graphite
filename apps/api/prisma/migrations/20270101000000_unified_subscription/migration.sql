ALTER TABLE "subscriptions" ADD COLUMN "public_token" TEXT;
CREATE UNIQUE INDEX "subscriptions_public_token_key" ON "subscriptions"("public_token");

ALTER TABLE "white_access" ADD COLUMN "delivery_failures" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "subscriptions"
    DROP CONSTRAINT "subscriptions_device_limit_check",
    DROP CONSTRAINT "subscriptions_confirmed_device_limit_check",
    ADD CONSTRAINT "subscriptions_device_limit_check" CHECK ("device_limit" = 1 OR "device_limit" BETWEEN 3 AND 10),
    ADD CONSTRAINT "subscriptions_confirmed_device_limit_check" CHECK (
        "confirmed_device_limit" = 1 OR "confirmed_device_limit" BETWEEN 3 AND 10
    );

ALTER TABLE "white_access"
    DROP CONSTRAINT "white_access_device_limit_check",
    ADD CONSTRAINT "white_access_device_limit_check" CHECK ("device_limit" = 1 OR "device_limit" BETWEEN 3 AND 10);
