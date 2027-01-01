import { randomUUID } from 'node:crypto';
import { after } from 'next/server';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { withTenant } from '../db';
import { companies, storageConnections, storageMigrations } from '@/db/schema';
import { ACTIONS, auditSentence, writeAudit } from '../audit';
import { getMigrationAllowance } from './allowance';
import { hasOpenCleanup, settleAfterCleanRun } from './cleanup';
import { getWriteTarget } from './connections';
import { disconnectDrive } from './manage';
import {
  type MigrationOutcome,
  linkedDrives,
  listWorkspaces,
  loadTenant,
  migrateTenantFiles,
  PERSONAL_SCOPE,
} from './migrate';
import { countHeldBy } from './status';
import { STORAGE_PROVIDER_LABEL, type StorageProvider } from './types';

/**
 * Runs "move the files to the new drive" as a background job the Settings card
 * can watch.
 *
 * ── LEASE, NOT LOCK ────────────────────────────────────────────────────────
 * A runner claims a job by flipping it to `running` and keeps `heartbeat_at`
 * fresh from a timer. A `running` job whose heartbeat has gone stale belongs to
 * a process that died (a restart, a deploy) and is claimed again — by whoever
 * next looks at the status, so a restart resumes the move within one poll with
 * no scheduler to install. Files already moved are skipped on the next pass
 * (their references are already on the destination), so resuming is cheap.
 *
 * At most one active job per tenant (a partial unique index). A switch made
 * while one is running sets `rerun`, and the runner goes round again when it
 * finishes: the rule it applies is "files go to where each workspace writes
 * NOW", so a second switch is just a newer answer to the same question.
 */

const STALE_MS = 90_000;
const HEARTBEAT_MS = 20_000;
const MAX_ROUNDS = 3;

type Actor = { id: string; tenantId: string };
type Leave = { provider: StorageProvider; companyId: string | null } | null;

export interface MigrationView {
  id: string;
  status: 'queued' | 'running' | 'done' | 'partial' | 'failed';
  totalStores: number;
  processedStores: number;
  failedStores: number;
  movedFiles: number;
  /** Files to copy and files handled so far; 0 until the scan has counted them. */
  totalFiles: number;
  doneFiles: number;
  error: string | null;
  finishedAt: string | null;
  /** Uploaded by this run, and left on the old drive because the allowance ran out. */
  movedBytes: number;
  deferredFiles: number;
  deferredBytes: number;
}

function view(row: typeof storageMigrations.$inferSelect): MigrationView {
  return {
    id: row.id,
    status: row.status as MigrationView['status'],
    totalStores: row.totalStores,
    processedStores: row.processedStores,
    failedStores: row.failedStores,
    movedFiles: row.movedFiles,
    totalFiles: row.totalFiles,
    doneFiles: row.doneFiles,
    error: row.lastError ?? null,
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    movedBytes: row.movedBytes,
    deferredFiles: row.deferredFiles,
    deferredBytes: row.deferredBytes,
  };
}

/** Start the runner after the response is sent; fall back to a plain background call outside a request. */
function schedule(run: () => Promise<void>) {
  const safe = () => run().catch((error) => console.error('[storage-migrate] runner crashed:', error));
  try {
    after(safe);
  } catch {
    void safe();
  }
}

/**
 * The workspaces a switch made in `workspace` can change the destination of.
 *   a company        → that company
 *   Personal (null)  → Personal, plus every company that follows Personal
 * A company with its own drive is not touched by Personal's switch, and a
 * company's switch never touches Personal or another company.
 */
export async function workspacesAffectedBy(tenantId: string, workspace: string | null): Promise<string[]> {
  if (workspace) return [workspace];
  const following = await withTenant(tenantId, (tx) =>
    tx.select({ id: companies.id }).from(companies).where(and(
      eq(companies.tenantId, tenantId),
      isNull(companies.deletedAt),
      sql`${companies.storageSource} <> 'own'`,
    )),
  );
  return [PERSONAL_SCOPE, ...following.map((c) => c.id)];
}

