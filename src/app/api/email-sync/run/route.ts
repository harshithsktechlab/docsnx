import { NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { withTenant } from '@/lib/db';
import { emailConnections } from '@/db/schema';
import { authorizeEmailSync } from '@/lib/emailSync/routeAuth';
import { LOGIN_SYNC_MIN_AGE_MS, syncUser } from '@/lib/emailSync/sync';

export const dynamic = 'force-dynamic';

/**
 * Catch-up when the person opens the app: read their mailbox from where the
 * hourly job last stopped. Debounced (a mailbox read in the last few minutes is
 * skipped) so reloading the page does not hammer Gmail/Graph.
 *
 * Never fails the page: any problem is reported in the body, not as an error —
 * the caller fires this and forgets.
 */
export async function POST(req: Request) {
  const a = await authorizeEmailSync(req);
  if ('res' in a) return a.res;
  const { user } = a;
  try {
    await withTenant(user.tenantId, (tx) =>
      tx.update(emailConnections).set({ lastOpenedAt: new Date() })
        .where(and(eq(emailConnections.userId, user.id), eq(emailConnections.tenantId, user.tenantId))));
    const outcomes = await syncUser(user.tenantId, user.id, { minAgeMs: LOGIN_SYNC_MIN_AGE_MS });
    return NextResponse.json({
      ok: true,
      added: outcomes.reduce((n, o) => n + o.inserted, 0),
      needsReconnect: outcomes.some((o) => o.skipped === 'needs_reauth'),
    });
  } catch {
    return NextResponse.json({ ok: false, added: 0, needsReconnect: false });
  }
}
