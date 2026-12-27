CREATE UNIQUE INDEX "orders_one_active_per_user"
ON "orders"("user_id")
WHERE "state" IN ('CREATING', 'WAITING', 'CLOSING', 'UNKNOWN');
