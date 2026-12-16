-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║  0114 — storage_cleanups.source_key was too short                        ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- 0112 sized source_key for "<companyId|null>:<provider>" (≤ 54 chars). 0113's
-- switched-away accounts append their connection id, "<companyId>:<provider>:<id>",
-- which is 82 characters, so recording the old files of an account switch failed
-- and the old account was unlinked with nothing remembered to delete.
--
-- Widening a varchar is a metadata change; nothing is rewritten. Idempotent.

ALTER TABLE "storage_cleanups" ALTER COLUMN "source_key" TYPE varchar(128);
