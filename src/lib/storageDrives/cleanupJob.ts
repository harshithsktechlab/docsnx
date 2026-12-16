import { after } from 'next/server';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { withTenant } from '../db';
import { storageCleanupFiles, storageCleanups, storageConnections } from '@/db/schema';
import { ACTIONS, auditSentence, writeAudit } from '../audit';
import { collectLiveItemIds } from './refScan';
import { resolveStorageForObject } from './resolve';
import { loadTenant } from './migrate';
import { retireEmptied } from './migrationJob';
import { STORAGE_PROVIDER_LABEL, type StorageProvider } from './types';

/**
 * Moves the files a drive switch left behind to the old drive's trash.
 *
 * Same shape as the migration runner: claimed with a lease, kept alive by a
 * heartbeat, and picked up again by whoever next asks for the status once the
 * heartbeat is stale (a restart mid-delete). Each file is marked as it goes, so
 * a resumed run continues rather than starting over.
 *
 * ── WHAT PROTECTS LIVE DATA ────────────────────────────────────────────────
 *   1. Only item ids recorded by a move are ever touched — never a folder.
 *   2. Any id the records still point at (compared as a bare item id, whatever
 *      drive it names) is skipped: the same account can sit behind two
 *      workspaces, and a switch back reuses a file already there.
 *   3. If a store cannot be read, nothing is deleted: it might point at anything.
 *   4. The drive must still be signed in with the SAME account. Deleting through
 *      another account would find nothing and look like success.
 *   5. Trash, not permanent: a mistake can be undone from the drive for a while.
 */

type Actor = { id: string; tenantId: string };

const STALE_MS = 90_000;
const HEARTBEAT_MS = 20_000;
const BATCH = 10;

function schedule(run: () => Promise<void>) {
  const safe = () => run().catch((error) => console.error('[storage-cleanup] runner crashed:', error));
  try {
    after(safe);
  } catch {
    void safe();
  }
}

