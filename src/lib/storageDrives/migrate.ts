import crypto from 'crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { withTenant } from '../db';
import { companies, documents, passwords, storageConnections, tenants, vaultJsonFiles } from '@/db/schema';
import { VaultError } from '../vault/vaultErrors';
import { readJsonStore, rewriteStoreRefs, type VaultCtx } from '../vault/vaultRecords';
import {
  type VaultModule,
  buildDocumentFileName,
  documentAppProperties,
  documentFolderPath,
} from '../vault/vaultNaming';
import { flushTenant } from '../vault/storeCache';
import { makeFileRef, parseFileRef } from './fileRef';
import { resolveStorageForObject, resolveWriteStorage } from './resolve';
import { listRecordRefs } from './storeRefs';
import type { StorageContext, StorageProvider } from './types';

/**
 * Moves a tenant's stored files onto the drive each workspace writes to now.
 *
 * ── THE RULE ───────────────────────────────────────────────────────────────
 * Every object whose reference is not on its workspace's CURRENT drive is
 * copied there. It is the same rule whatever triggered it — Personal switching
 * drive (which carries every company following Personal), a company taking its
 * own drive, a company going back to "same as Personal" — and it is idempotent:
 * run it twice and the second run finds nothing to do.
 *
 * ── WHY IT IS SAFE TO COPY CIPHERTEXT AS-IS ────────────────────────────────
 * What binds an encrypted file is its AAD — tenant, company, category, record
 * and file id — and none of that names a drive, a folder or a file name. So a
 * file is downloaded and uploaded as the opaque bytes it is: nothing is
 * decrypted, no key is touched, and the copy opens exactly as the original did.
 *
 * ── ORDER OF OPERATIONS, PER CATEGORY ──────────────────────────────────────
 *   1. read the store (from whichever drive its pointer names)
 *   2. copy each file that is not on the destination, then DOWNLOAD THE COPY and
 *      compare hashes — a copy that is not byte-identical is never used
 *   3. under the store lock, point the records at the copies and roll the store
 *      file itself to the destination
 *   4. only then update the denormalised ids in Postgres
 * A file keeps opening from the old drive right up to step 3 and from the new
 * one right after it, so there is no moment at which it cannot be opened.
 *
 * Originals are NEVER deleted: they are the user's files on a drive they are
 * leaving, and removing them is not ours to do. If anything fails before step 3
 * the copies are removed again and the category is simply left as it was.
 */

export type TenantRow = typeof tenants.$inferSelect;
export type { Workspace };

export interface MigrationOutcome {
  status: 'done' | 'partial' | 'failed';
  totalStores: number;
  processedStores: number;
  failedStores: number;
  movedFiles: number;
  /** Files that needed copying, known once the scan is over; and files handled so far. */
  totalFiles: number;
  doneFiles: number;
  error: string | null;
  /** Drives (`<companyId|null>:<provider>`) this run read files from — the ones that may now be empty. */
  sourceKeys: string[];
}

export interface MigrationHooks {
  /** Called as counts change, so the caller can persist progress and a heartbeat. */
  onProgress?: (p: {
    totalStores: number; processedStores: number; failedStores: number; movedFiles: number;
    totalFiles: number; doneFiles: number;
  }) => Promise<void> | void;
}

interface Workspace { companyId: string | null; }

const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

/** A file name for the copy: the vault's own scheme, with a safe fallback for ids it rejects. */
function copyFileName(documentId: string, ownerId: string, fileId?: string): string {
  try {
    return buildDocumentFileName({ documentId, ownerId, ...(fileId ? { fileId } : {}) });
  } catch {
    const safe = (fileId ?? 'x').replace(/[^a-zA-Z0-9-]/g, '');
    return `doc-${documentId.toLowerCase()}__f-${safe}__uid-${ownerId.toLowerCase()}.enc`;
  }
}

export async function loadTenant(tenantId: string): Promise<TenantRow> {
  const row = await withTenant(tenantId, (tx) =>
    tx.query.tenants.findFirst({ where: eq(tenants.id, tenantId) }),
  );
  if (!row) throw new Error(`tenant ${tenantId} not found`);
  return row;
}

