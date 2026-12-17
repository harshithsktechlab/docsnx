import { and, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { db, withTenant } from '../db';
import {
  notifications, storageCleanupFiles, storageCleanups, storageConnections, systemConfigs, tenants, users,
} from '@/db/schema';
import { sendPushNotification } from '../push';
import { driveKeyOfRow } from './connections';
import { parseFileRef } from './fileRef';
import { DEFAULT_OLD_DRIVE_REMINDER_DAYS, OLD_DRIVE_REMINDER_DAYS_CEILING } from './limits';
import { STORAGE_PROVIDER_LABEL, type StorageProvider } from './types';

/**
 * Remembering what a drive-to-drive move left behind, and nagging — gently —
 * about it.
 *
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────
 * A move copies and never deletes (migrate.ts), so every switch leaves the
 * originals on the old drive. The admin may want them gone, but only DocsNX knows
 * which files they were, and the old ids are overwritten in the records the
 * moment a copy is pointed at. So just before that happens each old item id is
 * written here (`storage_cleanup_files`), grouped by the drive it is on.
 *
 * Recording is generous on purpose: an id recorded for a copy that then fails to
 * commit is harmless, because the delete step (cleanupJob.ts) compares against
 * everything the records point at NOW and skips whatever is still in use.
 *
 * Status:  collecting → ready → deleting → deleted
 *                          └──────────────→ unavailable (sign-in gone or changed)
 *   collecting  a move is filling the list, or stopped before finishing cleanly
 *   ready       a move finished cleanly: the admin may delete, and is reminded
 *   deleting    the delete job is running (resumable)
 */

export const OPEN_STATUSES = ['collecting', 'ready', 'deleting'] as const;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** The calendar day in India, where the daily notification run is scheduled. */
export function istDate(now: Date = new Date()): string {
  return new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export const sourceKeyFor = (companyId: string | null, provider: string) => `${companyId}:${provider}`;

/** Reminders per cleanup: the super admin's setting, or the built-in default. */
export async function getReminderDays(): Promise<number> {
  const [config] = await db.select({ days: systemConfigs.oldDriveReminderDays }).from(systemConfigs).limit(1);
  const days = config?.days;
  return Number.isInteger(days) && days! >= 1 && days! <= OLD_DRIVE_REMINDER_DAYS_CEILING
    ? days!
    : DEFAULT_OLD_DRIVE_REMINDER_DAYS;
}

type CleanupRow = typeof storageCleanups.$inferSelect;

/** The facts about the drive an old file id sits on. */
async function describeSource(tenantId: string, connectionId: string | null) {
  if (!connectionId) {
    const tenant = await withTenant(tenantId, (tx) =>
      tx.query.tenants.findFirst({ where: eq(tenants.id, tenantId), columns: { googleAccountEmail: true } }),
    );
    return {
      sourceKey: sourceKeyFor(null, 'google_drive'),
      companyId: null as string | null,
      provider: 'google_drive' as StorageProvider,
      connectionId: null as string | null,
      accountEmail: tenant?.googleAccountEmail ?? null,
    };
  }
  const row = await withTenant(tenantId, (tx) =>
    tx.query.storageConnections.findFirst({
      where: and(eq(storageConnections.id, connectionId), eq(storageConnections.tenantId, tenantId)),
    }),
  );
  if (!row) return null; // the drive row is gone: nothing could be deleted there anyway
  return {
    sourceKey: driveKeyOfRow(row),
    companyId: row.companyId,
    provider: row.provider as StorageProvider,
    connectionId: row.id,
    accountEmail: row.accountEmail ?? null,
  };
}

async function openCleanup(tenantId: string, sourceKey: string): Promise<CleanupRow | null> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select().from(storageCleanups).where(and(
      eq(storageCleanups.tenantId, tenantId),
      eq(storageCleanups.sourceKey, sourceKey),
      inArray(storageCleanups.status, [...OPEN_STATUSES]),
    )).limit(1),
  );
  return row ?? null;
}

/**
 * Notes the old files a store's move is about to leave behind. Called BEFORE the
 * records are repointed. Never throws into the move: a failure here only costs
 * the chance to offer deleting those files.
 */
