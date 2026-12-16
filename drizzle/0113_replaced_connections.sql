-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║  0113 — Switching to another account of the SAME drive provider          ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- A workspace had at most one connection per provider, so connecting a second
-- OneDrive (or company Google Drive) account overwrote the first and stranded
-- every file whose reference named it. "Switch account" now keeps the old
-- connection row beside the new one, marked `replaced_at`, so the files can be
-- copied from the old account to the new one by the ordinary move and the old
-- account is unlinked afterwards (or after the admin deletes its old data).
--
-- A replaced row is never what a workspace writes to: lookups by (workspace,
-- provider) skip it, and the two unique indexes below only cover live rows.
--
-- Additive; the indexes are rebuilt with a narrower predicate. Idempotent.

ALTER TABLE "storage_connections" ADD COLUMN IF NOT EXISTS "replaced_at" timestamp with time zone;
--> statement-breakpoint
DROP INDEX IF EXISTS "storage_connections_personal_uq";
--> statement-breakpoint
DROP INDEX IF EXISTS "storage_connections_company_uq";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "storage_connections_personal_uq"
  ON "storage_connections" ("tenant_id", "provider")
  WHERE "company_id" IS NULL AND "replaced_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "storage_connections_company_uq"
  ON "storage_connections" ("tenant_id", "company_id", "provider")
  WHERE "company_id" IS NOT NULL AND "replaced_at" IS NULL;
