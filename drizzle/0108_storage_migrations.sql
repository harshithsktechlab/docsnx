-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║  0108 — Moving a workspace's files when its storage drive changes        ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- Switching drive now moves what was already stored to the new drive, in the
-- background. One row per run, so the Settings card can show progress and a run
-- that dies with the server can be picked up again.
--
-- `heartbeat_at` is the lease: a runner claims a job by moving it to 'running'
-- and keeps the timestamp fresh. A 'running' job whose heartbeat has gone stale
-- belongs to a dead process and may be claimed again.
--
-- At most one ACTIVE (queued/running) job per tenant — the partial unique index
-- below. A switch made while one is running sets `rerun` instead of starting a
-- second, and the runner goes round again when it finishes.
--
-- Carries tenant_id and is registered in scripts/apply-rls.js.
-- Idempotent and forward-only; nothing is dropped, no row is rewritten.

CREATE TABLE IF NOT EXISTS "storage_migrations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
  -- queued | running | done | partial | failed
  "status" varchar(16) DEFAULT 'queued' NOT NULL,
  -- Progress is counted in stores (one encrypted file per workspace+category),
  -- because that is known up front; files moved is reported alongside.
  "total_stores" integer DEFAULT 0 NOT NULL,
  "processed_stores" integer DEFAULT 0 NOT NULL,
  "failed_stores" integer DEFAULT 0 NOT NULL,
  "moved_files" integer DEFAULT 0 NOT NULL,
  "last_error" text,
  "rerun" boolean DEFAULT false NOT NULL,
  -- The drive the switch left, so it is unlinked at the end if it is then empty.
  "leave_provider" varchar(16),
  "leave_company_id" uuid,
  "created_by" uuid,
  "heartbeat_at" timestamp with time zone,
  "started_at" timestamp with time zone,
  "finished_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "storage_migrations_active_uq"
  ON "storage_migrations" ("tenant_id") WHERE "status" IN ('queued', 'running');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "storage_migrations_tenant_idx"
  ON "storage_migrations" ("tenant_id", "created_at" DESC);
