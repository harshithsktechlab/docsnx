import { NextResponse } from 'next/server';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '@/lib/db';
import { documentShares } from '@/db/schema';
import { getUserFromRequest } from '@/lib/auth';
import { serverError } from '@/lib/routeError';

export const dynamic = 'force-dynamic';

/**
 * Cancel a link. Its maker may, and so may the account admin. No plan gate:
 * taking access away must always be possible.
 */
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await getUserFromRequest(req);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { id } = await params;
    if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });

    const rows = await db.update(documentShares)
      .set({ revokedAt: new Date() })
      .where(and(
        eq(documentShares.id, id),
        eq(documentShares.tenantId, user.tenantId),
        isNull(documentShares.revokedAt),
        ...(user.role === 'TENANT_ADMIN' ? [] : [eq(documentShares.createdBy, user.id)]),
      ))
      .returning({ id: documentShares.id });
    if (rows.length === 0) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return NextResponse.json({ success: true });
  } catch (error) {
    return serverError(error, 'cancelling a secure link');
  }
}
