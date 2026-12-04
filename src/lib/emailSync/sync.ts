import { and, eq, lt } from 'drizzle-orm';
import { db, withTenant } from '@/lib/db';
import { emailCandidates, emailConnections, tenants, users } from '@/db/schema';
import { isTrialEnded } from '@/lib/trial';
import { tenantFullyLapsed } from '@/lib/planGate';
import { authFor, sealRefreshToken } from './connections';
import { listGmail } from './gmail';
import { listOutlook } from './outlook';
import { ReauthRequiredError, type FoundAttachment, type ListResult } from './types';

export type ConnectionRow = typeof emailConnections.$inferSelect;

export interface SyncOutcome {
  connectionId: string;
  inserted: number;
  skipped?: 'inactive_account' | 'needs_reauth' | 'too_recent';
  error?: string;
  truncated?: boolean;
}

/** On-login catch-up skips a mailbox that was read this recently. */
export const LOGIN_SYNC_MIN_AGE_MS = 5 * 60 * 1000;
/** Imported / dismissed rows are kept this long (they also block re-listing). */
export const CANDIDATE_RETENTION_DAYS = 90;

/** Can this person's account use the feature right now? Mirrors the plan gate. */
async function accountIsLive(conn: ConnectionRow): Promise<boolean> {
  const [row] = await db
    .select({
      membershipStatus: users.membershipStatus,
      userDeletedAt: users.deletedAt,
      isActive: tenants.isActive,
      tenantDeletedAt: tenants.deletedAt,
    })
    .from(users)
    .innerJoin(tenants, eq(tenants.id, users.tenantId))
    .where(eq(users.id, conn.userId))
    .limit(1);
  if (!row || row.userDeletedAt || row.tenantDeletedAt || !row.isActive) return false;
  if (row.membershipStatus !== 'active') return false;
  const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, conn.tenantId) });
  if (!tenant) return false;
  return !isTrialEnded(tenant as any) && !tenantFullyLapsed(tenant as any);
}

/**
 * Reads one mailbox since its cursor and stores what it finds as candidates.
 *
 * The cursor is the single mechanism behind "hourly" AND "since I last logged
 * in": whichever fires first reads from where the last read stopped, and the
 * unique index makes any overlap harmless.
 */
export async function syncConnection(
  conn: ConnectionRow,
  opts: { minAgeMs?: number; dryRun?: boolean; now?: Date } = {},
): Promise<SyncOutcome> {
  const now = opts.now ?? new Date();
  const out: SyncOutcome = { connectionId: conn.id, inserted: 0 };

  if (conn.status !== 'active') return { ...out, skipped: 'needs_reauth' };
  if (opts.minAgeMs && conn.lastSyncAt && now.getTime() - conn.lastSyncAt.getTime() < opts.minAgeMs) {
    return { ...out, skipped: 'too_recent' };
  }
  if (!(await accountIsLive(conn))) return { ...out, skipped: 'inactive_account' };

  let result: ListResult;
  try {
    const auth = authFor(conn);
    result = conn.provider === 'outlook'
      ? await listOutlook(auth, conn.cursorAt)
      : await listGmail(auth, conn.cursorAt);
  } catch (err) {
    if (err instanceof ReauthRequiredError) {
      if (!opts.dryRun) {
        await withTenant(conn.tenantId, (tx) =>
          tx.update(emailConnections)
            .set({ status: 'needs_reauth', lastError: 'The mailbox needs to be reconnected.', updatedAt: now })
            .where(eq(emailConnections.id, conn.id)));
      }
      return { ...out, skipped: 'needs_reauth' };
    }
    // Anything else is transient (network, 5xx): leave the cursor so the next
    // run retries the same window, and record why for the settings screen.
    const message = err instanceof Error ? err.message.slice(0, 300) : 'Sync failed';
    if (!opts.dryRun) {
      await withTenant(conn.tenantId, (tx) =>
        tx.update(emailConnections)
          .set({ lastError: message, updatedAt: now })
          .where(eq(emailConnections.id, conn.id)));
    }
    return { ...out, error: message };
  }

  out.truncated = result.truncated;
  if (opts.dryRun) {
    out.inserted = result.found.length;
    return out;
  }

  // A capped run advances only as far as it actually read; a complete run
  // advances to now (the provider-side overlap covers the gap).
  const nextCursor = result.truncated && result.newestSeen ? result.newestSeen : now;

  await withTenant(conn.tenantId, async (tx) => {
    if (result.found.length) {
      const inserted = await tx
        .insert(emailCandidates)
        .values(result.found.map((f: FoundAttachment) => ({
          tenantId: conn.tenantId,
          userId: conn.userId,
          connectionId: conn.id,
          providerMessageId: f.providerMessageId,
          providerAttachmentId: f.providerAttachmentId,
          senderEmail: f.senderEmail,
          subject: f.subject,
          filename: f.filename,
          mime: f.mime,
          sizeBytes: f.sizeBytes,
          receivedAt: f.receivedAt,
        })))
        .onConflictDoNothing()
        .returning({ id: emailCandidates.id });
      out.inserted = inserted.length;
    }
    await tx
      .update(emailConnections)
      .set({
        cursorAt: nextCursor > conn.cursorAt ? nextCursor : conn.cursorAt,
        lastSyncAt: now,
        lastError: null,
        ...(result.rotatedRefreshToken ? { refreshToken: sealRefreshToken(result.rotatedRefreshToken) } : {}),
        updatedAt: now,
      })
      .where(eq(emailConnections.id, conn.id));
  });
  return out;
}

/** Catch-up when a person opens the app: their own mailboxes, if stale. */
export async function syncUser(tenantId: string, userId: string, opts: { minAgeMs?: number } = {}) {
  const conns = await withTenant(tenantId, (tx) =>
    tx.select().from(emailConnections)
      .where(and(eq(emailConnections.userId, userId), eq(emailConnections.tenantId, tenantId))));
  const outcomes: SyncOutcome[] = [];
  for (const c of conns) outcomes.push(await syncConnection(c, opts));
  return outcomes;
}

/** Housekeeping: drop settled rows past retention. Cross-tenant, like the cron. */
export async function pruneCandidates(now = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - CANDIDATE_RETENTION_DAYS * 86_400_000);
  for (const status of ['imported', 'dismissed', 'failed'] as const) {
    await db.delete(emailCandidates)
      .where(and(eq(emailCandidates.status, status), lt(emailCandidates.updatedAt, cutoff)));
  }
}

