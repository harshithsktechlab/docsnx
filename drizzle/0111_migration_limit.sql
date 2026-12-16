-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║  0111 — A limit on drive-to-drive data migration                         ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- Each account may move a set amount of data between drives for free, in total
-- across all its switches; more is bought as an add-on. See
-- src/lib/storageDrives/allowance.ts.
--
--   system_configs.max_migration_gb   free allowance; NULL = built-in 10 GB
--   addons.migration_gb               extra migration one unit of an add-on sells
--   storage_migrations.moved_bytes    what a run uploaded — the used balance
--   storage_migrations.deferred_*     what a run left behind for lack of balance
--
-- Additive and idempotent. Runs before this count as having used nothing.

ALTER TABLE "system_configs" ADD COLUMN IF NOT EXISTS "max_migration_gb" integer;
ALTER TABLE "addons" ADD COLUMN IF NOT EXISTS "migration_gb" integer DEFAULT 0 NOT NULL;
ALTER TABLE "storage_migrations" ADD COLUMN IF NOT EXISTS "moved_bytes" bigint DEFAULT 0 NOT NULL;
ALTER TABLE "storage_migrations" ADD COLUMN IF NOT EXISTS "deferred_files" integer DEFAULT 0 NOT NULL;
ALTER TABLE "storage_migrations" ADD COLUMN IF NOT EXISTS "deferred_bytes" bigint DEFAULT 0 NOT NULL;
ALTER TABLE "storage_migrations" ADD COLUMN IF NOT EXISTS "deferred_dismissed_at" timestamp with time zone;
