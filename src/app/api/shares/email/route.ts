import { NextResponse } from 'next/server';
import { and, count, eq, gt } from 'drizzle-orm';
import { db } from '@/lib/db';
import { documentShares } from '@/db/schema';
import { getUserFromRequest } from '@/lib/auth';
import { requireActivePlan } from '@/lib/planGate';
import { writeAudit } from '@/lib/audit';
import { auditSentence } from '@/lib/auditActions';
import { serverError } from '@/lib/routeError';
import { vaultErrorResponse } from '@/lib/vault/vaultErrors';
import { documentFiles, shareableDocuments } from '@/lib/shares/documentShares';
import { maxEmailAttachmentBytes, sendDocumentShareEmail } from '@/lib/mailer';

export const dynamic = 'force-dynamic';

/** Per person per hour, so the app's mailbox cannot be used to bulk-send. */
const HOURLY_LIMIT = 20;
const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

const refuse = (error: string, status: number) => NextResponse.json({ error }, { status });

export async function POST(req: Request) {
  try {
    const user = await getUserFromRequest(req);
    if (!user) return refuse('Unauthorized', 401);
    const gate = requireActivePlan(user);
    if (gate) return gate;

    const body = await req.json().catch(() => ({}));
    const to = String(body.to ?? '').trim();
    const note = String(body.note ?? '').trim().slice(0, 1000);
    if (to.length > 254 || !EMAIL.test(to)) return refuse('Enter one valid email address.', 400);

    const [{ sent }] = await db.select({ sent: count() }).from(documentShares).where(and(
      eq(documentShares.tenantId, user.tenantId),
      eq(documentShares.createdBy, user.id),
      eq(documentShares.kind, 'email'),
      gt(documentShares.createdAt, new Date(Date.now() - 3_600_000)),
    ));
    if (Number(sent) >= HOURLY_LIMIT) {
      return refuse(`You can send ${HOURLY_LIMIT} emails an hour. Please try again later.`, 429);
    }

    const docs = await shareableDocuments(user, body.documentIds);
    if (!docs) return refuse('You cannot share one or more of these documents.', 403);

    const limit = await maxEmailAttachmentBytes();
    if (limit === null) return refuse('Email is not set up. Use a secure link instead.', 503);

    const attachments = [];
    let total = 0;
    for (const doc of docs) {
      for (const file of await documentFiles(user, doc)) {
        const content = await file.open();
        total += content.length;
        if (total > limit) {
          return refuse(
            `Too large to email (limit ${Math.floor(limit / 1_048_576)} MB). Use a secure link instead.`,
            413,
          );
        }
        attachments.push({ filename: file.name, content, contentType: file.mimeType });
      }
    }

    const result = await sendDocumentShareEmail({
      to,
      note,
      senderName: (user as any).name || user.email,
      senderEmail: user.email ?? '',
      titles: docs.map((d) => d.title),
      attachments,
    });
    if (!result.success) return refuse('The email could not be sent. Please try again, or use a secure link.', 502);

    await db.insert(documentShares).values({
      tenantId: user.tenantId,
      createdBy: user.id,
      kind: 'email',
      documentIds: docs.map((d) => d.id),
      recipientEmail: to,
    });
    for (const doc of docs) {
      await writeAudit({
        tenantId: user.tenantId,
        userId: user.id,
        companyId: doc.companyId,
        action: 'documents.share',
        entityType: 'documents',
        entityId: doc.id,
        details: auditSentence('share', { kind: 'Document', name: doc.title, note: `emailed to ${to}` }),
        req,
      });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    const vault = vaultErrorResponse(error);
    if (vault) return vault;
    return serverError(error, 'emailing a document');
  }
}
