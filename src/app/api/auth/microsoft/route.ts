import { NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import { getRequestOrigin } from '@/lib/appUrl';
import { sanitizeReturnTo } from '@/lib/googleDrive';
import { isOneDriveConfigured, oneDriveAuthUrl } from '@/lib/oneDrive';
import { companyOfTenant } from '@/lib/storageDrives/connections';
import { signStorageOAuthState } from '@/lib/storageDrives/oauthState';
import { isTrialEnded } from '@/lib/trial';

export const dynamic = 'force-dynamic';

/**
 * Sends the browser back where the flow started, with a status for the UI.
 * A redirect flow: every exit is a redirect, never a JSON body. Status goes in
 * `?onedrive=`, the sibling of `?google=`.
 */
function backTo(req: Request, returnTo: string, status: string) {
  const url = new URL(sanitizeReturnTo(returnTo), getRequestOrigin(req));
  url.searchParams.set('onedrive', status);
  return NextResponse.redirect(url);
}

/**
 * Starts the OneDrive consent flow for a workspace.
 *
 *   ?returnTo=   allow-listed internal path
 *   ?companyId=  connect for this company's OWN drive; omit for Personal
 *   ?activate=0  reconnect without making it the drive new files go to
 *   ?replace=1   "switch account": the account signed in next replaces this workspace's
 *                current OneDrive account, and the files are moved to it
 *
 * Connecting binds a grant for the whole workspace, so — like Google — it is the
 * tenant admin's. The state is signed, short-lived and carries everything the
 * callback needs, because the session cookie is withheld on the way back.
 */
export async function GET(req: Request) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.redirect(new URL('/login', getRequestOrigin(req)));

  if (isTrialEnded(user.tenant)) {
    return NextResponse.redirect(new URL('/billing?expired=1', getRequestOrigin(req)));
  }

  const { searchParams } = new URL(req.url);
  const returnTo = sanitizeReturnTo(searchParams.get('returnTo'));

  if (user.role !== 'TENANT_ADMIN') return backTo(req, returnTo, 'forbidden');
  if (!isOneDriveConfigured()) return backTo(req, returnTo, 'not_configured');

  const companyId = searchParams.get('companyId');
  if (companyId && !(await companyOfTenant(user.tenantId, companyId))) {
    return backTo(req, returnTo, 'forbidden');
  }

  return NextResponse.redirect(
    oneDriveAuthUrl(
      req,
      signStorageOAuthState({
        tenantId: user.tenantId,
        userId: user.id,
        returnTo,
        origin: getRequestOrigin(req),
        provider: 'onedrive',
        companyId: companyId || null,
        activate: searchParams.get('activate') !== '0',
        replace: searchParams.get('replace') === '1',
      }),
    ),
  );
}