export async function recordOldFiles(args: {
  tenantId: string;
  actorId: string | null;
  refs: Iterable<string>;
}): Promise<void> {
  try {
    const byDrive = new Map<string | null, Set<string>>();
    for (const ref of args.refs) {
      const { connectionId, itemId } = parseFileRef(ref);
      const set = byDrive.get(connectionId) ?? new Set<string>();
      set.add(itemId);
      byDrive.set(connectionId, set);
    }

    for (const [connectionId, items] of byDrive) {
      const source = await describeSource(args.tenantId, connectionId);
      if (!source) continue;

      let cleanup = await openCleanup(args.tenantId, source.sourceKey);
      if (cleanup?.status === 'deleting') continue; // a switch during a delete is refused; never grow a running list
      if (!cleanup) {
        const [made] = await withTenant(args.tenantId, (tx) =>
          tx.insert(storageCleanups).values({
            tenantId: args.tenantId,
            sourceKey: source.sourceKey,
            companyId: source.companyId,
            provider: source.provider,
            connectionId: source.connectionId,
            accountEmail: source.accountEmail,
            createdBy: args.actorId,
          }).onConflictDoNothing().returning(),
        );
        cleanup = made ?? await openCleanup(args.tenantId, source.sourceKey);
      }
      if (!cleanup) continue;

      const ids = [...items];
      await withTenant(args.tenantId, async (tx) => {
        await tx.insert(storageCleanupFiles)
          .values(ids.map((itemId) => ({ cleanupId: cleanup!.id, tenantId: args.tenantId, itemId })))
          .onConflictDoNothing();
        // More files than the admin was told about: it is no longer a finished list.
        if (cleanup!.status === 'ready') {
          await tx.update(storageCleanups)
            .set({ status: 'collecting', updatedAt: new Date() })
            .where(and(eq(storageCleanups.id, cleanup!.id), eq(storageCleanups.tenantId, args.tenantId)));
        }
      });
    }
  } catch (error) {
    console.error('[storage-cleanup] could not record old files:', error);
  }
}

/** Does this drive have a list being built, waiting for a decision, or being deleted? Its sign-in must be kept. */
export async function hasOpenCleanup(tenantId: string, sourceKey: string): Promise<boolean> {
  return Boolean(await openCleanup(tenantId, sourceKey));
}

export async function countCleanupFiles(tenantId: string, cleanupId: string): Promise<{ total: number; left: number }> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select({
      total: sql<number>`count(*)::int`,
      left: sql<number>`count(*) FILTER (WHERE ${storageCleanupFiles.deletedAt} IS NULL)::int`,
    }).from(storageCleanupFiles).where(and(
      eq(storageCleanupFiles.cleanupId, cleanupId),
      eq(storageCleanupFiles.tenantId, tenantId),
    )),
  );
  return { total: row?.total ?? 0, left: row?.left ?? 0 };
}

/** True while any drive's old data is being deleted — switching drives waits for it. */
export async function hasDeletingCleanup(tenantId: string): Promise<boolean> {
  const rows = await withTenant(tenantId, (tx) =>
    tx.select({ id: storageCleanups.id }).from(storageCleanups)
      .where(and(eq(storageCleanups.tenantId, tenantId), eq(storageCleanups.status, 'deleting'))).limit(1),
  );
  return rows.length > 0;
}

/**
 * A move finished cleanly: every list being collected becomes an offer, and the
 * first reminder goes out. A list with nothing in it is dropped.
 */
