-- 0117 — Sharing a document directly: expiring secure links and sends by email.
--
-- One row per link made or email sent. Only the SHA-256 of a link's token is
-- kept, so the database cannot be used to open a link. An email send has no
-- token; its row is the history and what the hourly limit counts.
--
-- Carries tenant_id and is registered in scripts/apply-rls.js (run it after this).
-- Additive and idempotent.

CREATE TABLE IF NOT EXISTS "document_shares" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "created_by" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  -- 'link' | 'email'
  "kind" varchar(8) NOT NULL,
  "document_ids" uuid[] NOT NULL,
  "token_hash" varchar(64),
  "recipient_email" varchar(254),
  "expires_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "open_count" integer DEFAULT 0 NOT NULL,
  "last_opened_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "document_shares_token_uq"
  ON "document_shares" ("token_hash") WHERE "token_hash" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "document_shares_creator_idx"
  ON "document_shares" ("tenant_id", "created_by", "created_at" DESC);
