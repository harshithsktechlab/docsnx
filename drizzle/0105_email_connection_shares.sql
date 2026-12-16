-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║  0105 — A mailbox shared between workspaces                              ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- A business workspace can use the SAME mailbox as Personal. The mailbox stays
-- one row in email_connections (one token, one watermark, each attachment listed
-- once); `company_id` there remains its main workspace (NULL = Personal), and
-- each row here is one more workspace its documents may be saved into.
--
-- Carries tenant_id and is registered in scripts/apply-rls.js.
-- Idempotent and forward-only.
CREATE TABLE IF NOT EXISTS "email_connection_shares" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  "connection_id" uuid NOT NULL REFERENCES "email_connections"("id") ON DELETE CASCADE,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "email_connection_shares_conn_company_uq"
  ON "email_connection_shares" ("connection_id", "company_id");