const sameAccount = (a: string | null | undefined, b: string | null | undefined) =>
  (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();

export type StartResult =
  | { ok: true }
  | { ok: false; code: 'NOT_FOUND' | 'NOT_READY'; message: string };

/** The admin said "Delete old data" for this cleanup: claim it and run it in the background. */
export async function startCleanupDelete(args: {
  tenantId: string;
  companyId: string | null;
  cleanupId: string;
  actor: Actor;
  req: Request;
}): Promise<StartResult> {
  const { tenantId, cleanupId, actor, req } = args;
  const [claimed] = await withTenant(tenantId, (tx) =>
    tx.update(storageCleanups)
      .set({ status: 'deleting', lastError: null, heartbeatAt: new Date(), createdBy: actor.id, updatedAt: new Date() })
      .where(and(
        eq(storageCleanups.id, cleanupId),
        eq(storageCleanups.tenantId, tenantId),
        args.companyId ? eq(storageCleanups.companyId, args.companyId) : isNull(storageCleanups.companyId),
        eq(storageCleanups.status, 'ready'),
      ))
      .returning({ id: storageCleanups.id }),
  );
  if (!claimed) {
    return { ok: false, code: 'NOT_READY', message: 'There is nothing to delete here, or it is already being deleted.' };
  }
  schedule(() => runCleanupJob({ cleanupId, tenantId, actor, req }));
  return { ok: true };
}

/** Pick up a delete whose runner died (a restart), when someone looks at the status. */
export async function resumeStaleCleanups(args: { tenantId: string; actor: Actor; req: Request }): Promise<void> {
  const { tenantId, actor, req } = args;
  const stale = await withTenant(tenantId, (tx) =>
    tx.select({ id: storageCleanups.id }).from(storageCleanups).where(and(
      eq(storageCleanups.tenantId, tenantId),
      eq(storageCleanups.status, 'deleting'),
      sql`${storageCleanups.heartbeatAt} < now() - interval '${sql.raw(String(STALE_MS / 1000))} seconds'`,
    )),
  );
  for (const row of stale) schedule(() => runCleanupJob({ cleanupId: row.id, tenantId, actor, req, resume: true }));
}

/** Gives the cleanup back to the admin to try again, with the reason shown on the card. */
async function giveBack(tenantId: string, cleanupId: string, error: string, status: 'ready' | 'unavailable' = 'ready') {
  await withTenant(tenantId, (tx) =>
    tx.update(storageCleanups)
      .set({ status, lastError: error, heartbeatAt: new Date(), updatedAt: new Date() })
      .where(and(eq(storageCleanups.id, cleanupId), eq(storageCleanups.tenantId, tenantId))),
  );
}

export async function runCleanupJob(args: {
  cleanupId: string;
  tenantId: string;
  actor: Actor;
  req: Request;
  /** Re-claiming a delete whose runner went quiet. */
  resume?: boolean;
}): Promise<void> {
  const { cleanupId, tenantId, actor, req } = args;

  // A resumed run re-claims the lease; a fresh one already holds it.
  const [cleanup] = await withTenant(tenantId, (tx) =>
    tx.update(storageCleanups)
      .set({ heartbeatAt: new Date(), updatedAt: new Date() })
      .where(and(
        eq(storageCleanups.id, cleanupId),
        eq(storageCleanups.tenantId, tenantId),
        eq(storageCleanups.status, 'deleting'),
        ...(args.resume ? [sql`${storageCleanups.heartbeatAt} < now() - interval '${sql.raw(String(STALE_MS / 1000))} seconds'`] : []),
      ))
      .returning(),
  );
  if (!cleanup) return;

  const beat = setInterval(() => {
    withTenant(tenantId, (tx) =>
      tx.update(storageCleanups).set({ heartbeatAt: new Date() })
        .where(and(eq(storageCleanups.id, cleanupId), eq(storageCleanups.tenantId, tenantId))),
    ).catch(() => {});
  }, HEARTBEAT_MS);

  const label = STORAGE_PROVIDER_LABEL[cleanup.provider as StorageProvider] ?? cleanup.provider;
  try {
    const tenant = await loadTenant(tenantId);

    // 4. Still signed in, with the account the files are in.
    let signedInAs: string | null | undefined;
    let connected = false;
    if (!cleanup.connectionId) {
      connected = Boolean(tenant.googleDriveTokens);
      signedInAs = tenant.googleAccountEmail;
    } else {
      const [row] = await withTenant(tenantId, (tx) =>
        tx.select().from(storageConnections).where(and(
          eq(storageConnections.id, cleanup.connectionId!),
          eq(storageConnections.tenantId, tenantId),
        )),
      );
      connected = Boolean(row?.tokens) && row?.status !== 'disconnected';
      signedInAs = row?.accountEmail;
    }
    if (!connected) {
      await giveBack(tenantId, cleanupId,
        `${label} is not connected any more, so DocsNX cannot delete from it. Delete the DocsNX_Data files in ${label} yourself if you want them gone.`,
        'unavailable');
      return;
    }
    if (cleanup.accountEmail && !sameAccount(cleanup.accountEmail, signedInAs)) {
      await giveBack(tenantId, cleanupId,
        `${label} is now signed in with a different account than the one your old files are in, so DocsNX cannot delete them.`,
        'unavailable');
      return;
    }

    // 2 + 3. What the records still use is never deleted; if that cannot be known, nothing is.
    const live = await collectLiveItemIds(tenantId, actor.id);
    if (live.unreadable > 0) {
      await giveBack(tenantId, cleanupId,
        'DocsNX could not check that every file is safe to delete. Nothing was deleted. Please try again in a moment.');
      return;
    }

    const pending = await withTenant(tenantId, (tx) =>
      tx.select({ itemId: storageCleanupFiles.itemId }).from(storageCleanupFiles).where(and(
        eq(storageCleanupFiles.cleanupId, cleanupId),
        eq(storageCleanupFiles.tenantId, tenantId),
        isNull(storageCleanupFiles.deletedAt),
      )),
    );

    // Still in use: not ours to delete, and no longer part of this list.
    const inUse = pending.filter((p) => live.ids.has(p.itemId)).map((p) => p.itemId);
    if (inUse.length > 0) {
      await withTenant(tenantId, (tx) =>
        tx.delete(storageCleanupFiles).where(and(
          eq(storageCleanupFiles.cleanupId, cleanupId),
          eq(storageCleanupFiles.tenantId, tenantId),
          inArray(storageCleanupFiles.itemId, inUse),
        )),
      );
    }
    const todo = pending.map((p) => p.itemId).filter((id) => !live.ids.has(id));

    const source = await resolveStorageForObject(tenant, cleanup.connectionId);
    let failures = 0;
    let removed = 0;
    for (let i = 0; i < todo.length; i += BATCH) {
      const chunk = todo.slice(i, i + BATCH);
      const results = await Promise.all(chunk.map(async (itemId) => {
        try {
          await source.backend.remove(itemId); // trash; already gone counts as done
          return { itemId, ok: true };
        } catch (error) {
          console.error(`[storage-cleanup] could not delete ${itemId}:`, error);
          return { itemId, ok: false };
        }
      }));
      const done = results.filter((r) => r.ok).map((r) => r.itemId);
      failures += results.length - done.length;
      removed += done.length;
      if (done.length > 0) {
        await withTenant(tenantId, (tx) =>
          tx.update(storageCleanupFiles).set({ deletedAt: new Date() }).where(and(
            eq(storageCleanupFiles.cleanupId, cleanupId),
            eq(storageCleanupFiles.tenantId, tenantId),
            inArray(storageCleanupFiles.itemId, done),
          )),
        );
      }
    }

    if (failures > 0) {
      await giveBack(tenantId, cleanupId,
        `${failures} file${failures === 1 ? '' : 's'} could not be deleted. Press Delete old data to try the rest again.`);
      return;
    }

    const [{ total }] = await withTenant(tenantId, (tx) =>
      tx.select({ total: sql<number>`count(*)::int` }).from(storageCleanupFiles).where(and(
        eq(storageCleanupFiles.cleanupId, cleanupId),
        eq(storageCleanupFiles.tenantId, tenantId),
      )),
    );
    await withTenant(tenantId, async (tx) => {
      await tx.update(storageCleanups)
        .set({ status: 'deleted', deletedAt: new Date(), deletedFiles: total, lastError: null, heartbeatAt: new Date(), updatedAt: new Date() })
        .where(and(eq(storageCleanups.id, cleanupId), eq(storageCleanups.tenantId, tenantId)));
      await writeAudit({
        tenantId,
        userId: actor.id,
        companyId: cleanup.companyId,
        action: ACTIONS.storage.old_data_deleted,
        details: auditSentence('delete', {
          kind: `old ${label} data`,
          note: `${removed} file(s) moved to the trash of ${cleanup.accountEmail || 'the old account'}${inUse.length ? `; ${inUse.length} still in use were kept` : ''}`,
        }),
        req,
        entityType: 'storage_cleanups',
        entityId: cleanupId,
      }, tx);
    });

    // Nothing left to delete from it: now the old drive can be unlinked, as a finished move used to do.
    try {
      await retireEmptied({ actor, tenantId, sourceKeys: new Set([cleanup.sourceKey]), leave: null, req });
    } catch (error) {
      console.error('[storage-cleanup] could not unlink the old drive:', error);
    }
  } catch (error) {
    console.error('[storage-cleanup] failed:', error);
    await giveBack(tenantId, cleanupId, 'Deleting stopped unexpectedly. Please try again.').catch(() => {});
  } finally {
    clearInterval(beat);
  }
}