/** Personal plus each live company. */
export const PERSONAL_SCOPE = 'personal';

/** Narrows a list of workspaces to a run's scope. `null`/`undefined` means all of them. */
export function inScope(workspaces: Workspace[], scope: readonly string[] | null | undefined): Workspace[] {
  if (!scope) return workspaces;
  const wanted = new Set(scope);
  return workspaces.filter((w) => wanted.has(w.companyId ?? PERSONAL_SCOPE));
}

export async function listWorkspaces(tenantId: string): Promise<Workspace[]> {
  const rows = await withTenant(tenantId, (tx) =>
    tx.select({ id: companies.id }).from(companies)
      .where(and(eq(companies.tenantId, tenantId), isNull(companies.deletedAt))),
  );
  return [{ companyId: null }, ...rows.map((r) => ({ companyId: r.id }))];
}

/** Drives this tenant has linked: the original Google grant and every connection row with a grant. */
export async function linkedDrives(tenant: TenantRow) {
  const drives: Array<{ key: string; provider: StorageProvider; companyId: string | null }> = [];
  if (tenant.googleDriveTokens) drives.push({ key: 'null:google_drive', provider: 'google_drive', companyId: null });
  const rows = await withTenant(tenant.id, (tx) =>
    tx.select().from(storageConnections).where(eq(storageConnections.tenantId, tenant.id)),
  );
  for (const r of rows) {
    if (!r.tokens || r.status === 'disconnected') continue;
    drives.push({ key: `${r.companyId}:${r.provider}`, provider: r.provider as StorageProvider, companyId: r.companyId });
  }
  return drives;
}

/** Copies one file to `dest` and proves the copy is identical. Returns its new reference. */
async function copyOne(args: {
  tenantId: string;
  dest: StorageContext;
  folderId: string;
  ref: string;
  recordId: string;
  ownerId: string;
  fileId?: string;
  companyId: string | null;
  categoryKey: { moduleKey: string; documentKey: string };
  sources: Map<string, StorageContext>;
  tenant: TenantRow;
}): Promise<{ ref: string; reused: boolean }> {
  const from = parseFileRef(args.ref);
  const key = from.connectionId ?? '';
  let src = args.sources.get(key);
  if (!src) {
    src = await resolveStorageForObject(args.tenant, from.connectionId);
    args.sources.set(key, src);
  }

  const bytes = await src.backend.download(from.itemId);
  const name = copyFileName(args.recordId, args.ownerId, args.fileId);
  const digest = sha256(bytes);

  // A same-named file already in the destination folder is usually the leftover
  // of an earlier move in the other direction (originals are never deleted).
  // When it is byte-for-byte the same, point at it instead of uploading again.
  // Anything that goes wrong looking is just a reason to upload as usual.
  if (args.dest.backend.findByName) {
    try {
      for (const candidate of await args.dest.backend.findByName(args.folderId, name)) {
        const existing = await args.dest.backend.download(candidate.id);
        if (existing.length === bytes.length && sha256(existing) === digest) {
          await args.dest.backend
            .setMarker(candidate.id, documentAppProperties({
              tenantId: args.tenantId,
              documentId: args.recordId,
              ownerId: args.ownerId,
              categoryKey: args.categoryKey as any,
              companyId: args.companyId,
            }))
            .catch(() => {});
          return { ref: makeFileRef(args.dest.connectionId, candidate.id), reused: true };
        }
      }
    } catch {
      /* fall through to a normal upload */
    }
  }

  const { id } = await args.dest.backend.upload({
    folderId: args.folderId,
    name,
    mimeType: 'application/octet-stream',
    body: bytes,
  });

  try {
    const back = await args.dest.backend.download(id);
    if (back.length !== bytes.length || sha256(back) !== digest) {
      throw new VaultError('VAULT_FILE_MISSING', `copy of ${args.ref} did not match the original`);
    }
  } catch (error) {
    await args.dest.backend.remove(id, { permanent: true }).catch(() => {});
    throw error;
  }

  // Ownership tags are a convenience for orphan sweeps; the database pointers are the authority.
  await args.dest.backend
    .setMarker(id, documentAppProperties({
      tenantId: args.tenantId,
      documentId: args.recordId,
      ownerId: args.ownerId,
      categoryKey: args.categoryKey as any,
      companyId: args.companyId,
    }))
    .catch(() => {});

  return { ref: makeFileRef(args.dest.connectionId, id), reused: false };
}

