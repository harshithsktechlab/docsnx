import { NextResponse } from 'next/server';
import { db, withTenant } from '@/lib/db';
import { users } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { getUserFromRequest } from '@/lib/auth';
import { getAppBaseUrl } from '@/lib/appUrl';
import { sanitizeReturnTo } from '@/lib/googleDrive';
import {
  ADMIN_CONSENT_STATE,
  createOneDriveSession,
  isAdminApprovalError,
  fetchOneDriveAccountEmail,
  hasOneDriveFileScope,
  oneDriveExchangeCode,
  serializeOneDriveTokens,
} from '@/lib/oneDrive';
import {
  activateProvider,
  getWriteTarget,
  companyOfTenant,
  saveConnection,
} from '@/lib/storageDrives/connections';
import { ensureMigration } from '@/lib/storageDrives/migrationJob';
import { verifyStorageOAuthState } from '@/lib/storageDrives/oauthState';
import { ACTIONS, auditSentence, writeAudit } from '@/lib/audit';

export const dynamic = 'force-dynamic';

function backTo(req: Request, returnTo: string, status: string, origin?: string) {
  const url = new URL(sanitizeReturnTo(returnTo), origin || getAppBaseUrl(req));
  url.searchParams.set('onedrive', status);
  return NextResponse.redirect(url);
}

/**
 * OneDrive OAuth callback.
 *
 * Identity comes from the signed `state`, not the session cookie: the auth
 * cookie is `SameSite=Strict` and is withheld on this cross-site redirect back
 * from Microsoft. The role is re-checked against the database because it may
 * have changed since the state was issued.
 */
/**
 * An IT admin lands here after the approval link, not a user connecting a
 * drive: there is no DocsNX session or signed state, and nothing is stored. A
 * static page tells them what happened.
 */
function adminConsentPage(approved: boolean) {
  const title = approved ? 'DocsNX is approved' : 'DocsNX was not approved';
  const body = approved
    ? 'Your organization can now connect OneDrive to DocsNX. You can close this tab and ask your colleague to connect again.'
    : 'Approval was not completed, so nothing changed. You can close this tab or open the approval link again.';
  return new NextResponse(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<title>${title}</title><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem">`
    + `<h1>${title}</h1><p>${body}</p></body>`,
    { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
  );
}

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  if (params.get('state') === ADMIN_CONSENT_STATE) {
    return adminConsentPage(params.get('admin_consent')?.toLowerCase() === 'true' && !params.get('error'));
  }
  const state = verifyStorageOAuthState(params.get('state'));
  const returnTo = state?.returnTo ?? '/dashboard';
  const back = (status: string) => backTo(req, returnTo, status, state?.origin);

  try {
    if (!state || state.provider !== 'onedrive') return back('invalid_state');
    if (params.get('error')) {
      return back(isAdminApprovalError(params.get('error'), params.get('error_description'))
        ? 'admin_approval'
        : 'cancelled');
    }

    const initiator = await db.query.users.findFirst({
      where: eq(users.id, state.userId),
      columns: { id: true, tenantId: true, role: true },
    });
    if (!initiator || initiator.tenantId !== state.tenantId || initiator.role !== 'TENANT_ADMIN') {
      return back('forbidden');
    }

    // If the session cookie did reach us, it must belong to the same account.
    const sessionUser = await getUserFromRequest(req);
    if (sessionUser && sessionUser.id !== initiator.id) return back('invalid_state');

    // A company id from the state is re-proved against the tenant — the state is
    // ours, but the company may have been retired since.
    if (state.companyId && !(await companyOfTenant(state.tenantId, state.companyId))) {
      return back('forbidden');
    }

    const code = params.get('code');
    if (!code) return back('missing_code');

    const tokens = await oneDriveExchangeCode(req, code);

    // What was actually consented to, not what was asked for. Nothing is written
    // on this path, so a working earlier grant survives a fumbled re-consent.
    if (!hasOneDriveFileScope(tokens)) return back('missing_drive_scope');
    if (!tokens.refresh_token) return back('error');

    const accountEmail = await fetchOneDriveAccountEmail(createOneDriveSession(tokens, async () => {}));

    const connection = await saveConnection(state.tenantId, state.companyId, 'onedrive', {
      sealedTokens: serializeOneDriveTokens(tokens),
      accountEmail,
    });
    if (state.activate) {
      const before = await getWriteTarget(state.tenantId, state.companyId);
      await activateProvider(state.tenantId, state.companyId, 'onedrive');
      await ensureMigration({
        tenantId: state.tenantId, actor: initiator, req,
        leave: { provider: before.provider, companyId: before.scopeCompanyId },
        workspace: state.companyId ?? null,
      });
    }

    await withTenant(state.tenantId, async (tx) => {
      await writeAudit({
        tenantId: state.tenantId,
        userId: initiator.id,
        companyId: state.companyId,
        action: ACTIONS.onedrive.connect,
        // Never the tokens — only that a grant was stored.
        details: auditSentence('connect', {
          kind: 'OneDrive',
          name: accountEmail || 'an unnamed Microsoft account',
          note: state.activate ? null : 'without switching new files to it',
        }),
        req,
        entityType: 'storage_connections',
        entityId: connection.id,
      }, tx);
    });

    return back('connected');
  } catch (error) {
    console.error('OneDrive OAuth callback error:', error);
    return back('error');
  }
}
