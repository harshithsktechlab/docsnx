-- 0116 — the free data migration limit is per drive switch, not per account.
--   switch_id        which switch a run belongs to; a retry reuses it
--   free_used_bytes  taken from that switch's free amount
--   addon_bytes      taken from bought add-on GB (the only balance that carries over)
-- Additive and idempotent. Each earlier run counts as its own switch.

ALTER TABLE "storage_migrations" ADD COLUMN IF NOT EXISTS "switch_id" uuid DEFAULT gen_random_uuid() NOT NULL;
--> statement-breakpoint
ALTER TABLE "storage_migrations" ADD COLUMN IF NOT EXISTS "free_used_bytes" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "storage_migrations" ADD COLUMN IF NOT EXISTS "addon_bytes" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE "storage_migrations" SET "free_used_bytes" = "moved_bytes" WHERE "free_used_bytes" = 0 AND "addon_bytes" = 0;
