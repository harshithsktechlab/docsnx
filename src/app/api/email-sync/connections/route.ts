import { NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { withTenant } from '@/lib/db';
import { emailConnections } from '@/db/schema';
import { hasCompanyAccess } from '@/lib/auth';
import { writeAudit, ACTIONS, auditSentence } from '@/lib/audit';
import { authorizeEmailSync } from '@/lib/emailSync/routeAuth';
import { publicConnection, authFor } from '@/lib/emailSync/connections';
import { isGmailConfigured } from '@/lib/emailSync/gmail';
import { isOutlookConfigured } from '@/lib/emailSync/outlook';
import { serverError } from '@/lib/routeError';

export const dynamic = 'force-dynamic';

/** The signed-in person's mailboxes, plus which providers this install offers. */
export async function GET(req: Request) {
  const a = await authorizeEmailSync(req);
  if ('res' in a) return a.res;
  const { user } = a;
  try {
    const rows = await withTenant(user.tenantId, (tx) =>
      tx.select().from(emailConnections)
        .where(and(eq(emailConnections.userId, user.id), eq(emailConnections.tenantId, user.tenantId))));
    return NextResponse.json({
      connections: rows.map(publicConnection),
      providers: { gmail: isGmailConfigured(), outlook: isOutlookConfigured() },
    });
  } catch (e) {
    return serverError(e, 'email-sync connections');
  }
}

const patchSchema = z.object({
  id: z.string().uuid(),
  dailyDigestEnabled: z.boolean().optional(),
  /** A company uuid, or null for the personal workspace. */
  companyId: z.string().uuid().nullable().optional(),
});

export async function PATCH(req: Request) {
  const a = await authorizeEmailSync(req);
  if ('res' in a) return a.res;
  const { user } = a;
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  const { id, dailyDigestEnabled, companyId } = parsed.data;

  if (companyId && !(await hasCompanyAccess(user, companyId))) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  try {
    const set: Record<string, unknown> = { updatedAt: new Date() };
    if (dailyDigestEnabled !== undefined) set.dailyDigestEnabled = dailyDigestEnabled;
    if (companyId !== undefined) set.companyId = companyId;
    const [row] = await withTenant(user.tenantId, (tx) =>
      tx.update(emailConnections).set(set)
        .where(and(
          eq(emailConnections.id, id),
          eq(emailConnections.userId, user.id),
          eq(emailConnections.tenantId, user.tenantId),
        )).returning());
    if (!row) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return NextResponse.json({ connection: publicConnection(row) });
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
    if (result.provider === 'gmail') {
      try {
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
