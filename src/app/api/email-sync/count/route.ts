import { NextResponse } from 'next/server';
import { and, count, eq } from 'drizzle-orm';
import { withTenant } from '@/lib/db';
import { emailCandidates } from '@/db/schema';
import { authorizeEmailSync } from '@/lib/emailSync/routeAuth';
import { serverError } from '@/lib/routeError';

export const dynamic = 'force-dynamic';

/**
 * The menu badge: the caller's attachments still waiting for a yes or no.
 * `failed` rows are listed on the page but there is nothing left to decide.
 *
 * Unlike the list route this does NOT touch `lastOpenedAt`: the badge polls
 * every minute, and that would silence the daily push for anyone with a tab open.
 */
export async function GET(req: Request) {
  const a = await authorizeEmailSync(req);
  if ('res' in a) return a.res;
  const { user } = a;
  try {
    const [row] = await withTenant(user.tenantId, (tx) =>
      tx.select({ n: count() }).from(emailCandidates).where(and(
        eq(emailCandidates.userId, user.id),
        eq(emailCandidates.tenantId, user.tenantId),
        eq(emailCandidates.status, 'pending'),
      )));
    return NextResponse.json({ success: true, count: Number(row?.n || 0) });
  } catch (e) {
    return serverError(e, 'counting mail attachments');
  }
}
