import { createHash, randomBytes } from 'crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@/lib/db';
import { documents, documentShares } from '@/db/schema';
import { hasCompanyAccess, loadAuthUser } from '@/lib/auth';
import { canReachRecord } from '@/lib/records/handler';
import { visibleDocument } from '@/lib/records/documentVisibility';
import { requireActivePlan } from '@/lib/planGate';
import { openDocumentFile } from '@/lib/vault/vaultFiles';
import { readRecord } from '@/lib/vault/vaultRecords';
import { extensionForMime } from '@/lib/records/uploadTypes';
import { MAX_SHARE_DOCUMENTS } from './limits';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function newShareToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashShareToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * The documents behind `ids`, if this user may SHARE every one of them.
 * All or nothing: null when any is missing, unreadable or not shareable.
 */
export async function shareableDocuments(user: any, ids: unknown) {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_SHARE_DOCUMENTS) return null;
  if (!ids.every((id) => typeof id === 'string' && UUID.test(id))) return null;
  const unique = [...new Set(ids as string[])];

  const rows = await db.query.documents.findMany({
    where: and(inArray(documents.id, unique), eq(documents.tenantId, user.tenantId), visibleDocument()),
    columns: {
      id: true, title: true, fileName: true, mimeType: true, companyId: true,
      categoryModuleKey: true, categoryDocumentKey: true, fileDriveId: true,
    },
  });
  if (rows.length !== unique.length) return null;

  for (const row of rows) {
    if (!row.fileDriveId || !row.categoryModuleKey || !row.categoryDocumentKey) return null;
    if (!(await canReachRecord(user, 'documents', row, 'view'))) return null;
    if (!(await canReachRecord(user, 'documents', row, 'share'))) return null;
    if (row.companyId && !(await hasCompanyAccess(user, row.companyId))) return null;
  }
  return unique.map((id) => rows.find((r) => r.id === id)!);
}

type ShareableDocument = NonNullable<Awaited<ReturnType<typeof shareableDocuments>>>[number];

/** Where each stored page of a document lives. A PDF kept whole is one page. */
async function storedPages(user: any, doc: ShareableDocument): Promise<any[]> {
  const categoryKey = { moduleKey: doc.categoryModuleKey!, documentKey: doc.categoryDocumentKey! };
  const stored = await readRecord<any>(
    {
      tenant: { ...user.tenant, id: user.tenantId },
      tenantId: user.tenantId,
      userId: user.id,
      companyId: doc.companyId,
    } as any,
    doc.categoryModuleKey as any,
    categoryKey,
    doc.id,
  );
  return stored?.pages ?? [];
}

function fileName(doc: ShareableDocument, mimeType: string, page: number, pages: number): string {
  const raw = String(doc.fileName || doc.title || 'document').split(/[\\/]/).pop() || 'document';
  const name = raw.replace(/[\x00-\x1f<>:"|?*\\]/g, '_').replace(/^\.+/, '').trim() || 'document';
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  // The served type wins: a split PDF is JPEG pages under a `.pdf` name.
  const ext = extensionForMime(mimeType) || (dot > 0 ? name.slice(dot) : '');
  return `${stem}${pages > 1 ? `-page-${page}` : ''}${ext}`;
}

export interface SharedFileEntry {
  name: string;
  mimeType: string;
  /** Decrypts this one file. */
  open(): Promise<Buffer>;
}

/** The files that make up a document, decrypted only when `open` is called. */
export async function documentFiles(user: any, doc: ShareableDocument): Promise<SharedFileEntry[]> {
  const pages = await storedPages(user, doc);
  const sorted = [...pages].sort((a, b) => a.page - b.page);
  const sources = sorted.length > 0 ? sorted : [null];

  return sources.map((page, i) => {
    const mimeType = page?.mimeType || doc.mimeType || 'application/octet-stream';
    return {
      name: fileName(doc, mimeType, i + 1, sources.length),
      mimeType,
      open: () => openDocumentFile({
        tenant: { ...user.tenant, id: user.tenantId },
        documentId: doc.id,
        companyId: doc.companyId,
        categoryKey: { moduleKey: doc.categoryModuleKey!, documentKey: doc.categoryDocumentKey! },
        driveFileId: i === 0 ? doc.fileDriveId! : page.driveFileId,
        fileId: page?.fileId ?? null,
      }),
    };
  });
}

/**
 * What a link holder may see, or null.
 *
 * Re-checked on every open against the person who made the link: revoking it,
 * its expiry, their access ending, or the document being deleted all close it.
 */
export async function openShareLink(token: string) {
  if (!TOKEN.test(token)) return null;
  const share = await db.query.documentShares.findFirst({
    where: and(eq(documentShares.tokenHash, hashShareToken(token)), eq(documentShares.kind, 'link')),
  });
  if (!share || share.revokedAt || !share.expiresAt || share.expiresAt.getTime() <= Date.now()) return null;

  const user = await loadAuthUser(share.createdBy);
  if (!user || user.tenantId !== share.tenantId || requireActivePlan(user)) return null;

  const docs = await shareableDocuments(user, share.documentIds);
  if (!docs) return null;
  return { share, user, docs };
}
