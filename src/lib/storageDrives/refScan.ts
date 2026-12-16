import { eq } from 'drizzle-orm';
import { withTenant } from '../db';
import { documents, passwords, tenants, vaultJsonFiles } from '@/db/schema';
import { readJsonStore, type VaultCtx } from '../vault/vaultRecords';
import type { VaultModule } from '../vault/vaultNaming';
import { parseFileRef } from './fileRef';
import { listRecordRefs } from './storeRefs';

/**
 * How many files the records still keep on one drive (`null` = the tenant's own
 * Google grant).
 *
 * The database only names each record's MAIN file and each store file, so pages
 * and photos left behind by a partial move are visible only inside the stores.
 * `unreadable` stores could be holding anything, and the caller treats them so.
 */
export async function countFileRefsOn(
  tenantId: string,
  connectionId: string | null,
  actorId: string,
): Promise<{ files: number; unreadable: number }> {
  const { tenant, rows } = await withTenant(tenantId, async (tx) => ({
    tenant: await tx.query.tenants.findFirst({ where: eq(tenants.id, tenantId) }),
    rows: await tx.select().from(vaultJsonFiles).where(eq(vaultJsonFiles.tenantId, tenantId)),
  }));
  if (!tenant) throw new Error(`tenant ${tenantId} not found`);

  let files = 0;
  let unreadable = 0;
  for (const row of rows) {
    const ctx: VaultCtx = { tenant, tenantId, companyId: row.companyId, userId: actorId };
    try {
      const { store } = await readJsonStore(
        ctx, row.module as VaultModule,
        { moduleKey: row.categoryModuleKey, documentKey: row.categoryDocumentKey } as any,
      );
      for (const record of Object.values(store?.records ?? {})) {
        files += listRecordRefs(record).filter((r) => parseFileRef(r.ref).connectionId === connectionId).length;
      }
    } catch {
      unreadable += 1;
    }
  }
  return { files, unreadable };
}

/**
 * Every drive object the tenant's records still point at, as bare item ids
 * (the drive is deliberately dropped).
 *
 * Deleting an old drive's leftovers must never touch a file a record uses. The
 * same account can sit behind two workspaces, and a switch back reuses a file
 * already there, so an old reference and a live one can name the SAME object —
 * comparing item ids, whatever drive they say, is what keeps those safe.
 *
 * `unreadable` stores could be holding anything, so the caller refuses to
 * delete while any exist.
 */
export async function collectLiveItemIds(
  tenantId: string,
  actorId: string,
): Promise<{ ids: Set<string>; unreadable: number }> {
  const ids = new Set<string>();
  const add = (ref: string | null | undefined) => {
    if (ref) ids.add(parseFileRef(ref).itemId);
  };

  const { tenant, rows, docRows, passwordRows } = await withTenant(tenantId, async (tx) => ({
    tenant: await tx.query.tenants.findFirst({ where: eq(tenants.id, tenantId) }),
    rows: await tx.select().from(vaultJsonFiles).where(eq(vaultJsonFiles.tenantId, tenantId)),
    docRows: await tx
      .select({ file: documents.fileDriveId, json: documents.jsonDriveId })
      .from(documents).where(eq(documents.tenantId, tenantId)),
    passwordRows: await tx
      .select({ json: passwords.jsonDriveId })
      .from(passwords).where(eq(passwords.tenantId, tenantId)),
  }));
  if (!tenant) throw new Error(`tenant ${tenantId} not found`);

  for (const d of docRows) { add(d.file); add(d.json); }
  for (const p of passwordRows) add(p.json);

  let unreadable = 0;
  for (const row of rows) {
    add(row.driveFileId);
    const ctx: VaultCtx = { tenant, tenantId, companyId: row.companyId, userId: actorId };
    try {
      const { store } = await readJsonStore(
        ctx, row.module as VaultModule,
        { moduleKey: row.categoryModuleKey, documentKey: row.categoryDocumentKey } as any,
      );
      for (const record of Object.values(store?.records ?? {})) {
        for (const r of listRecordRefs(record)) add(r.ref);
      }
    } catch {
      unreadable += 1;
    }
  }
  return { ids, unreadable };
}
