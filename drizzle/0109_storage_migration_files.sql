-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║  0109 — File-level progress for storage moves                            ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- 0108 counted progress in stores (one encrypted file per workspace+category),
-- which sits still for a long time when one store holds many scans. The runner
-- now counts what the user actually cares about: files to copy, and files done.
--
-- Additive and idempotent; existing rows read as 0 and the card falls back to
-- the store count for them.

ALTER TABLE "storage_migrations" ADD COLUMN IF NOT EXISTS "total_files" integer DEFAULT 0 NOT NULL;
ALTER TABLE "storage_migrations" ADD COLUMN IF NOT EXISTS "done_files" integer DEFAULT 0 NOT NULL;