/** Two requests for the same run: everything either asked for. `null` (all) wins. */
export function mergeScopes(a: string[] | null | undefined, b: string[] | null | undefined): string[] | null {
  if (!a || !b) return null;
  return [...new Set([...a, ...b])];
}

/**
 * Makes sure this tenant's files are being moved to where its workspaces write
 * now. Safe to call after every switch: with a job already active it only asks
 * that one to go round again.
 */
export async function ensureMigration(args: {
  tenantId: string;
  actor: Actor;
  req: Request;
  leave?: Leave;
  /**
   * The workspace whose drive changed (`null` = Personal). Limits the run to the
   * workspaces that switch affects; omit to cover every workspace.
   */
  workspace?: string | null;
  /**
   * The drive or account files go to has changed, which starts a new free
   * allowance. Without it (a retry, a sign-in again) the last switch's is used.
   */
  newSwitch?: boolean;
}): Promise<MigrationView> {
  const { tenantId, actor, req } = args;
  const scope = args.workspace === undefined ? null : await workspacesAffectedBy(tenantId, args.workspace);

  const previous = args.newSwitch ? null : await lastSwitch(tenantId, args.workspace);

  const inserted = await withTenant(tenantId, (tx) =>
    tx.insert(storageMigrations)
      .values({
        tenantId,
        status: 'queued',
        createdBy: actor.id,
        leaveProvider: args.leave?.provider ?? null,
        leaveCompanyId: args.leave?.companyId ?? null,
        scopeWorkspaces: scope,
        ...(previous ? { switchId: previous } : {}),
      })
      .onConflictDoNothing()
      .returning(),
  );

  if (inserted[0]) {
    const jobId = inserted[0].id;
    schedule(() => runMigrationJob({ jobId, tenantId, actor, req }));
    return view(inserted[0]);
  }

  // One is already active: ask it to go round once more, widening what it
  // covers to include this switch, and remember the drive just left.
  const [running] = await withTenant(tenantId, (tx) =>
    tx.select({ scope: storageMigrations.scopeWorkspaces }).from(storageMigrations)
      .where(and(
        eq(storageMigrations.tenantId, tenantId),
        sql`${storageMigrations.status} IN ('queued', 'running')`,
      ))
      .limit(1),
  );
  const [active] = await withTenant(tenantId, (tx) =>
    tx.update(storageMigrations)
      .set({
        scopeWorkspaces: mergeScopes(running?.scope, scope),
        rerun: true,
        ...(args.leave ? { leaveProvider: args.leave.provider, leaveCompanyId: args.leave.companyId } : {}),
        ...(args.newSwitch ? { switchId: randomUUID(), freeUsedBytes: 0 } : {}),
        updatedAt: new Date(),
      })
      .where(and(
        eq(storageMigrations.tenantId, tenantId),
        sql`${storageMigrations.status} IN ('queued', 'running')`,
      ))
      .returning(),
  );
  if (active) return view(active);

  // It finished between the two statements; start a fresh one.
  return ensureMigration(args);
}

/** The switch of the latest run that covered a workspace (`null` = Personal, omitted = any). */
async function lastSwitch(tenantId: string, workspace: string | null | undefined): Promise<string | null> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select({ switchId: storageMigrations.switchId }).from(storageMigrations)
      .where(and(
        eq(storageMigrations.tenantId, tenantId),
        ...(workspace === undefined ? [] : [coversWorkspace(workspace)]),
      ))
      .orderBy(desc(storageMigrations.createdAt))
      .limit(1),
  );
  return row?.switchId ?? null;
}

const coversWorkspace = (companyId: string | null) =>
  sql`(${storageMigrations.scopeWorkspaces} IS NULL OR ${storageMigrations.scopeWorkspaces} @> ${JSON.stringify([companyId ?? PERSONAL_SCOPE])}::jsonb)`;