export async function settleAfterCleanRun(tenantId: string): Promise<void> {
  try {
    const collecting = await withTenant(tenantId, (tx) =>
      tx.select().from(storageCleanups).where(and(
        eq(storageCleanups.tenantId, tenantId),
        eq(storageCleanups.status, 'collecting'),
      )),
    );
    for (const cleanup of collecting) {
      const { total } = await countCleanupFiles(tenantId, cleanup.id);
      if (total === 0) {
        await withTenant(tenantId, (tx) =>
          tx.delete(storageCleanups).where(and(eq(storageCleanups.id, cleanup.id), eq(storageCleanups.tenantId, tenantId))),
        );
        continue;
      }
      const [ready] = await withTenant(tenantId, (tx) =>
        tx.update(storageCleanups)
          .set({ status: 'ready', updatedAt: new Date() })
          .where(and(
            eq(storageCleanups.id, cleanup.id),
            eq(storageCleanups.tenantId, tenantId),
            eq(storageCleanups.status, 'collecting'),
          ))
          .returning(),
      );
      if (ready) await sendReminder(tenantId, ready);
    }
  } catch (error) {
    console.error('[storage-cleanup] could not settle after the move:', error);
  }
}

/** What the daily notice says, and where it takes the admin. */
export function reminderNotice(
  cleanup: Pick<CleanupRow, 'id' | 'provider' | 'companyId'>,
  nth: number,
  of: number,
  day: string,
) {
  const drive = STORAGE_PROVIDER_LABEL[cleanup.provider as StorageProvider] ?? 'your old drive';
  return {
    title: `Delete your old ${drive} data?`,
    message:
      `Your files were copied to your new drive and the originals are still in ${drive}. ` +
      `Delete them to free space, or skip for now (reminder ${nth} of ${of}).`,
    link: cleanup.companyId ? `/settings?company=${cleanup.companyId}` : '/settings',
    dedupeKey: `old-drive:${cleanup.id}:${day}`,
  };
}

/**
 * Sends today's reminder for one ready cleanup, if one is due: at most one a
 * calendar day, at most the configured number in all. The claim is a single
 * conditional UPDATE, so two runners (the move finishing and the daily run)
 * cannot both send it.
 */
export async function sendReminder(tenantId: string, cleanup: CleanupRow, now: Date = new Date()): Promise<boolean> {
  const days = await getReminderDays();
  const today = istDate(now);
  const [claimed] = await withTenant(tenantId, (tx) =>
    tx.update(storageCleanups)
      .set({ noticesSent: sql`${storageCleanups.noticesSent} + 1`, lastNoticeOn: today, updatedAt: new Date() })
      .where(and(
        eq(storageCleanups.id, cleanup.id),
        eq(storageCleanups.tenantId, tenantId),
        eq(storageCleanups.status, 'ready'),
        lt(storageCleanups.noticesSent, days),
        or(isNull(storageCleanups.lastNoticeOn), lt(storageCleanups.lastNoticeOn, today)),
      ))
      .returning({ noticesSent: storageCleanups.noticesSent }),
  );
  if (!claimed) return false;

  const notice = reminderNotice(cleanup, claimed.noticesSent, days, today);
  // Only an admin can delete, and so only an admin is asked.
  const admins = await withTenant(tenantId, (tx) =>
    tx.select({ id: users.id }).from(users).where(and(
      eq(users.tenantId, tenantId),
      eq(users.role, 'TENANT_ADMIN'),
      isNull(users.deletedAt),
      eq(users.membershipStatus, 'active'),
    )),
  );
  for (const admin of admins) {
    try {
      const created = await withTenant(tenantId, (tx) =>
        tx.insert(notifications).values({
          tenantId,
          userId: admin.id,
          companyId: null,
          accountScope: 'account', // the drive belongs to the account, so every workspace's bell shows it
          title: notice.title,
          message: notice.message,
          link: notice.link,
          isRead: false,
          dedupeKey: notice.dedupeKey,
        }).onConflictDoNothing().returning({ id: notifications.id }),
      );
      if (created.length > 0) await sendPushNotification(admin.id, notice.title, notice.message, notice.link);
    } catch (error) {
      console.error('[storage-cleanup] reminder failed for user', admin.id, error);
    }
  }
  return true;
}

/** The daily run: the next reminder for every cleanup still waiting for an answer. Returns how many were sent. */
export async function sendDueReminders(now: Date = new Date()): Promise<number> {
  const today = istDate(now);
  const due = await db.select().from(storageCleanups).where(and(
    eq(storageCleanups.status, 'ready'),
    or(isNull(storageCleanups.lastNoticeOn), lt(storageCleanups.lastNoticeOn, today)),
  ));
  let sent = 0;
  for (const cleanup of due) {
    try {
      if (await sendReminder(cleanup.tenantId, cleanup, now)) sent += 1;
    } catch (error) {
      console.error(`[storage-cleanup] tenant ${cleanup.tenantId}: reminder failed:`, error);
    }
  }
  return sent;
}