/** Each foreign ref in a store, with what is needed to name its copy. */
function collectWanted(
  store: any,
  onDest: (ref: string) => boolean,
  actorId: string | null,
): Map<string, { recordId: string; ownerId: string; fileId?: string }> {
  const wanted = new Map<string, { recordId: string; ownerId: string; fileId?: string }>();
  for (const [recordId, record] of Object.entries(store?.records ?? {})) {
    const ownerId = String((record as any)?.userId ?? actorId ?? '');
    for (const r of listRecordRefs(record)) {
      if (onDest(r.ref) || wanted.has(r.ref)) continue;
      wanted.set(r.ref, { recordId, ownerId, ...(r.fileId ? { fileId: r.fileId } : {}) });
    }
  }
  return wanted;
}

/** Moves everything one store references. Returns how many files were copied. */
async function migrateStore(args: {
  tenant: TenantRow;
  tenantId: string;
  actorId: string | null;
  companyId: string | null;
  dest: StorageContext;
  module: VaultModule;
  categoryKey: { moduleKey: string; documentKey: string };
  pointerRef: string;
  sources: Map<string, StorageContext>;
  /** Called after each file is handled, with how many this store has handled so far. */
  onFile?: (handled: number) => Promise<void> | void;
}): Promise<number> {
  const { tenantId, dest, module, categoryKey } = args;
  const ctx: VaultCtx = { tenant: args.tenant, tenantId, companyId: args.companyId, userId: args.actorId };

  const { store } = await readJsonStore(ctx, module, categoryKey as any);
  const onDest = (ref: string) => parseFileRef(ref).connectionId === dest.connectionId;

  // `documents.file_drive_id` holds only a record's primary file.
  const primaryRefs = new Set<string>();
  for (const record of Object.values(store.records ?? {})) {
    const primary = (record as any)?.driveFileId;
    if (typeof primary === 'string' && primary) primaryRefs.add(primary);
  }

  const wanted = collectWanted(store, onDest, args.actorId);

  const storeOnDest = onDest(args.pointerRef);
  if (wanted.size === 0 && storeOnDest) return 0;

  const mapping = new Map<string, string>();
  const made: string[] = []; // refs WE uploaded, for cleanup — never a reused leftover
  const reusedRefs = new Set<string>();
  try {
    if (wanted.size > 0) {
      const folderId = await dest.backend.ensureFolderPath(
        dest.rootFolderId,
        documentFolderPath(categoryKey as any, { companyId: args.companyId }),
      );
      for (const [ref, info] of wanted) {
        const next = await copyOne({
          tenantId, dest, folderId, ref, ...info,
          companyId: args.companyId, categoryKey, sources: args.sources, tenant: args.tenant,
        });
        mapping.set(ref, next.ref);
        if (next.reused) reusedRefs.add(next.ref);
        else made.push(next.ref);
        await args.onFile?.(mapping.size);
      }
    }

    // Point the records at the copies and roll the store file to the destination.
    const { result, replaced } = await rewriteStoreRefs(ctx, module, categoryKey as any, mapping);

    // Copies whose record changed in the meantime are not referenced by anything.
    for (const [old, next] of mapping) {
      if (replaced.has(old) || reusedRefs.has(next)) continue;
      await dest.backend.remove(parseFileRef(next).itemId, { permanent: true }).catch(() => {});
    }

    await withTenant(tenantId, async (tx) => {
      for (const old of replaced) {
        if (!primaryRefs.has(old)) continue;
        await tx.update(documents)
          .set({ fileDriveId: mapping.get(old)!, updatedAt: new Date() })
          .where(and(eq(documents.tenantId, tenantId), eq(documents.fileDriveId, old)));
      }
      // The denormalised store id, for the category's rows.
      if (module === 'passwords') {
        await tx.update(passwords)
          .set({ jsonDriveId: result.jsonDriveId })
          .where(and(
            eq(passwords.tenantId, tenantId),
            args.companyId ? eq(passwords.companyId, args.companyId) : isNull(passwords.companyId),
            eq(passwords.categoryModuleKey, categoryKey.moduleKey),
            eq(passwords.categoryDocumentKey, categoryKey.documentKey),
          ));
      } else {
        await tx.update(documents)
          .set({ jsonDriveId: result.jsonDriveId })
          .where(and(
            eq(documents.tenantId, tenantId),
            args.companyId ? eq(documents.companyId, args.companyId) : isNull(documents.companyId),
            eq(documents.categoryModuleKey, categoryKey.moduleKey),
            eq(documents.categoryDocumentKey, categoryKey.documentKey),
          ));
      }
    });

    return replaced.size;
  } catch (error) {
    // Nothing was committed to the records, or the commit failed: the copies are
    // unreferenced. Removing them leaves the category exactly as it was.
    for (const next of made) {
      await dest.backend.remove(parseFileRef(next).itemId, { permanent: true }).catch(() => {});
    }
    throw error;
  }
}

