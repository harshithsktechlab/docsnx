import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db, withTenant } from '@/lib/db';
import { emailCandidates, emailConnections, notifications } from '@/db/schema';
import { sendPushNotification } from '@/lib/push';
import { accountScopeFor } from '@/lib/records/companyScope';

/** A person who was in the app this recently needs no nudge. */
export const DIGEST_QUIET_WINDOW_MS = 12 * 60 * 60 * 1000;
export const REVIEW_PATH = '/email-sync';

export function digestCopy(n: number): { title: string; message: string } {
  return {
    title: 'Documents waiting in your email',
    message:
      `Today's mail sync found ${n} document${n === 1 ? '' : 's'} to review. ` +
      `Open DocsNX to choose which to save.`,
  };
}

export interface DigestOutcome {
  considered: number;
  notified: number;
  documents: number;
}

/**
 * The once-a-day nudge: for each person with unreviewed finds they have not seen
 * yet, one bell notice and one push. CROSS-TENANT by design, like the other
 * daily passes; each tenant's writes go through `withTenant`.
 *
 * "Not seen yet" is `digest_notified_at IS NULL`, so a find is announced once
 * however long it sits unreviewed — the bell badge and the review page carry it
 * from there. A person who opened the app inside the quiet window is skipped,
 * and their finds stay un-announced until a day they do not.
 */
export async function runEmailDigest(opts: { dryRun?: boolean; now?: Date } = {}): Promise<DigestOutcome> {
  const now = opts.now ?? new Date();
  const quietSince = new Date(now.getTime() - DIGEST_QUIET_WINDOW_MS);
  const out: DigestOutcome = { considered: 0, notified: 0, documents: 0 };

  const rows = await db
    .select({
      tenantId: emailCandidates.tenantId,
      userId: emailCandidates.userId,
      n: sql<number>`count(*)::int`,
    })
    .from(emailCandidates)
    .innerJoin(emailConnections, eq(emailConnections.id, emailCandidates.connectionId))
    .where(and(
      eq(emailCandidates.status, 'pending'),
      isNull(emailCandidates.digestNotifiedAt),
      eq(emailConnections.dailyDigestEnabled, true),
      eq(emailConnections.status, 'active'),
      sql`(${emailConnections.lastOpenedAt} IS NULL OR ${emailConnections.lastOpenedAt} < ${quietSince})`,
    ))
    .groupBy(emailCandidates.tenantId, emailCandidates.userId);

  for (const r of rows) {
    out.considered++;
    if (!r.n) continue;
    out.documents += r.n;
    if (opts.dryRun) {
      console.log(`[email-digest] would notify user ${r.userId}: ${r.n} document(s)`);
      continue;
    }
    try {
      const copy = digestCopy(r.n);
      const day = now.toISOString().slice(0, 10);
      await withTenant(r.tenantId, async (tx) => {
        // The mailbox's workspace decides which bell tab shows it.
        const [conn] = await tx
          .select({ companyId: emailConnections.companyId })
          .from(emailConnections)
          .where(eq(emailConnections.userId, r.userId))
          .limit(1);
        await tx.insert(notifications).values({
          tenantId: r.tenantId,
          userId: r.userId,
          companyId: conn?.companyId ?? null,
          accountScope: accountScopeFor(conn?.companyId),
          title: copy.title,
          message: copy.message,
          link: REVIEW_PATH,
          isRead: false,
          dedupeKey: `email-sync-digest:${day}`,
        }).onConflictDoNothing();

        const pending = await tx
          .select({ id: emailCandidates.id })
          .from(emailCandidates)
          .where(and(
            eq(emailCandidates.userId, r.userId),
            eq(emailCandidates.status, 'pending'),
            isNull(emailCandidates.digestNotifiedAt),
          ));
        if (pending.length) {
          await tx.update(emailCandidates)
            .set({ digestNotifiedAt: now })
            .where(inArray(emailCandidates.id, pending.map((p) => p.id)));
        }
        await tx.update(emailConnections)
          .set({ lastDigestAt: now })
          .where(eq(emailConnections.userId, r.userId));
      });
      await sendPushNotification(r.userId, copy.title, copy.message, REVIEW_PATH);
      out.notified++;
    } catch (err) {
      console.error(`[email-digest] user ${r.userId} failed:`, err);
    }
  }
  return out;
}
