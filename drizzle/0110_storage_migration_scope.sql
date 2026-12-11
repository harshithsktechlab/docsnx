-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║  0110 — Which workspaces a storage move covers                           ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- A move used to scan every workspace of the tenant, so a problem in a
-- workspace the switch had nothing to do with (say Personal has no drive
-- connected) made an unrelated company's switch end as failed.
--
-- `scope_workspaces` lists the workspaces the run covers: the string 'personal'
-- and/or company ids. NULL means every workspace — the behaviour of every row
-- written before this migration.
--
-- Additive and idempotent.

ALTER TABLE "storage_migrations" ADD COLUMN IF NOT EXISTS "scope_workspaces" jsonb;
