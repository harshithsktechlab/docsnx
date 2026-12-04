-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║  0104 — Email attachment sync (Gmail / Outlook)                          ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- A person can connect a mailbox so DocsNX lists the documents that arrive as
-- attachments, for them to review and import. Two tables:
--
--   email_connections — one row per connected mailbox. Per USER (users.id), not
--     per tenant: Drive is the workspace's, a mailbox is a person's. Holds the
--     provider refresh token as encryptField() ciphertext, never plaintext.
--   email_candidates  — one row per attachment found. ONLY metadata: sender,
--     subject, attachment name/type/size. Never the body, a snippet or bytes —
--     the bytes are fetched from the provider on demand, after the user approves.
--
-- Both carry tenant_id and are registered in scripts/apply-rls.js.
-- Idempotent and forward-only.
CREATE TABLE IF NOT EXISTS "email_connections" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "company_id" uuid REFERENCES "companies"("id") ON DELETE SET NULL,
  "provider" varchar(16) NOT NULL,
  "account_email" varchar(320) NOT NULL,
  "refresh_token" text NOT NULL,
  "status" varchar(16) DEFAULT 'active' NOT NULL,
  "cursor_at" timestamp with time zone NOT NULL,
  "last_sync_at" timestamp with time zone,
  "last_error" text,
  "daily_digest_enabled" boolean DEFAULT true NOT NULL,
  "last_digest_at" timestamp with time zone,
  -- Set when the person opens the app (login catch-up) or the review list; the
  -- daily push is for people who have NOT, so it stays quiet for those who have.
  "last_opened_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "email_connections_user_provider_acct_uq"
  ON "email_connections" ("user_id", "provider", "account_email");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "email_connections_status_idx" ON "email_connections" ("status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "email_candidates" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "connection_id" uuid NOT NULL REFERENCES "email_connections"("id") ON DELETE CASCADE,
  "provider_message_id" varchar(255) NOT NULL,
  "provider_attachment_id" varchar(1024) NOT NULL,
  "sender_email" varchar(320),
  "subject" text,
  "filename" varchar(500) NOT NULL,
  "mime" varchar(255),
  "size_bytes" integer,
  "received_at" timestamp with time zone NOT NULL,
  "status" varchar(16) DEFAULT 'pending' NOT NULL,
  "note" text,
  "digest_notified_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- A re-sync (cursor overlap, a retried run) must never list an attachment twice.
-- md5() because a Gmail attachment id can be several hundred characters, which
-- is past what a btree index entry comfortably holds.
CREATE UNIQUE INDEX IF NOT EXISTS "email_candidates_attachment_uq"
  ON "email_candidates" ("connection_id", "provider_message_id", md5("provider_attachment_id"));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "email_candidates_user_status_idx"
  ON "email_candidates" ("user_id", "status", "received_at");
