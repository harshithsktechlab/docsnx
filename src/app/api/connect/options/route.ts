import { NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { withTenant } from '@/lib/db';
import { emailConnections } from '@/db/schema';
import { getUserFromRequest, hasCompanyAccess, hasPersonalAccess } from '@/lib/auth';
import { requireActivePlan } from '@/lib/planGate';
import { serverError } from '@/lib/routeError';
import { isGoogleOAuthConfigured } from '@/lib/googleDrive';
import { isOneDriveConfigured, oneDriveAdminConsentUrl } from '@/lib/oneDrive';
import { isGmailConfigured } from '@/lib/emailSync/gmail';
import { isOutlookConfigured } from '@/lib/emailSync/outlook';
import { loadShares } from '@/lib/emailSync/shares';
import { destinationsOf } from '@/lib/emailSync/destinations';
import { companyOfTenant } from '@/lib/storageDrives/connections';
import { getWorkspaceStorageStatus } from '@/lib/storageDrives/status';
import type { VendorFacts } from '@/lib/connect/offer';
import { VENDORS, type ConnectVendor } from '@/lib/connect/vendors';

export const dynamic = 'force-dynamic';

/**
 * What a Connect button may offer in this workspace (`?companyId=`, omit for
 * Personal). Booleans only, about the signed-in person; never a token.
 */
export async function GET(req: Request) {
  const user = await getUserFromRequest(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (user.role === 'SUPER_ADMIN') return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const gate = requireActivePlan(user);
  if (gate) return gate;

  try {
    const companyId = new URL(req.url).searchParams.get('companyId') || null;
    if (companyId && !(await companyOfTenant(user.tenantId, companyId))) {
      return NextResponse.json({ error: 'Company not found' }, { status: 404 });
    }
    const isAdmin = user.role === 'TENANT_ADMIN';
    const mailAccess = companyId ? await hasCompanyAccess(user, companyId) : hasPersonalAccess(user);

    const status = isAdmin ? await getWorkspaceStorageStatus(user.tenant, companyId) : null;
    const hasDrive = Boolean(status && (status.drives.some((d) => d.connected) || status.personal?.connected));

    const mailboxes = await withTenant(user.tenantId, async (tx) => {
      const rows = await tx.select().from(emailConnections)
        .where(and(eq(emailConnections.userId, user.id), eq(emailConnections.tenantId, user.tenantId)));
      const shares = await loadShares(tx, user.tenantId, rows.map((r) => r.id));
      return rows.map((r) => ({
        provider: r.provider,
        destinations: destinationsOf({ home: r.companyId, shares: shares.get(r.id) || [] }),
      }));
    });

    const facts = (vendor: ConnectVendor, driveReady: boolean, mailReady: boolean): VendorFacts => ({
      storageAllowed: isAdmin && driveReady,
      hasDrive,
      mailAllowed: mailAccess && mailReady,
      mailHere: mailboxes.some((m) => m.provider === VENDORS[vendor].mail && m.destinations.includes(companyId)),
    });

    return NextResponse.json({
      google: facts('google', isGoogleOAuthConfigured(), isGmailConfigured()),
      microsoft: facts('microsoft', isOneDriveConfigured(), isOutlookConfigured()),
      adminConsentUrl: isOneDriveConfigured() ? oneDriveAdminConsentUrl(req) : null,
    });
  } catch (e) {
    return serverError(e, 'connect options');
  }
}
