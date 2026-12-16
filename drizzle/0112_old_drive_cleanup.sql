-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║  0112 — Deleting the old copy after a drive switch                       ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- A drive-to-drive move never deletes the originals. This remembers WHICH files
-- it left on each old drive so the account admin can later choose to move them
-- to that drive's trash, and counts the daily reminders sent about it.
-- See src/lib/storageDrives/cleanup.ts.
--
--   storage_cleanups        one per old drive with something left to delete
--   storage_cleanup_files   the old item ids (never folders) recorded for it
--   system_configs.old_drive_reminder_days   reminders per cleanup; NULL = 5
--
-- Carries tenant_id and is registered in scripts/apply-rls.js (run it after this).
-- Additive and idempotent. Moves made before this have nothing recorded.

CREATE TABLE IF NOT EXISTS "storage_cleanups" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  -- The drive the files were left on: "<companyId|null>:<provider>".
  "source_key" varchar(64) NOT NULL,
  -- The company whose drive it was (NULL = Personal). Leaves with the company.
  "company_id" uuid REFERENCES "companies"("id") ON DELETE CASCADE,
  "provider" varchar(16) NOT NULL,
  -- storage_connections.id, or NULL for the tenant's original Google grant.
  "connection_id" uuid,
  -- The account the files are in; deletion refuses if the sign-in has changed.
  "account_email" text,
  -- collecting | ready | deleting | deleted | unavailable
  "status" varchar(16) DEFAULT 'collecting' NOT NULL,
  "notices_sent" integer DEFAULT 0 NOT NULL,
  "last_notice_on" date,
  "skipped_at" timestamp with time zone,
  "deleted_at" timestamp with time zone,
  "deleted_files" integer DEFAULT 0 NOT NULL,
  "last_error" text,
  "heartbeat_at" timestamp with time zone,
  "created_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "storage_cleanups_open_uq"
  ON "storage_cleanups" ("tenant_id", "source_key")
  WHERE "status" IN ('collecting', 'ready', 'deleting');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "storage_cleanups_tenant_idx"
  ON "storage_cleanups" ("tenant_id", "created_at" DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "storage_cleanup_files" (
  "cleanup_id" uuid NOT NULL REFERENCES "storage_cleanups"("id") ON DELETE CASCADE,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "item_id" varchar(255) NOT NULL,
  "deleted_at" timestamp with time zone,
  PRIMARY KEY ("cleanup_id", "item_id")
);
--> statement-breakpoint
ALTER TABLE "system_configs" ADD COLUMN IF NOT EXISTS "old_drive_reminder_days" integer;
