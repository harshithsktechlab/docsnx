import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { withTenant } from '../db';
import { documents, passwords, storageConnections, tenants, vaultJsonFiles } from '@/db/schema';
import { ACTIONS, auditSentence, writeAudit } from '../audit';
import { serializeDriveTokens } from '../googleDrive';
import { toVaultError } from '../vault/vaultErrors';
import { flushTenant } from '../vault/storeCache';
import { readJsonStore, rewriteStoreRefs, type VaultCtx } from '../vault/vaultRecords';
import type { VaultModule } from '../vault/vaultNaming';
import { hasDeletingCleanup } from './cleanup';
import { findReplacedConnections } from './connections';
import { makeFileRef, parseFileRef } from './fileRef';
import { loadTenant } from './migrate';
import { ensureMigration, hasActiveMigration } from './migrationJob';
import { resolveStorageForObject } from './resolve';
import { listRecordRefs } from './storeRefs';

/**
 * "Switch account" for PERSONAL Google Drive.
 *
 * ── WHY THIS ONE IS DIFFERENT ──────────────────────────────────────────────
 * Every other drive is a row in `storage_connections`, so a second account can
 * sit beside the first (connections.ts `replaceConnection`). Personal's original
 * Google grant is not: it lives in the `tenants` columns that every Google-only
 * tool reads, and a PLAIN file id means "whatever account that grant is". Put a
 * new account there and every plain id silently starts naming the new account,
 * where those files do not exist.
 *
 * So the old account is PARKED first, then the new one takes the slot:
 *
 *   1. the old grant is copied into a connection row marked replaced
 *   2. every reference inside the encrypted stores is renamed plain → `c:<row>:…`
 *      (both names open the same file while the old grant is still in the slot)
 *   3. in ONE transaction: the new grant takes the tenant slot and every plain id
 *      in Postgres (documents, passwords, store pointers) is renamed the same way
 *   4. anything written to the old account between 2 and 3 is still plain; the
 *      only plain refs left are those, plus files the new account really owns, so
 *      each is checked against the new account and renamed if it is not there
 *   5. the ordinary move then copies the files from the parked row to the slot,
 *      and the parked account is unlinked afterwards, like any other old drive
 *
 * Everything before step 3 leaves the old account fully working, so a failure
 * there changes nothing the user can see.
 */

type Initiator = { id: string; tenantId: string; role: string };

export type LegacySwitchResult =
  /** The old account was parked, the new one is in the slot and the files are being moved. */
  | 'switched'
  /** The account that signed in is the one already connected: nothing to switch. */
  | 'same_account'
  /** A move or a delete is running: nothing was changed, try again when it ends. */
  | 'busy'
  /** There was no Personal Google grant to switch from: an ordinary connect. */
  | 'none';

const sameAccount = (a: string | null | undefined, b: string | null | undefined) =>
  Boolean(a && b) && a!.trim().toLowerCase() === b!.trim().toLowerCase();

const KEYS = (row: typeof vaultJsonFiles.$inferSelect) =>
  ({ moduleKey: row.categoryModuleKey, documentKey: row.categoryDocumentKey } as any);

/** Renames every PLAIN ref in the stores to the parked row's name. `only` limits it to refs the check approves. */
async function renameStoreRefs(
  tenant: Awaited<ReturnType<typeof loadTenant>>,
  actorId: string,
  parkedId: string,
  only?: (itemId: string) => Promise<boolean>,
): Promise<void> {
  const rows = await withTenant(tenant.id, (tx) =>
    tx.select().from(vaultJsonFiles).where(eq(vaultJsonFiles.tenantId, tenant.id)),
  );
  for (const row of rows) {
    const ctx: VaultCtx = { tenant, tenantId: tenant.id, companyId: row.companyId, userId: actorId };
    const { store } = await readJsonStore(ctx, row.module as VaultModule, KEYS(row));
    const mapping = new Map<string, string>();
    for (const record of Object.values(store?.records ?? {})) {
      for (const r of listRecordRefs(record)) {
        const { connectionId, itemId } = parseFileRef(r.ref);
        if (connectionId !== null || mapping.has(r.ref)) continue;
        if (only && !(await only(itemId))) continue;
        mapping.set(r.ref, makeFileRef(parkedId, itemId));
      }
    }
    if (mapping.size > 0) await rewriteStoreRefs(ctx, row.module as VaultModule, KEYS(row), mapping);
  }
}

