import { NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { withTenant } from '@/lib/db';
import { emailCandidates, emailConnections } from '@/db/schema';
import { authorizeEmailSync } from '@/lib/emailSync/routeAuth';
import { authFor, sealRefreshToken } from '@/lib/emailSync/connections';
import { downloadGmail } from '@/lib/emailSync/gmail';
import { downloadOutlook } from '@/lib/emailSync/outlook';
import {
  AttachmentUnavailableError,
  ReauthRequiredError,
  UNAVAILABLE_NOTE,
} from '@/lib/emailSync/types';
import { serverError } from '@/lib/routeError';

export const dynamic = 'force-dynamic';

/**
 * Streams ONE approved attachment's bytes from the provider to the browser.
 *
 * This is the only place attachment bytes are ever read, and only once the
 * person has chosen the item. Nothing is stored here — the browser hands the
 * file to the normal upload/scan flow. If the provider says it is gone, the
 * candidate is marked `failed` with the "add it manually" note rather than
 * failing the whole batch.
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const a = await authorizeEmailSync(req);
  if ('res' in a) return a.res;
  const { user } = a;

  try {
    const found = await withTenant(user.tenantId, async (tx) => {
      const [row] = await tx
        .select({ cand: emailCandidates, conn: emailConnections })
        .from(emailCandidates)
        .innerJoin(emailConnections, eq(emailConnections.id, emailCandidates.connectionId))
        .where(and(
          eq(emailCandidates.id, id),
          eq(emailCandidates.userId, user.id),
          eq(emailCandidates.tenantId, user.tenantId),
        ))
        .limit(1);
      return row ?? null;
    });
    if (!found) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const { cand, conn } = found;
    if (cand.status === 'imported' || cand.status === 'dismissed') {
      return NextResponse.json({ error: 'Already handled' }, { status: 409 });
    }

    try {
      const auth = authFor(conn);
      let bytes: Buffer;
      if (conn.provider === 'gmail') {
        bytes = await downloadGmail(auth, cand.providerMessageId, cand.providerAttachmentId);
      } else {
        const r = await downloadOutlook(auth, cand.providerMessageId, cand.providerAttachmentId);
        bytes = r.bytes;
        if (r.rotatedRefreshToken) {
          await withTenant(user.tenantId, (tx) =>
            tx.update(emailConnections)
              .set({ refreshToken: sealRefreshToken(r.rotatedRefreshToken!), updatedAt: new Date() })
              .where(eq(emailConnections.id, conn.id)));
        }
      }
      return new NextResponse(new Uint8Array(bytes), {
        headers: {
          'Content-Type': cand.mime || 'application/octet-stream',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(cand.filename)}`,
          'Content-Length': String(bytes.length),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch (err) {
      if (err instanceof AttachmentUnavailableError) {
        await withTenant(user.tenantId, (tx) =>
          tx.update(emailCandidates)
            .set({ status: 'failed', note: UNAVAILABLE_NOTE, updatedAt: new Date() })
            .where(and(eq(emailCandidates.id, cand.id), eq(emailCandidates.userId, user.id))));
        return NextResponse.json({ error: UNAVAILABLE_NOTE, code: 'UNAVAILABLE' }, { status: 404 });
      }
      if (err instanceof ReauthRequiredError) {
        await withTenant(user.tenantId, (tx) =>
          tx.update(emailConnections)
            .set({ status: 'needs_reauth', lastError: 'The mailbox needs to be reconnected.', updatedAt: new Date() })
            .where(eq(emailConnections.id, conn.id)));
        return NextResponse.json(
          { error: 'Your mailbox connection expired. Reconnect it in Settings.', code: 'REAUTH' },
          { status: 409 },
        );
      }
      throw err;
    }
  } catch (e) {
    return serverError(e, 'fetching a mail attachment');
  }
}