export interface CleanupView {
  id: string;
  provider: StorageProvider;
  label: string;
  accountEmail: string | null;
  status: 'ready' | 'deleting' | 'deleted' | 'unavailable';
  /** Files still to delete (while ready or deleting) or deleted (when done). */
  files: number;
  skipped: boolean;
  deletedAt: string | null;
  error: string | null;
}

/**
 * What the Storage card shows for one workspace: the latest cleanup of each old
 * drive. A finished one stays listed until the admin closes it.
 */
export async function listCleanups(tenantId: string, companyId: string | null): Promise<CleanupView[]> {
  const rows = await withTenant(tenantId, (tx) =>
    tx.select().from(storageCleanups).where(and(
      eq(storageCleanups.tenantId, tenantId),
      companyId ? eq(storageCleanups.companyId, companyId) : isNull(storageCleanups.companyId),
    )).orderBy(desc(storageCleanups.createdAt)),
  );

  const seen = new Set<string>();
  const out: CleanupView[] = [];
  for (const row of rows) {
    if (seen.has(row.sourceKey)) continue;
    seen.add(row.sourceKey);
    if (row.status === 'collecting') continue; // a move is still going
    if (row.dismissedAt) continue; // closed; an older row of the same drive must not reappear either
    const counts = await countCleanupFiles(tenantId, row.id);
    out.push({
      id: row.id,
      provider: row.provider as StorageProvider,
      label: STORAGE_PROVIDER_LABEL[row.provider as StorageProvider] ?? row.provider,
      accountEmail: row.accountEmail ?? null,
      status: row.status as CleanupView['status'],
      files: row.status === 'deleted' ? row.deletedFiles : counts.left,
      skipped: Boolean(row.skippedAt),
      deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
      error: row.lastError ?? null,
    });
  }
  return out;
}

/** "Skip for now": hides the question. The Delete button stays, and the reminders carry on. */
export async function skipCleanup(tenantId: string, companyId: string | null, cleanupId: string): Promise<boolean> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.update(storageCleanups)
      .set({ skippedAt: new Date(), updatedAt: new Date() })
      .where(and(
        eq(storageCleanups.id, cleanupId),
        eq(storageCleanups.tenantId, tenantId),
        companyId ? eq(storageCleanups.companyId, companyId) : isNull(storageCleanups.companyId),
        eq(storageCleanups.status, 'ready'),
      ))
      .returning({ id: storageCleanups.id }),
  );
  return Boolean(row);
}

/**
 * The cross on a finished card. Only a finished one can be closed: while files are
 * still waiting, closing it would take away the only Delete button.
 */
export async function dismissCleanup(tenantId: string, companyId: string | null, cleanupId: string): Promise<boolean> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.update(storageCleanups)
      .set({ dismissedAt: new Date(), updatedAt: new Date() })
      .where(and(
        eq(storageCleanups.id, cleanupId),
        eq(storageCleanups.tenantId, tenantId),
        companyId ? eq(storageCleanups.companyId, companyId) : isNull(storageCleanups.companyId),
        inArray(storageCleanups.status, ['deleted', 'unavailable']),
      ))
      .returning({ id: storageCleanups.id }),
  );
  return Boolean(row);
}

/** The admin disconnected the drive: its old files can no longer be deleted from here. */
export async function markCleanupUnavailable(tenantId: string, sourceKey: string, why: string): Promise<void> {
  await withTenant(tenantId, (tx) =>
    tx.update(storageCleanups)
      .set({ status: 'unavailable', lastError: why, updatedAt: new Date() })
      .where(and(
        eq(storageCleanups.tenantId, tenantId),
        eq(storageCleanups.sourceKey, sourceKey),
        inArray(storageCleanups.status, ['collecting', 'ready']),
      )),
  );
}
