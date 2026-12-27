-- Existing active trials get the new, one-time quota.
INSERT INTO "white_access" ("subscription_id", "telegram_id", "target_bytes", "trial_granted", "next_attempt_at")
SELECT s."id", t."telegram_id", 1073741824, true, CURRENT_TIMESTAMP
FROM "subscriptions" s
JOIN "panel_tasks" t ON t."subscription_id" = s."id"
WHERE s."state" = 'ISSUED' AND s."paid_until" IS NULL AND s."expires_at" > CURRENT_TIMESTAMP
ON CONFLICT ("subscription_id") DO NOTHING;

-- Queue reminders for access already confirmed by the panel.
INSERT INTO "subscription_reminders" ("subscription_id", "expires_at", "days", "telegram_id", "next_attempt_at")
SELECT s."id", s."expires_at", offsets.days, t."telegram_id", s."expires_at" - offsets.days * INTERVAL '24 hours'
FROM "subscriptions" s
JOIN "panel_tasks" t ON t."subscription_id" = s."id"
CROSS JOIN (VALUES (1), (3)) AS offsets(days)
WHERE s."panel_user_id" IS NOT NULL AND s."expires_at" > CURRENT_TIMESTAMP
  AND (offsets.days = 1 OR s."paid_until" IS NOT NULL)
ON CONFLICT ("subscription_id", "expires_at", "days") DO NOTHING;
