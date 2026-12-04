import { NextResponse } from 'next/server';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { withTenant } from '@/lib/db';
import { emailCandidates, emailConnections } from '@/db/schema';
import { authorizeEmailSync } from '@/lib/emailSync/routeAuth';
import { serverError } from '@/lib/routeError';

export const dynamic = 'force-dynamic';

/**
 * The review list: attachments found and not yet decided on. `failed` rows stay
 * visible with their note ("unable to download — add it manually") so the person
 * knows the document exists and was not silently dropped.
 *
 * Opening this is what counts as "in the app" for the daily push.
 */
export async function GET(req: Request) {
  const a = await authorizeEmailSync(req);
  if ('res' in a) return a.res;
  const { user } = a;
  try {
    const now = new Date();
    const data = await withTenant(user.tenantId, async (tx) => {
      await tx.update(emailConnections).set({ lastOpenedAt: now })
        .where(and(eq(emailConnections.userId, user.id), eq(emailConnections.tenantId, user.tenantId)));
      return tx
        .select({
          id: emailCandidates.id,
          senderEmail: emailCandidates.senderEmail,
          subject: emailCandidates.subject,
          filename: emailCandidates.filename,
          mime: emailCandidates.mime,
          sizeBytes: emailCandidates.sizeBytes,
          receivedAt: emailCandidates.receivedAt,
          status: emailCandidates.status,
          note: emailCandidates.note,
          companyId: emailConnections.companyId,
          accountEmail: emailConnections.accountEmail,
          provider: emailConnections.provider,
        })
        .from(emailCandidates)
        .innerJoin(emailConnections, eq(emailConnections.id, emailCandidates.connectionId))
        .where(and(
          eq(emailCandidates.userId, user.id),
          eq(emailCandidates.tenantId, user.tenantId),
          inArray(emailCandidates.status, ['pending', 'failed']),
        ))
        .orderBy(desc(emailCandidates.receivedAt))
        .limit(500);
    });
    return NextResponse.json({ candidates: data, pendingCount: data.filter((d) => d.status === 'pending').length });
  } catch (e) {
    return serverError(e, 'loading mail attachments');
  }
}
