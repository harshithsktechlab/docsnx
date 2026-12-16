import { NextResponse } from 'next/server';
import { getUserFromRequest, hasCompanyAccess, hasPersonalAccess } from '@/lib/auth';
import { getRequestOrigin } from '@/lib/appUrl';
import { isTrialEnded } from '@/lib/trial';
import {
  GOOGLE_DRIVE_SCOPES,
  getGoogleOAuthClient,
  isGoogleOAuthConfigured,
  sanitizeReturnTo,
} from '@/lib/googleDrive';
import { isOneDriveConfigured, oneDriveRedirectUri } from '@/lib/oneDrive';
import { GMAIL_SCOPES, isGmailConfigured } from '@/lib/emailSync/gmail';
import { isOutlookConfigured } from '@/lib/emailSync/outlook';
import { companyOfTenant } from '@/lib/storageDrives/connections';
import { MICROSOFT_COMBINED_SCOPES } from '@/lib/connect/finish';
import { signCombinedState } from '@/lib/connect/state';
import { isConnectVendor, VENDORS } from '@/lib/connect/vendors';

export const dynamic = 'force-dynamic';

/**
 * Starts ONE approval covering both the drive and the mailbox of a vendor.
 * Used only when both boxes are ticked; a single box goes to that flow's own
 * route. Comes back through the drive's callback, so no new redirect URI is
 * registered anywhere.
 *
 *   ?returnTo=   allow-listed internal path
 *   ?companyId=  the company workspace; omit for Personal
 *
 * Tenant admin only, because it binds a drive for the whole workspace.
 */
export async function GET(req: Request, ctx: { params: Promise<{ vendor: string }> }) {
  const { vendor } = await ctx.params;
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.redirect(new URL('/login', getRequestOrigin(req)));
  if (isTrialEnded(user.tenant)) {
    return NextResponse.redirect(new URL('/billing?expired=1', getRequestOrigin(req)));
  }

  const { searchParams } = new URL(req.url);
  const returnTo = sanitizeReturnTo(searchParams.get('returnTo'));
  if (!isConnectVendor(vendor)) return NextResponse.redirect(new URL(returnTo, getRequestOrigin(req)));

  const back = (status: string) => {
    const url = new URL(returnTo, getRequestOrigin(req));
    url.searchParams.set(VENDORS[vendor].driveParam, status);
    return NextResponse.redirect(url);
  };

  if (user.role !== 'TENANT_ADMIN') return back('forbidden');
  const configured = vendor === 'google'
    ? isGoogleOAuthConfigured() && isGmailConfigured()
    : isOneDriveConfigured() && isOutlookConfigured();
  if (!configured) return back('not_configured');

  const companyId = searchParams.get('companyId') || null;
  if (companyId && !(await companyOfTenant(user.tenantId, companyId))) return back('forbidden');
  const mailAllowed = companyId ? await hasCompanyAccess(user, companyId) : hasPersonalAccess(user);
  if (!mailAllowed) return back('forbidden');

  const state = signCombinedState({
    tenantId: user.tenantId,
    userId: user.id,
    vendor,
    companyId,
    returnTo,
    origin: getRequestOrigin(req),
  });

  if (vendor === 'google') {
    return NextResponse.redirect(getGoogleOAuthClient(req).generateAuthUrl({
      access_type: 'offline',
      scope: [...GOOGLE_DRIVE_SCOPES, ...GMAIL_SCOPES],
      // No include_granted_scopes: only what is named here — see the Drive route.
      prompt: 'consent select_account',
      state,
    }));
  }

  const p = new URLSearchParams({
    client_id: process.env.MICROSOFT_CLIENT_ID || '',
    redirect_uri: oneDriveRedirectUri(req),
    response_type: 'code',
    response_mode: 'query',
    scope: MICROSOFT_COMBINED_SCOPES.join(' '),
    prompt: 'select_account',
    state,
  });
  return NextResponse.redirect(`https://login.microsoftonline.com/common/oauth2/v2.0/authorize?${p}`);
}
