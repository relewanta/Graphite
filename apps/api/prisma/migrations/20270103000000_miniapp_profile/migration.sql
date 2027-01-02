ALTER TABLE "auth_identities" ADD COLUMN "onboarding_done" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "subscription_reminders" ADD COLUMN "sent_at" TIMESTAMPTZ(3);
