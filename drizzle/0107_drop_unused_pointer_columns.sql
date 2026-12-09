-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║  0107 — Drop two pointer columns 0106 added and never used               ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- 0106 added `storage_connection_id` to documents and vault_json_files. The
-- design settled on carrying the drive inside the stored file reference itself
-- (`c:<connectionId>:<id>`, src/lib/storageDrives/fileRef.ts), so every existing
-- id column already records which drive an object is on and these two are
-- redundant. Nothing ever wrote to them. Dropped now, before anything reads
-- them, so there is never a second source of truth to drift.
--
-- Idempotent and forward-only.
ALTER TABLE "documents" DROP COLUMN IF EXISTS "storage_connection_id";
--> statement-breakpoint
ALTER TABLE "vault_json_files" DROP COLUMN IF EXISTS "storage_connection_id";
