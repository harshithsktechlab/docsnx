import { NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { db, withTenant } from '@/lib/db';
import { emailConnections, users } from '@/db/schema';
import { getUserFromRequest, hasCompanyAccess } from '@/lib/auth';
import { getAppBaseUrl } from '@/lib/appUrl';
import { writeAudit, ACTIONS, auditSentence } from '@/lib/audit';
import { verifyEmailOAuthState } from '@/lib/emailSync/oauthState';
import { gmailAccountEmail, gmailExchangeCode, gmailHasReadScope } from '@/lib/emailSync/gmail';
import { outlookAccountEmail, outlookExchangeCode, outlookHasReadScope } from '@/lib/emailSync/outlook';
import { sealRefreshToken } from '@/lib/emailSync/connections';
import { syncConnection } from '@/lib/emailSync/sync';
import { ReauthRequiredError } from '@/lib/emailSync/types';

export const dynamic = 'force-dynamic';

/** First sync reads this far back, so the first list is not empty. */
const FIRST_SYNC_LOOKBACK_DAYS = 7;

function backTo(req: Request, status: string, origin?: string) {
  const url = new URL('/profile', origin || getAppBaseUrl(req));
  url.searchParams.set('email_sync', status);
  return NextResponse.redirect(url);
}

/**
 * Mailbox OAuth callback (Gmail and Outlook).
 *
 * Identity comes from the signed `state`, not the session cookie: the cookie is
 * SameSite=Strict and is withheld on this cross-site redirect. The state names
 * the provider too, and must agree with the URL — a state issued for one
 * provider cannot complete the other's flow.
 */
export async function GET(req: Request, ctx: { params: Promise<{ provider: string }> }) {
  const { provider } = await ctx.params;
  const { searchParams } = new URL(req.url);
  const state = verifyEmailOAuthState(searchParams.get('state'));
  const back = (status: string) => backTo(req, status, state?.origin);

  try {
    if (!state || state.provider !== provider) return back('invalid_state');
    if (searchParams.get('error')) return back('cancelled');

    const user = await db.query.users.findFirst({
      where: eq(users.id, state.userId),
      columns: { id: true, tenantId: true, role: true, deletedAt: true },
    });
    if (!user || user.tenantId !== state.tenantId || user.deletedAt || user.role === 'SUPER_ADMIN') {
      return back('forbidden');
    }
    // If the cookie did reach us it must be the same person.
    const session = await getUserFromRequest(req);
    if (session && session.id !== user.id) return back('invalid_state');

    // Re-check the workspace the state carries: access may have changed in the
    // ten minutes since the flow began.
    if (state.companyId) {
      const sess = session ?? (await getUserFromRequest(req));
      if (!sess || !(await hasCompanyAccess(sess, state.companyId))) return back('forbidden');
    }

    const code = searchParams.get('code');
    if (!code) return back('missing_code');

    const tokens = provider === 'gmail'
      ? await gmailExchangeCode(req, code)
      : await outlookExchangeCode(req, code);

    // What was actually consented to, not what was asked for: Google's screen
    // lets the box be unticked and still returns a valid token.
    const hasScope = provider === 'gmail' ? gmailHasReadScope(tokens.scope) : outlookHasReadScope(tokens.scope);
    if (!hasScope) return back('missing_scope');
    if (!tokens.refreshToken) return back('no_refresh_token');

    const accountEmail = provider === 'gmail'
      ? await gmailAccountEmail(tokens.accessToken)
      : await outlookAccountEmail(tokens.accessToken);
    if (!accountEmail) return back('error');

    const now = new Date();
    const sealed = sealRefreshToken(tokens.refreshToken);
    const conn = await withTenant(user.tenantId, async (tx) => {
      const [row] = await tx
        .insert(emailConnections)
        .values({
          tenantId: user.tenantId,
          userId: user.id,
          companyId: state.companyId,
          provider,
          accountEmail,
          refreshToken: sealed,
          status: 'active',
          cursorAt: new Date(now.getTime() - FIRST_SYNC_LOOKBACK_DAYS * 86_400_000),
        })
        // Reconnecting the same mailbox revives the row (and its candidates).
        .onConflictDoUpdate({
          target: [emailConnections.userId, emailConnections.provider, emailConnections.accountEmail],
          set: { refreshToken: sealed, status: 'active', lastError: null, companyId: state.companyId, updatedAt: now },
        })
        .returning();

      await writeAudit({
        tenantId: user.tenantId,
        userId: user.id,
        action: ACTIONS.email_sync.connect,
        // The address names the mailbox; never log a token.
        details: auditSentence('connect', { kind: 'Email sync', name: `${accountEmail} (${provider})` }),
        req,
        entityType: 'email_connections',
        entityId: row.id,
      }, tx);
      return row;
    });

    // First look right away, so the person lands on a list rather than a promise.
    // Best-effort: the hourly job is the safety net.
    await syncConnection(conn).catch(() => undefined);
    return back('connected');
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown';
    console.error('[email-sync] callback failed:', message);
    // Say what is actually wrong where we can tell. A disabled API is the usual
    // first-run snag and is fixed in the cloud console, not by trying again.
    if (/not enabled/i.test(message)) return back('api_not_enabled');
    if (err instanceof ReauthRequiredError) return back('access_refused');
    return back('error');
  }
}