export async function switchPersonalGoogleAccount(args: {
  req: Request;
  initiator: Initiator;
  tokens: any;
  accountEmail: string | null;
}): Promise<LegacySwitchResult> {
  const { req, initiator, tokens, accountEmail } = args;
  const tenantId = initiator.tenantId;

  const tenant = await loadTenant(tenantId);
  if (!tenant.googleDriveTokens) return 'none';
  if (sameAccount(tenant.googleAccountEmail, accountEmail)) return 'same_account';
  if ((await hasActiveMigration(tenantId)) || (await hasDeletingCleanup(tenantId))) return 'busy';

  // 1. Park the old account. Reused if an earlier attempt got this far and stopped.
  const earlier = (await findReplacedConnections(tenantId, null, 'google_drive'))
    .find((r) => (r.accountEmail ?? '') === (tenant.googleAccountEmail ?? ''));
  const parked = earlier ?? (await withTenant(tenantId, (tx) =>
    tx.insert(storageConnections).values({
      tenantId,
      companyId: null,
      provider: 'google_drive',
      tokens: tenant.googleDriveTokens as string,
      accountEmail: tenant.googleAccountEmail ?? null,
      rootFolderId: tenant.googleDriveFolderId ?? null,
      enabled: false,
      replacedAt: new Date(),
    }).returning(),
  ))[0] as typeof storageConnections.$inferSelect;

  // 2. Rename inside the stores. Both names still open the same files.
  await renameStoreRefs(tenant, initiator.id, parked.id);

  // 3. The swap, with the Postgres renames, in one transaction.
  const prefix = `c:${parked.id}:`;
  const notParked = (col: any) => sql`${col} NOT LIKE 'c:%'`;
  await withTenant(tenantId, async (tx) => {
    await tx.update(documents)
      .set({ fileDriveId: sql`${prefix} || ${documents.fileDriveId}` })
      .where(and(eq(documents.tenantId, tenantId), isNotNull(documents.fileDriveId), notParked(documents.fileDriveId)));
    await tx.update(documents)
      .set({ jsonDriveId: sql`${prefix} || ${documents.jsonDriveId}` })
      .where(and(eq(documents.tenantId, tenantId), isNotNull(documents.jsonDriveId), notParked(documents.jsonDriveId)));
    await tx.update(passwords)
      .set({ jsonDriveId: sql`${prefix} || ${passwords.jsonDriveId}` })
      .where(and(eq(passwords.tenantId, tenantId), isNotNull(passwords.jsonDriveId), notParked(passwords.jsonDriveId)));
    await tx.update(vaultJsonFiles)
      .set({ driveFileId: sql`${prefix} || ${vaultJsonFiles.driveFileId}` })
      .where(and(eq(vaultJsonFiles.tenantId, tenantId), notParked(vaultJsonFiles.driveFileId)));

    await tx.update(tenants)
      .set({
        googleDriveTokens: serializeDriveTokens(tokens), // encrypted at rest
        googleDriveEnabled: true,
        googleAccountEmail: accountEmail,
        // The old folder and file ids mean nothing on the new account.
        googleDriveFolderId: null,
        googleDriveFileIds: null,
        driveUsageBytes: null,
        driveLimitBytes: null,
        driveQuotaCheckedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(tenants.id, tenantId));

    await writeAudit({
      tenantId,
      userId: initiator.id,
      action: ACTIONS.google_drive.connect,
      details: auditSentence('connect', {
        kind: 'Google Drive',
        name: accountEmail || 'an unnamed Google account',
        note: `switched from ${parked.accountEmail || 'the previous account'}; files are being moved to it`,
      }),
      req,
      entityType: 'tenants',
      entityId: tenantId,
    }, tx);
  });
  flushTenant(tenantId);

  // 4. Whatever is still plain was written after step 2 — to the old account or the new one.
  try {
    const fresh = await loadTenant(tenantId);
    const slot = await resolveStorageForObject(fresh, null);
    const missingFromNew = async (itemId: string) => {
      try {
        await slot.backend.download(itemId);
        return false;
      } catch (error) {
        return toVaultError(error, 'check a file on the new account').code === 'VAULT_FILE_MISSING';
      }
    };
    await renameStoreRefs(fresh, initiator.id, parked.id, missingFromNew);
    await renamePlainColumns(tenantId, prefix, missingFromNew);
    flushTenant(tenantId);
  } catch (error) {
    // The move below still runs. A straggler that could not be checked is left plain,
    // which only matters for something saved during these few seconds.
    console.error('[storage-switch] could not check the files saved during the switch:', error);
  }

  // 5. The ordinary move: everything not on the slot's account is copied to it.
  await ensureMigration({ tenantId, actor: initiator, req, newSwitch: true });
  return 'switched';
}

/** Step 4 for the Postgres columns: a plain id that is not on the new account belongs to the old one. */
async function renamePlainColumns(
  tenantId: string,
  prefix: string,
  missingFromNew: (itemId: string) => Promise<boolean>,
): Promise<void> {
  const plain = (col: any) => and(isNotNull(col), sql`${col} NOT LIKE 'c:%'`);
  const { docs, pwds, pointers } = await withTenant(tenantId, async (tx) => ({
    docs: await tx.select({ id: documents.id, file: documents.fileDriveId, json: documents.jsonDriveId })
      .from(documents)
      .where(and(eq(documents.tenantId, tenantId), sql`(${plain(documents.fileDriveId)} OR ${plain(documents.jsonDriveId)})`)),
    pwds: await tx.select({ id: passwords.id, json: passwords.jsonDriveId })
      .from(passwords).where(and(eq(passwords.tenantId, tenantId), plain(passwords.jsonDriveId))),
    pointers: await tx.select({ id: vaultJsonFiles.id, ref: vaultJsonFiles.driveFileId })
      .from(vaultJsonFiles).where(and(eq(vaultJsonFiles.tenantId, tenantId), notLike(vaultJsonFiles.driveFileId))),
  }));
  const isPlain = (ref: string | null) => Boolean(ref) && parseFileRef(ref!).connectionId === null;

  for (const d of docs) {
    const set: Record<string, string> = {};
    if (isPlain(d.file) && await missingFromNew(d.file!)) set.fileDriveId = prefix + d.file;
    if (isPlain(d.json) && await missingFromNew(d.json!)) set.jsonDriveId = prefix + d.json;
    if (Object.keys(set).length) {
      await withTenant(tenantId, (tx) =>
        tx.update(documents).set(set).where(and(eq(documents.id, d.id), eq(documents.tenantId, tenantId))));
    }
  }
  for (const p of pwds) {
    if (isPlain(p.json) && await missingFromNew(p.json!)) {
      await withTenant(tenantId, (tx) =>
        tx.update(passwords).set({ jsonDriveId: prefix + p.json }).where(and(eq(passwords.id, p.id), eq(passwords.tenantId, tenantId))));
    }
  }
  for (const v of pointers) {
    if (isPlain(v.ref) && await missingFromNew(v.ref)) {
      await withTenant(tenantId, (tx) =>
        tx.update(vaultJsonFiles).set({ driveFileId: prefix + v.ref }).where(and(eq(vaultJsonFiles.id, v.id), eq(vaultJsonFiles.tenantId, tenantId))));
    }
  }
}

const notLike = (col: any) => sql`${col} NOT LIKE 'c:%'`;
