import { NextResponse } from 'next/server';
import { getUserFromRequest, hasCompanyAccess, hasPersonalAccess, loadAuthUser } from '@/lib/auth';
import { getAppBaseUrl } from '@/lib/appUrl';
import { sanitizeReturnTo } from '@/lib/googleDrive';
import { isAdminApprovalError } from '@/lib/oneDrive';
import { verifyEmailOAuthState } from '@/lib/emailSync/oauthState';
import { gmailExchangeCode, gmailHasReadScope } from '@/lib/emailSync/gmail';
import { outlookExchangeCode, outlookHasReadScope } from '@/lib/emailSync/outlook';
import { connectMailbox } from '@/lib/emailSync/connect';
import { ReauthRequiredError } from '@/lib/emailSync/types';

export const dynamic = 'force-dynamic';

function backTo(req: Request, status: string, origin?: string, companyId?: string | null, returnTo?: string) {
  const url = new URL(returnTo ? sanitizeReturnTo(returnTo) : '/settings', origin || getAppBaseUrl(req));
  if (companyId && !returnTo) url.searchParams.set('company', companyId);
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
  const back = (status: string) => backTo(req, status, state?.origin, state?.companyId, state?.returnTo);

  try {
    if (!state || state.provider !== provider) return back('invalid_state');
    if (searchParams.get('error')) {
      return back(isAdminApprovalError(searchParams.get('error'), searchParams.get('error_description'))
        ? 'admin_approval'
        : 'cancelled');
    }

    // Loaded from the signed state, with the same refusals a session gets
    // (removed, sign-in off, seat not active). Not from the cookie, which is
    // usually absent here.
    const user = await loadAuthUser(state.userId);
    if (!user || user.tenantId !== state.tenantId || user.role === 'SUPER_ADMIN') {
      return back('forbidden');
    }
    // If the cookie did reach us it must be the same person.
    const session = await getUserFromRequest(req);
    if (session && session.id !== user.id) return back('invalid_state');

    // Re-check the workspace the state carries: access may have changed in the
    // ten minutes since the flow began.
    const allowed = state.companyId
      ? await hasCompanyAccess(user, state.companyId)
      : hasPersonalAccess(user);
    if (!allowed) return back('forbidden');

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

    return back(await connectMailbox({
      req,
      user,
      provider: state.provider,
      companyId: state.companyId,
      refreshToken: tokens.refreshToken,
      accessToken: tokens.accessToken,
    }));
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