/** True while a move is queued or running for this tenant. */
export async function hasActiveMigration(tenantId: string): Promise<boolean> {
  const rows = await withTenant(tenantId, (tx) =>
    tx.select({ id: storageMigrations.id }).from(storageMigrations)
      .where(and(
        eq(storageMigrations.tenantId, tenantId),
        sql`${storageMigrations.status} IN ('queued', 'running')`,
      ))
      .limit(1),
  );
  return rows.length > 0;
}

/** The latest run, resuming it first if its runner died. */
export async function getMigrationStatus(args: {
  tenantId: string;
  actor: Actor;
  req: Request;
}): Promise<MigrationView | null> {
  const { tenantId, actor, req } = args;
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select().from(storageMigrations)
      .where(eq(storageMigrations.tenantId, tenantId))
      .orderBy(desc(storageMigrations.createdAt))
      .limit(1),
  );
  if (!row) return null;

  if (row.status === 'running' || row.status === 'queued') {
    const last = (row.heartbeatAt ?? row.createdAt).getTime();
    if (Date.now() - last > STALE_MS) {
      schedule(() => runMigrationJob({ jobId: row.id, tenantId, actor, req }));
    }
  }
  return view(row);
}

export interface LeftBehind {
  jobId: string;
  files: number;
  /** Roughly, from the sizes on record. */
  bytes: number;
  movedBytes: number;
  /** What moving them now could use: the rest of that switch's free amount plus unused add-on GB. */
  availableBytes: number;
  /** The user chose to skip them. */
  dismissed: boolean;
}

/** The last finished run that covered a workspace (`null` = Personal). */
async function lastRunCovering(tenantId: string, companyId: string | null) {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select().from(storageMigrations)
      .where(and(
        eq(storageMigrations.tenantId, tenantId),
        sql`${storageMigrations.status} IN ('done', 'partial')`,
        coversWorkspace(companyId),
      ))
      .orderBy(desc(storageMigrations.createdAt))
      .limit(1),
  );
  return row ?? null;
}

/** What the allowance did not cover for this workspace, if anything. */
export async function getLeftBehind(tenantId: string, companyId: string | null): Promise<LeftBehind | null> {
  const row = await lastRunCovering(tenantId, companyId);
  if (!row || row.deferredFiles <= 0) return null;
  return {
    jobId: row.id,
    files: row.deferredFiles,
    bytes: row.deferredBytes,
    movedBytes: row.movedBytes,
    availableBytes: (await getMigrationAllowance(tenantId, row.switchId)).remainingBytes,
    dismissed: Boolean(row.deferredDismissedAt),
  };
}

/** "Skip": stop asking about what that run left behind. The files stay where they are. */
export async function dismissLeftBehind(tenantId: string, companyId: string | null): Promise<void> {
  const row = await lastRunCovering(tenantId, companyId);
  if (!row) return;
  await withTenant(tenantId, (tx) =>
    tx.update(storageMigrations)
      .set({ deferredDismissedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(storageMigrations.id, row.id), eq(storageMigrations.tenantId, tenantId))),
  );
}

/**
 * Unlinks the drives a run emptied. Only drives the run READ from (or the one the
 * switch just left) are considered: a drive the user keeps connected on purpose
 * is not ours to remove, and a drive that still holds anything is never touched.
 */
