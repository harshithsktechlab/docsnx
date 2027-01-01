import { NextResponse } from 'next/server';
import { and, arrayContains, desc, eq, gt, isNull } from 'drizzle-orm';
import { db } from '@/lib/db';
import { documentShares } from '@/db/schema';
import { getUserFromRequest } from '@/lib/auth';
import { requireActivePlan } from '@/lib/planGate';
import { writeAudit } from '@/lib/audit';
import { auditSentence } from '@/lib/auditActions';
import { serverError } from '@/lib/routeError';
import { hashShareToken, newShareToken, shareableDocuments } from '@/lib/shares/documentShares';
import { DEFAULT_LINK_DAYS, LINK_DAY_OPTIONS } from '@/lib/shares/limits';

export const dynamic = 'force-dynamic';

/** The caller's own links that still open, for one document. */
export async function GET(req: Request) {
  try {
    const user = await getUserFromRequest(req);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const gate = requireActivePlan(user);
    if (gate) return gate;

    const id = new URL(req.url).searchParams.get('documentId');
    if (!(await shareableDocuments(user, [id]))) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }
    const links = await db
      .select({
        id: documentShares.id,
        expiresAt: documentShares.expiresAt,
        createdAt: documentShares.createdAt,
        openCount: documentShares.openCount,
      })
      .from(documentShares)
      .where(and(
        eq(documentShares.tenantId, user.tenantId),
        eq(documentShares.createdBy, user.id),
        eq(documentShares.kind, 'link'),
        isNull(documentShares.revokedAt),
        gt(documentShares.expiresAt, new Date()),
        arrayContains(documentShares.documentIds, [id!]),
      ))
      .orderBy(desc(documentShares.createdAt))
      .limit(20);
    return NextResponse.json({ links });
  } catch (error) {
    return serverError(error, 'listing secure links');
  }
}

/** Create a secure link. The URL is returned once and cannot be read back. */
export async function POST(req: Request) {
  try {
    const user = await getUserFromRequest(req);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const gate = requireActivePlan(user);
    if (gate) return gate;

    const body = await req.json().catch(() => ({}));
    const days = LINK_DAY_OPTIONS.includes(body.days) ? body.days : DEFAULT_LINK_DAYS;
    const docs = await shareableDocuments(user, body.documentIds);
    if (!docs) {
      return NextResponse.json({ error: 'You cannot share one or more of these documents.' }, { status: 403 });
    }

    const token = newShareToken();
    const expiresAt = new Date(Date.now() + days * 86_400_000);
    const [share] = await db.insert(documentShares).values({
      tenantId: user.tenantId,
      createdBy: user.id,
      kind: 'link',
      documentIds: docs.map((d) => d.id),
      tokenHash: hashShareToken(token),
      expiresAt,
    }).returning({ id: documentShares.id });

    for (const doc of docs) {
      await writeAudit({
        tenantId: user.tenantId,
        userId: user.id,
        companyId: doc.companyId,
        action: 'documents.share',
        entityType: 'documents',
        entityId: doc.id,
        details: auditSentence('share', {
          kind: 'Document', name: doc.title, note: `secure link valid for ${days} day(s)`,
        }),
        req,
      });
    }

    const base = process.env.APP_URL || new URL(req.url).origin;
    return NextResponse.json({ id: share.id, url: `${base.replace(/\/$/, '')}/s/${token}`, expiresAt });
  } catch (error) {
    return serverError(error, 'creating a secure link');
  }
}