/**
 * One full pass over a tenant. Never throws for a per-store problem: a store that
 * cannot be moved is counted, its reason kept, and the rest carry on.
 */
export async function migrateTenantFiles(args: {
  tenantId: string;
  actor: { id: string; tenantId: string };
  hooks?: MigrationHooks;
  /** 'personal' and/or company ids to cover; omitted or null means every workspace. */
  scope?: readonly string[] | null;
}): Promise<MigrationOutcome> {
  const { tenantId, hooks } = args;
  const tenant = await loadTenant(tenantId);
  const workspaces = inScope(await listWorkspaces(tenantId), args.scope);

  const out: MigrationOutcome = {
    status: 'done', totalStores: 0, processedStores: 0, failedStores: 0, movedFiles: 0,
    totalFiles: 0, doneFiles: 0, error: null, sourceKeys: [],
  };
  const sourceKeys = new Set<string>();
  const report = async () => hooks?.onProgress?.({
    totalStores: out.totalStores, processedStores: out.processedStores,
    failedStores: out.failedStores, movedFiles: out.movedFiles,
    totalFiles: out.totalFiles, doneFiles: out.doneFiles,
  });

  // Nothing to move when there is only one drive: skip the scan entirely.
  const drives = await linkedDrives(tenant);
  if (drives.length > 1) {
    // Pointers per workspace — the known, countable unit of work.
    const pointers = new Map<string | null, Array<typeof vaultJsonFiles.$inferSelect>>();
    for (const w of workspaces) {
      const rows = await withTenant(tenantId, (tx) =>
        tx.select().from(vaultJsonFiles).where(and(
          eq(vaultJsonFiles.tenantId, tenantId),
          w.companyId ? eq(vaultJsonFiles.companyId, w.companyId) : isNull(vaultJsonFiles.companyId),
        )),
      );
      pointers.set(w.companyId, rows);
      out.totalStores += rows.length;
    }
    await report();

    // Where each workspace writes now, and how many files each store still has
    // elsewhere — so progress can say "12 of 340 files" rather than count
    // folders. A store that cannot be read here is simply counted as 0 and
    // reports its own problem when it is moved.
    const destinations = new Map<string | null, StorageContext | Error>();
    const planned = new Map<string, number>();
    for (const w of workspaces) {
      const rows = pointers.get(w.companyId) ?? [];
      if (rows.length === 0) continue;
      let dest: StorageContext;
      try {
        dest = await resolveWriteStorage(tenant, w.companyId);
        destinations.set(w.companyId, dest);
      } catch (error) {
        destinations.set(w.companyId, error instanceof Error ? error : new Error(String(error)));
        continue;
      }
      const ctx: VaultCtx = { tenant, tenantId, companyId: w.companyId, userId: args.actor.id };
      for (const row of rows) {
        try {
          const { store } = await readJsonStore(
            ctx, row.module as VaultModule,
            { moduleKey: row.categoryModuleKey, documentKey: row.categoryDocumentKey } as any,
          );
          const onDest = (ref: string) => parseFileRef(ref).connectionId === dest.connectionId;
          const count = collectWanted(store, onDest, args.actor.id).size;
          planned.set(row.id, count);
          out.totalFiles += count;
        } catch {
          /* reported when the store itself is moved */
        }
      }
    }
    await report();

    for (const w of workspaces) {
      const rows = pointers.get(w.companyId) ?? [];
      if (rows.length === 0) continue;

      const found = destinations.get(w.companyId);
      if (!found || found instanceof Error) {
        out.failedStores += rows.length;
        out.processedStores += rows.length;
        out.error ??= w.companyId
          ? `A company: ${destinationMessage(found)}`
          : `Personal: ${destinationMessage(found, true)}`;
        await report();
        continue;
      }
      const dest = found;

      const sources = new Map<string, StorageContext>();
      for (const row of rows) {
        const from = parseFileRef(row.driveFileId).connectionId;
        sourceKeys.add(await driveKeyFor(tenantId, from));
        const base = out.doneFiles;
        try {
          out.movedFiles += await migrateStore({
            tenant, tenantId, actorId: args.actor.id, companyId: w.companyId, dest,
            module: row.module as VaultModule,
            categoryKey: { moduleKey: row.categoryModuleKey, documentKey: row.categoryDocumentKey },
            pointerRef: row.driveFileId,
            sources,
            onFile: async (handled) => {
              out.doneFiles = base + handled;
              out.totalFiles = Math.max(out.totalFiles, out.doneFiles);
              await report();
            },
          });
        } catch (error) {
          out.failedStores += 1;
          out.error ??= sourceMessage(error);
          console.error(`[storage-migrate] ${row.module}/${row.categoryDocumentKey} failed:`, error);
        }
        // Whatever happened to this store, its files are accounted for.
        out.doneFiles = Math.max(out.doneFiles, base + (planned.get(row.id) ?? 0));
        out.totalFiles = Math.max(out.totalFiles, out.doneFiles);
        out.processedStores += 1;
        await report();
      }
    }
    flushTenant(tenantId);
  }

  out.sourceKeys = [...sourceKeys];
  out.status = out.failedStores === 0 ? 'done' : out.processedStores - out.failedStores > 0 || out.movedFiles > 0 ? 'partial' : 'failed';
  return out;
}

