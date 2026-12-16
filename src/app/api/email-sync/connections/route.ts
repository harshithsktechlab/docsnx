import { NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { withTenant } from '@/lib/db';
import { emailConnections } from '@/db/schema';
import { accessibleCompanies, hasCompanyAccess, hasPersonalAccess } from '@/lib/auth';
import { writeAudit, ACTIONS, auditSentence } from '@/lib/audit';
import { authorizeEmailSync } from '@/lib/emailSync/routeAuth';
import { publicConnection, authFor } from '@/lib/emailSync/connections';
import { loadShares, saveWorkspaces } from '@/lib/emailSync/shares';
import { addDestination, destinationsOf, removeDestination } from '@/lib/emailSync/destinations';
import { isGmailConfigured } from '@/lib/emailSync/gmail';
import { isOutlookConfigured } from '@/lib/emailSync/outlook';
import { serverError } from '@/lib/routeError';
import { gmailAccountStillInUse } from '@/lib/storageDrives/manage';
import { isOneDriveConfigured, oneDriveAdminConsentUrl } from '@/lib/oneDrive';

export const dynamic = 'force-dynamic';

/**
 * The signed-in person's mailboxes, with every workspace each one saves into,
 * plus the workspaces they can reach and which providers this install offers.
 */
export async function GET(req: Request) {
  const a = await authorizeEmailSync(req);
  if ('res' in a) return a.res;
  const { user } = a;
  try {
    const { rows, shares } = await withTenant(user.tenantId, async (tx) => {
      const rows = await tx.select().from(emailConnections)
        .where(and(eq(emailConnections.userId, user.id), eq(emailConnections.tenantId, user.tenantId)));
      return { rows, shares: await loadShares(tx, user.tenantId, rows.map((r) => r.id)) };
    });
    return NextResponse.json({
      connections: rows.map((r) => ({
        ...publicConnection(r),
        destinations: destinationsOf({ home: r.companyId, shares: shares.get(r.id) || [] }),
      })),
      companies: await accessibleCompanies(user),
      personalAccess: hasPersonalAccess(user),
      providers: { gmail: isGmailConfigured(), outlook: isOutlookConfigured() },
      // For a work or school admin who has to approve the app once.
      microsoftAdminConsentUrl: isOneDriveConfigured() ? oneDriveAdminConsentUrl(req) : null,
    });
  } catch (e) {
    return serverError(e, 'email-sync connections');
  }
}

const patchSchema = z.object({
  id: z.string().uuid(),
  dailyDigestEnabled: z.boolean().optional(),
  /** "Same as Personal": also save the Personal mailbox into this company. */
  shareWith: z.string().uuid().optional(),
  /** Stop saving into this company; the mailbox's other workspaces are kept. */
  unshare: z.string().uuid().optional(),
});

export async function PATCH(req: Request) {
  const a = await authorizeEmailSync(req);
  if ('res' in a) return a.res;
  const { user } = a;
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  const { id, dailyDigestEnabled, shareWith, unshare } = parsed.data;

  // Sharing needs both ends. Removing one of your own destinations needs neither.
  if (shareWith && !(hasPersonalAccess(user) && (await hasCompanyAccess(user, shareWith)))) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  try {
    const status = await withTenant(user.tenantId, async (tx) => {
      const [row] = await tx.select().from(emailConnections)
        .where(and(
          eq(emailConnections.id, id),
          eq(emailConnections.userId, user.id),
          eq(emailConnections.tenantId, user.tenantId),
        )).limit(1);
      if (!row) return 404;

      const shares = (await loadShares(tx, user.tenantId, [row.id])).get(row.id) || [];
      const current = { home: row.companyId, shares };
      let next = current;
      if (shareWith) {
        if (current.home !== null) return 400; // only a Personal mailbox is "same as Personal"
        next = addDestination(current, shareWith);
      }
      if (unshare) {
        const removed = removeDestination(next, unshare);
        if (!removed) return 400; // its only workspace: that is a disconnect
        next = removed;
      }
      await saveWorkspaces(tx, row, current, next);

      if (dailyDigestEnabled !== undefined) {
        await tx.update(emailConnections).set({ dailyDigestEnabled, updatedAt: new Date() })
          .where(and(eq(emailConnections.id, row.id), eq(emailConnections.tenantId, user.tenantId)));
      }
      if (shareWith || unshare) {
        const verb = shareWith ? 'connect' : 'disconnect';
        await writeAudit({
          tenantId: user.tenantId,
          userId: user.id,
          action: ACTIONS.email_sync[verb],
          details: auditSentence(verb, {
            kind: 'Email sync',
            name: `${row.accountEmail} (${row.provider})`,
            note: shareWith ? 'also used for a business workspace' : 'no longer used for a business workspace',
          }),
          req,
          entityType: 'email_connections',
          entityId: row.id,
        }, tx);
      }
      return 200;
    });
    if (status === 404) return NextResponse.json({ error: 'Not found' }, { status });
    if (status === 400) return NextResponse.json({ error: 'Invalid request' }, { status });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return serverError(e, 'email-sync connections patch');
  }
}

/** Disconnect: revoke where the provider supports it, then delete everything. */
export async function DELETE(req: Request) {
  const a = await authorizeEmailSync(req);
  if ('res' in a) return a.res;
  const { user } = a;
  const id = new URL(req.url).searchParams.get('id');
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  try {
    const result = await withTenant(user.tenantId, async (tx) => {
      const [row] = await tx.select().from(emailConnections)
        .where(and(
          eq(emailConnections.id, id),
          eq(emailConnections.userId, user.id),
          eq(emailConnections.tenantId, user.tenantId),
        )).limit(1);
      if (!row) return null;
      // Candidates go with it (ON DELETE CASCADE): nothing about this mailbox stays.
      await tx.delete(emailConnections).where(eq(emailConnections.id, row.id));
      await writeAudit({
        tenantId: user.tenantId,
        userId: user.id,
        action: ACTIONS.email_sync.disconnect,
        details: auditSentence('disconnect', { kind: 'Email sync', name: `${row.accountEmail} (${row.provider})` }),
        req,
        entityType: 'email_connections',
        entityId: row.id,
      }, tx);
      return row;
    });
    if (!result) return NextResponse.json({ error: 'Not found' }, { status: 404 });

    // Best effort: tell Google the grant is no longer wanted. Microsoft has no
    // equivalent call; the user removes it at myaccount.microsoft.com if they wish.
    // Revoking withdraws the whole Google account, so not while a drive or
    // another mailbox here may be standing on the same one.
    if (result.provider === 'gmail') {
      try {
        if (await gmailAccountStillInUse(user.tenantId, result.accountEmail)) {
          return NextResponse.json({ ok: true });
        }
        const { refreshToken } = authFor(result);
        await fetch('https://oauth2.googleapis.com/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: refreshToken }),
          signal: AbortSignal.timeout(10_000),
        });
      } catch { /* the row is already gone; a failed revoke must not undo that */ }
    }
    return NextResponse.json({ ok: true });
  } catch (e) {
    return serverError(e, 'email-sync disconnect');
  }
}