export async function retireEmptied(args: {
  actor: Actor;
  tenantId: string;
  sourceKeys: ReadonlySet<string>;
  leave: Leave;
  req: Request;
}): Promise<StorageProvider[]> {
  const { tenantId } = args;
  const tenant = await loadTenant(tenantId);
  const keys = new Set(args.sourceKeys);
  if (args.leave) keys.add(`${args.leave.companyId}:${args.leave.provider}`);

  const targets = new Set<string>();
  for (const w of await listWorkspaces(tenantId)) {
    const t = await getWriteTarget(tenantId, w.companyId);
    targets.add(`${t.scopeCompanyId}:${t.provider}`);
  }

  const retired: StorageProvider[] = [];
  for (const d of await linkedDrives(tenant)) {
    // An account the admin switched away from is always a candidate: it is never written to.
    if (targets.has(d.key) || !(keys.has(d.key) || d.replaced)) continue;

    const isLegacy = !d.replaced && d.companyId === null && d.provider === 'google_drive';
    const row = isLegacy ? null : d.replaced ? { id: d.connectionId! } : await withTenant(tenantId, (tx) => tx.query.storageConnections.findFirst({
      where: and(
        eq(storageConnections.tenantId, tenantId),
        d.companyId ? eq(storageConnections.companyId, d.companyId) : isNull(storageConnections.companyId),
        eq(storageConnections.provider, d.provider),
        isNull(storageConnections.replacedAt),
      ),
    }));
    const held = await countHeldBy(tenantId, row ? row.id : null);
    if (held.documents + held.stores > 0) continue;
    // Files this move left on it may still be deleted by the admin, which needs the sign-in.
    // It is unlinked once they are, or when the admin disconnects it.
    if (await hasOpenCleanup(tenantId, d.key)) continue;

    const result = d.replaced
      ? await disconnectDrive(args.actor, tenant, d.companyId, d.provider, false, args.req, { connectionId: d.connectionId })
      : await disconnectDrive(args.actor, tenant, d.companyId, d.provider, false, args.req);
    if (result.ok) retired.push(d.provider);
  }
  return retired;
}

