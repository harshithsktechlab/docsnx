-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║  0106 — More than one storage drive (OneDrive, per-company drives)       ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- Until now a tenant had ONE drive: the Google Drive grant on the `tenants`
-- row, shared by Personal and every company through sub-folders.
--
-- The tenant's Google grant stays exactly where it is (tenants.google_drive_*)
-- and remains "the Personal Google Drive". This migration adds the OTHER drives:
--
--   storage_connections   one row per extra drive — OneDrive for Personal, or a
--                         company's own Google/OneDrive. company_id NULL =
--                         Personal. Tokens are encrypted (encryptField).
--
-- Which drive a workspace WRITES to is a pointer, not a flag in that table:
--
--   tenants.personal_storage_provider   'google_drive' (default) | 'onedrive'
--   companies.storage_source            'personal' (default, "same as Personal")
--                                       | 'own'
--   companies.storage_provider          for 'own': 'google_drive' | 'onedrive'
--
-- Which drive a stored object LIVES on is recorded on the pointer:
--
--   documents.storage_connection_id, vault_json_files.storage_connection_id
--   NULL = the tenant's own Google grant (every object written before this
--   migration), otherwise a storage_connections row. This is what lets a
--   workspace switch drives while its older documents stay where they are.
--
-- Carries tenant_id and is registered in scripts/apply-rls.js.
-- Idempotent and forward-only; nothing is dropped, no row is rewritten.

CREATE TABLE IF NOT EXISTS "storage_connections" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "company_id" uuid REFERENCES "companies"("id") ON DELETE CASCADE,
  "provider" varchar(16) NOT NULL,
  -- encryptField() ciphertext of the token JSON; NULL once disconnected while
  -- stored objects still point at the row (so the UI can say "reconnect").
  "tokens" text,
  "account_email" varchar(320),
  "root_folder_id" varchar(128),
  "enabled" boolean DEFAULT true NOT NULL,
  "status" varchar(16) DEFAULT 'active' NOT NULL,
  "usage_bytes" bigint,
  "limit_bytes" bigint,
  "quota_checked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- One row per (workspace, provider). NULLs are distinct in Postgres, so the
-- rule is two partial indexes, the same shape as vault_json_files.
CREATE UNIQUE INDEX IF NOT EXISTS "storage_connections_personal_uq"
  ON "storage_connections" ("tenant_id", "provider") WHERE "company_id" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "storage_connections_company_uq"
  ON "storage_connections" ("tenant_id", "company_id", "provider") WHERE "company_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "tenants"
  ADD COLUMN IF NOT EXISTS "personal_storage_provider" varchar(16) DEFAULT 'google_drive' NOT NULL;
--> statement-breakpoint
ALTER TABLE "companies"
  ADD COLUMN IF NOT EXISTS "storage_source" varchar(16) DEFAULT 'personal' NOT NULL;
--> statement-breakpoint
ALTER TABLE "companies"
  ADD COLUMN IF NOT EXISTS "storage_provider" varchar(16);
--> statement-breakpoint
-- NO ACTION on purpose: a row that objects still point at must not vanish and
-- turn those pointers into "the tenant's Google Drive".
ALTER TABLE "documents"
  ADD COLUMN IF NOT EXISTS "storage_connection_id" uuid REFERENCES "storage_connections"("id");
--> statement-breakpoint
ALTER TABLE "vault_json_files"
  ADD COLUMN IF NOT EXISTS "storage_connection_id" uuid REFERENCES "storage_connections"("id");
