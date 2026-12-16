import { NextResponse } from 'next/server';
import { getUserFromRequest, hasCompanyAccess, hasPersonalAccess, loadAuthUser } from '@/lib/auth';
import { getAppBaseUrl } from '@/lib/appUrl';
import {
  fetchGoogleAccountEmail,
  getGoogleOAuthClient,
  hasDriveFileScope,
  sanitizeReturnTo,
} from '@/lib/googleDrive';
import {
  createOneDriveSession,
  fetchOneDriveAccountEmail,
  hasOneDriveFileScope,
  isAdminApprovalError,
  oneDriveExchangeCode,
  ONEDRIVE_SCOPES,
} from '@/lib/oneDrive';
import { gmailHasReadScope } from '@/lib/emailSync/gmail';
import { outlookHasReadScope, OUTLOOK_SCOPES } from '@/lib/emailSync/outlook';
import { connectMailbox } from '@/lib/emailSync/connect';
import { companyOfTenant } from '@/lib/storageDrives/connections';
import { saveGoogleDriveGrant, saveOneDriveGrant } from '@/lib/storageDrives/grant';
import { VENDORS } from './vendors';
import type { CombinedState } from './state';

/** Both sets together, for the one consent screen. */
export const MICROSOFT_COMBINED_SCOPES = [...new Set([...ONEDRIVE_SCOPES, ...OUTLOOK_SCOPES])];

type MailStatus = 'connected' | 'shared' | 'error' | 'missing_scope' | 'no_refresh_token';

interface Outcome {
  drive: string;
  /** Left out when the whole request failed, so the page says so once. */
  mail?: MailStatus | string;
  /** Microsoft refused the whole request, so the page offers storage alone. */
  refused?: boolean;
}

/**
 * The second half of the one-approval flow: called by the two drive callbacks
 * when the state is a combined one. The drive and the mailbox are saved
 * separately, so a failure in one never loses the other.
 */
export async function finishCombinedConnect(req: Request, state: CombinedState): Promise<Response> {
  const vendor = VENDORS[state.vendor];
  const back = ({ drive, mail, refused }: Outcome) => {
    const url = new URL(sanitizeReturnTo(state.returnTo), state.origin || getAppBaseUrl(req));
    url.searchParams.set(vendor.driveParam, drive);
    if (mail) url.searchParams.set('email_sync', mail);
    if (refused) url.searchParams.set('combined', 'failed');
    return NextResponse.redirect(url);
  };
  const both = (status: string, refused = false) => back({ drive: status, refused });

  try {
    const params = new URL(req.url).searchParams;
    if (params.get('error')) {
      const admin = state.vendor === 'microsoft'
        && isAdminApprovalError(params.get('error'), params.get('error_description'));
      return both(admin ? 'admin_approval' : 'cancelled', state.vendor === 'microsoft');
    }

    // From the signed state, not the cookie, which is withheld on this redirect.
    const user = await loadAuthUser(state.userId);
    if (!user || user.tenantId !== state.tenantId || user.role !== 'TENANT_ADMIN') return both('forbidden');
    const session = await getUserFromRequest(req);
    if (session && session.id !== user.id) return both('invalid_state');

    if (state.companyId && !(await companyOfTenant(state.tenantId, state.companyId))) return both('forbidden');
    const mailAllowed = state.companyId
      ? await hasCompanyAccess(user, state.companyId)
      : hasPersonalAccess(user);

    const code = params.get('code');
    if (!code) return both('missing_code');

    const target = { req, initiator: user, companyId: state.companyId, activate: true };
    const outcome: Outcome = { drive: 'error', mail: 'error' };
    const attempt = async (half: 'drive' | 'mail', run: () => Promise<string>) => {
      try {
        outcome[half] = await run();
      } catch (error) {
        console.error(`[connect] ${state.vendor} ${half} failed:`, error instanceof Error ? error.message : error);
      }
    };
    const mailbox = (refreshToken: string | null | undefined, accessToken: string) => async () => {
      if (!mailAllowed) return 'forbidden';
      if (!refreshToken) return 'no_refresh_token';
      return connectMailbox({
        req, user, provider: vendor.mail, companyId: state.companyId, refreshToken, accessToken,
      });
    };

    if (state.vendor === 'google') {
      const client = getGoogleOAuthClient(req);
      const { tokens } = await client.getToken(code);
      client.setCredentials(tokens);
      // Google lets each permission be unticked: act on what was granted.
      await attempt('drive', async () => {
        if (!hasDriveFileScope(tokens)) return 'missing_drive_scope';
        const accountEmail = await fetchGoogleAccountEmail(client);
        await saveGoogleDriveGrant({ ...target, tokens, accountEmail });
        return 'connected';
      });
      await attempt('mail', gmailHasReadScope(tokens.scope ?? '')
        ? mailbox(tokens.refresh_token, tokens.access_token ?? '')
        : async () => 'missing_scope');
    } else {
      const tokens = await oneDriveExchangeCode(req, code, MICROSOFT_COMBINED_SCOPES);
      await attempt('drive', async () => {
        if (!hasOneDriveFileScope(tokens)) return 'missing_drive_scope';
        if (!tokens.refresh_token) return 'error';
        const accountEmail = await fetchOneDriveAccountEmail(createOneDriveSession(tokens, async () => {}));
        await saveOneDriveGrant({ ...target, tokens, accountEmail });
        return 'connected';
      });
      await attempt('mail', outlookHasReadScope(tokens.scope)
        ? mailbox(tokens.refresh_token, tokens.access_token)
        : async () => 'missing_scope');
    }

    return back(outcome);
  } catch (error) {
    console.error(`[connect] ${state.vendor} callback failed:`, error instanceof Error ? error.message : error);
    return both('error', state.vendor === 'microsoft');
  }
}
