import { NextResponse } from 'next/server';
import { getUserFromRequest, hasCompanyAccess, hasPersonalAccess } from '@/lib/auth';
import { getRequestOrigin } from '@/lib/appUrl';
import { isTrialEnded } from '@/lib/trial';
import { sanitizeReturnTo } from '@/lib/googleDrive';
import { gmailAuthUrl, isGmailConfigured } from '@/lib/emailSync/gmail';
import { isOutlookConfigured, outlookAuthUrl } from '@/lib/emailSync/outlook';
import { signEmailOAuthState } from '@/lib/emailSync/oauthState';
import { isEmailProvider } from '@/lib/emailSync/types';

export const dynamic = 'force-dynamic';

/** Where every exit lands: the card on Settings, with a status for it to toast. */
function backToSettings(req: Request, status: string) {
  const url = new URL('/settings', getRequestOrigin(req));
  const companyId = new URL(req.url).searchParams.get('companyId');
  if (companyId) url.searchParams.set('company', companyId);
  url.searchParams.set('email_sync', status);
  return NextResponse.redirect(url);
}

/**
 * Starts the mailbox consent flow for the SIGNED-IN PERSON.
 *
 * Unlike the Drive connect (a tenant-admin act that binds the whole workspace),
 * a mailbox belongs to whoever connects it, so any member may — but only for
 * themselves, which the signed `state` pins to their user id. A redirect flow:
 * every exit is a redirect, never JSON.
 */
export async function GET(req: Request, ctx: { params: Promise<{ provider: string }> }) {
  const { provider } = await ctx.params;
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.redirect(new URL('/login', getRequestOrigin(req)));
  if (!isEmailProvider(provider)) return backToSettings(req, 'bad_provider');
  if (user.role === 'SUPER_ADMIN') return backToSettings(req, 'forbidden');
  if (isTrialEnded(user.tenant)) {
    return NextResponse.redirect(new URL('/billing?expired=1', getRequestOrigin(req)));
  }

  const configured = provider === 'gmail' ? isGmailConfigured() : isOutlookConfigured();
  if (!configured) return backToSettings(req, 'not_configured');

  // Which workspace approved files will upload into. The value is checked HERE
  // and baked into the signed state; the callback does not re-trust the URL.
  const requested = new URL(req.url).searchParams.get('companyId');
  const companyId = requested && requested !== 'personal' ? requested : null;
  const allowed = companyId ? await hasCompanyAccess(user, companyId) : hasPersonalAccess(user);
  if (!allowed) return backToSettings(req, 'forbidden');

  const returnTo = new URL(req.url).searchParams.get('returnTo');
  const state = signEmailOAuthState({
    tenantId: user.tenantId,
    userId: user.id,
    provider,
    companyId,
    origin: getRequestOrigin(req),
    ...(returnTo ? { returnTo: sanitizeReturnTo(returnTo) } : {}),
  });
  return NextResponse.redirect(provider === 'gmail' ? gmailAuthUrl(req, state) : outlookAuthUrl(req, state));
}
