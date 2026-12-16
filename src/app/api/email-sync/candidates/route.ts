import { NextResponse } from 'next/server';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { withTenant } from '@/lib/db';
import { emailCandidates, emailConnections } from '@/db/schema';
import { authorizeEmailSync } from '@/lib/emailSync/routeAuth';
import { accessibleCompanies, hasPersonalAccess } from '@/lib/auth';
import { loadShares } from '@/lib/emailSync/shares';
import { destinationsOf } from '@/lib/emailSync/destinations';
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
    const { data, shares } = await withTenant(user.tenantId, async (tx) => {
      await tx.update(emailConnections).set({ lastOpenedAt: now })
        .where(and(eq(emailConnections.userId, user.id), eq(emailConnections.tenantId, user.tenantId)));
      const data = await tx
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
          connectionId: emailConnections.id,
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
      const shares = await loadShares(tx, user.tenantId, [...new Set(data.map((d) => d.connectionId))]);
      return { data, shares };
    });

    // Offer only workspaces this person can still open. An empty list means the
    // row can be seen and dismissed, but not saved anywhere.
    const companies = await accessibleCompanies(user);
    const open = new Set<string | null>(companies.map((c) => c.id));
    if (hasPersonalAccess(user)) open.add(null);
    const candidates = data.map(({ connectionId, companyId, ...row }) => ({
      ...row,
      destinations: destinationsOf({ home: companyId, shares: shares.get(connectionId) || [] })
        .filter((id) => open.has(id)),
    }));
    return NextResponse.json({
      candidates,
      companies,
      pendingCount: candidates.filter((d) => d.status === 'pending').length,
    });
  } catch (e) {
    return serverError(e, 'loading mail attachments');
  }
}
