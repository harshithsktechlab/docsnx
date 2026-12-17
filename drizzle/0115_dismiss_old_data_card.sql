-- 0115 — a finished "Old data in <drive>" card can be closed by the admin.
-- The row is kept as the record of what was done; only the card is hidden. Idempotent.

ALTER TABLE "storage_cleanups" ADD COLUMN IF NOT EXISTS "dismissed_at" timestamp with time zone;