/** `null:google_drive` style key for the drive a connection id (or the original grant) is. */
async function driveKeyFor(tenantId: string, connectionId: string | null): Promise<string> {
  if (!connectionId) return 'null:google_drive';
  const row = await withTenant(tenantId, (tx) => tx.query.storageConnections.findFirst({
    where: and(eq(storageConnections.id, connectionId), eq(storageConnections.tenantId, tenantId)),
  }));
  return row ? `${row.companyId}:${row.provider}` : `gone:${connectionId}`;
}

function destinationMessage(error: unknown, personal = false): string {
  const code = (error as any)?.code;
  if (code === 'DRIVE_NOT_CONNECTED' && personal) {
    return 'Personal has no connected drive. Connect Google Drive or OneDrive in Personal settings, then retry.';
  }
  if (code === 'DRIVE_NOT_CONNECTED') return 'the drive you switched to is not connected or is paused. Resume or reconnect it, then retry.';
  return 'could not reach the drive you switched to. Please retry.';
}

function sourceMessage(error: unknown): string {
  const code = (error as any)?.code;
  if (code === 'DRIVE_NOT_CONNECTED') {
    return 'the sign-in your files were saved with is missing, so they cannot be read to copy. Connect that Google Drive or OneDrive again with the same account (for Google Drive, under Personal settings), then retry. Your files are still in that drive.';
  }
  if (code === 'VAULT_FILE_MISSING') return 'some files were missing from the previous drive and could not be moved.';
  if (code === 'VAULT_LOCKED') return 'some records were busy being edited. Retry in a moment.';
  return 'some files could not be moved. Please retry.';
}