/** Claim the job, run it (again, while asked to), and record how it ended. */
export async function runMigrationJob(args: {
  jobId: string;
  tenantId: string;
  actor: Actor;
  req: Request;
}): Promise<void> {
  const { jobId, tenantId, actor, req } = args;

  const claimed = await withTenant(tenantId, (tx) =>
    tx.update(storageMigrations)
      .set({
        status: 'running',
        heartbeatAt: new Date(),
        startedAt: sql`COALESCE(${storageMigrations.startedAt}, now())`,
        updatedAt: new Date(),
      })
      .where(and(
        eq(storageMigrations.id, jobId),
        eq(storageMigrations.tenantId, tenantId),
        sql`(${storageMigrations.status} = 'queued'
          OR (${storageMigrations.status} = 'running'
              AND ${storageMigrations.heartbeatAt} < now() - interval '${sql.raw(String(STALE_MS / 1000))} seconds'))`,
      ))
      .returning(),
  );
  if (!claimed[0]) return; // someone else holds it, or it already finished

  const beat = setInterval(() => {
    withTenant(tenantId, (tx) =>
      tx.update(storageMigrations)
        .set({ heartbeatAt: new Date() })
        .where(and(eq(storageMigrations.id, jobId), eq(storageMigrations.tenantId, tenantId))),
    ).catch(() => {});
  }, HEARTBEAT_MS);

  let lastWrite = 0;
  let lastProcessed = -1;
  let outcome: MigrationOutcome | null = null;
  let retired: StorageProvider[] = [];
  let crash: unknown = null;

  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const [current] = await withTenant(tenantId, (tx) =>
        tx.update(storageMigrations)
          .set({ rerun: false, updatedAt: new Date() })
          .where(and(eq(storageMigrations.id, jobId), eq(storageMigrations.tenantId, tenantId)))
          .returning(),
      );
      const leave: Leave = current?.leaveProvider
        ? { provider: current.leaveProvider as StorageProvider, companyId: current.leaveCompanyId ?? null }
        : null;

      const allowance = await getMigrationAllowance(tenantId, current?.switchId);
      outcome = await migrateTenantFiles({
        tenantId,
        actor,
        scope: current?.scopeWorkspaces ?? null,
        allowanceBytes: allowance.remainingBytes,
        freeBytes: allowance.freeLeftBytes,
        switchId: current?.switchId,
        jobId,
        hooks: {
          onProgress: async (p) => {
            // A file at a time is far more often than anyone needs to see: write
            // about once a second, and always at the edges (a store finished,
            // the last file done) so the card never lags the truth by long.
            const edge = p.processedStores !== lastProcessed || (p.totalFiles > 0 && p.doneFiles >= p.totalFiles);
            if (!edge && Date.now() - lastWrite < 800) return;
            lastWrite = Date.now();
            lastProcessed = p.processedStores;
            await withTenant(tenantId, (tx) =>
              tx.update(storageMigrations)
                .set({
                  totalStores: p.totalStores,
                  processedStores: p.processedStores,
                  failedStores: p.failedStores,
                  movedFiles: p.movedFiles,
                  totalFiles: p.totalFiles,
                  doneFiles: p.doneFiles,
                  heartbeatAt: new Date(),
                })
                .where(and(eq(storageMigrations.id, jobId), eq(storageMigrations.tenantId, tenantId))),
            );
          },
        },
      });

      // A drive is only unlinked after a run in which EVERYTHING moved. If any
      // store failed, the drive stays so the files on it can still be reached
      // and the user can fix the cause and retry; its file counts alone cannot
      // prove it is empty (a store we could not read has refs we never saw).
      // The same goes for files the allowance left behind.
      if (outcome.failedStores === 0 && outcome.deferredFiles === 0) {
        try {
          retired = [...retired, ...(await retireEmptied({
            actor, tenantId, sourceKeys: new Set(outcome.sourceKeys), leave, req,
          }))];
        } catch (error) {
          console.error('[storage-migrate] could not unlink the emptied drive:', error);
        }
        // Everything wanted is on the new drive: the old copies can now be offered for deletion.
        await settleAfterCleanRun(tenantId);
      }

      const [again] = await withTenant(tenantId, (tx) =>
        tx.select({ rerun: storageMigrations.rerun }).from(storageMigrations)
          .where(and(eq(storageMigrations.id, jobId), eq(storageMigrations.tenantId, tenantId))),
      );
      if (!again?.rerun) break;
    }
  } catch (error) {
    crash = error;
    console.error('[storage-migrate] failed:', error);
  } finally {
    clearInterval(beat);
  }

  const status = crash ? 'failed' : outcome?.status ?? 'done';
  const error = crash
    ? 'Moving your files stopped unexpectedly. Please retry.'
    : outcome?.error ?? null;

  await withTenant(tenantId, async (tx) => {
    await tx.update(storageMigrations)
      .set({
        status,
        lastError: error,
        ...(outcome ? {
          totalStores: outcome.totalStores,
          processedStores: outcome.processedStores,
          failedStores: outcome.failedStores,
          movedFiles: outcome.movedFiles,
          totalFiles: outcome.totalFiles,
          doneFiles: outcome.doneFiles,
          deferredFiles: outcome.deferredFiles,
          deferredBytes: outcome.deferredBytes,
        } : {}),
        finishedAt: new Date(),
        heartbeatAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(storageMigrations.id, jobId), eq(storageMigrations.tenantId, tenantId)));

    // A switch with nothing to move is routine; only a run that did something is worth a line.
    if (outcome && (outcome.movedFiles > 0 || outcome.failedStores > 0 || outcome.deferredFiles > 0 || retired.length > 0)) {
      const notes = [
        `${outcome.movedFiles} file(s) copied to the new drive`,
        retired.length ? `${retired.map((p) => STORAGE_PROVIDER_LABEL[p]).join(' and ')} unlinked` : null,
        outcome.failedStores ? `${outcome.failedStores} store(s) could not be moved` : null,
        outcome.deferredFiles ? `${outcome.deferredFiles} file(s) left behind: over the migration allowance` : null,
      ].filter(Boolean).join('; ');
      await writeAudit({
        tenantId,
        userId: actor.id,
        action: ACTIONS.storage.migration_completed,
        details: auditSentence('migrate', { kind: 'stored files', note: notes }),
        req,
        entityType: 'storage_migrations',
        entityId: jobId,
      }, tx);
    }
  });
}
