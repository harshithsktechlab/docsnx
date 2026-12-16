import { and, eq, isNotNull, ne } from 'drizzle-orm';
import { withTenant } from '../db';
import { emailConnections, storageConnections, tenants } from '@/db/schema';
import { ACTIONS, auditSentence, writeAudit } from '../audit';
import { revokeDriveTokens } from '../googleDrive';
import { hasOpenCleanup, markCleanupUnavailable } from './cleanup';
import { flushTenant } from '../vault/storeCache';
import {
  activateProvider,
  driveKeyOfRow,
  findConnection,
  getConnectionById,
  followPersonal,
  getWriteTarget,
} from './connections';
import { countFileRefsOn } from './refScan';
import { countHeldBy } from './status';
import { STORAGE_PROVIDER_LABEL, type StorageProvider } from './types';

/**
 * The admin's controls over a workspace's drives. Each returns a result the route
 * maps to a status code; none throws for an expected refusal.
 */

type Actor = { id: string; tenantId: string };
type TenantFacts = {
  id: string;
  googleDriveEnabled?: boolean | null;
  googleDriveTokens?: unknown;
};

export type ManageResult =
  | { ok: true; revoked?: boolean; left?: { provider: StorageProvider; companyId: string | null } }
  | { ok: false; code: 'NOT_CONNECTED' | 'HAS_FILES' | 'NOT_FOUND'; message: string; holds?: { documents: number; stores: number } };

const label = STORAGE_PROVIDER_LABEL;

/** A drive is connected when a grant is stored for it. */
async function isConnected(
  tenant: TenantFacts,
  companyId: string | null,
  provider: StorageProvider,
): Promise<boolean> {
  if (!companyId && provider === 'google_drive') return Boolean(tenant.googleDriveTokens);
  const row = await findConnection(tenant.id, companyId, provider);
  return Boolean(row?.tokens) && row?.status !== 'disconnected';
}

/** Make an ALREADY CONNECTED drive the one this workspace writes to. */
export async function activateDrive(
  actor: Actor,
  tenant: TenantFacts,
  companyId: string | null,
  provider: StorageProvider,
  req: Request,
): Promise<ManageResult> {
  if (!(await isConnected(tenant, companyId, provider))) {
    return { ok: false, code: 'NOT_CONNECTED', message: `${label[provider]} is not connected for this workspace. Connect it first.` };
  }
  const before = await getWriteTarget(tenant.id, companyId);
  await activateProvider(tenant.id, companyId, provider);
  // Stores read through the cache are keyed by drive-agnostic revision; a switch
  // must not serve one from before it.
  flushTenant(tenant.id);

  await withTenant(tenant.id, async (tx) => {
    await writeAudit({
      tenantId: tenant.id,
      userId: actor.id,
      companyId,
      action: ACTIONS.storage.provider_switched,
      details: auditSentence('switch', {
        kind: 'storage drive',
        name: label[provider],
        note: `files are being moved here from ${label[before.provider]}`,
      }),
      req,
      entityType: 'tenants',
      entityId: tenant.id,
    }, tx);
  });

  // What the switch left behind, so the caller can move its files and unlink it.
  const changed = before.provider !== provider || before.scopeCompanyId !== companyId;
  return changed ? { ok: true, left: { provider: before.provider, companyId: before.scopeCompanyId } } : { ok: true };
}

/** A company goes back to using whatever Personal uses. */
export async function followPersonalDrive(
  actor: Actor,
  tenantId: string,
  companyId: string,
  req: Request,
): Promise<ManageResult> {
  const before = await getWriteTarget(tenantId, companyId);
  await followPersonal(tenantId, companyId);
  flushTenant(tenantId);
  await withTenant(tenantId, async (tx) => {
    await writeAudit({
      tenantId,
      userId: actor.id,
      companyId,
      action: ACTIONS.storage.company_source_changed,
      details: auditSentence('switch', {
        kind: 'storage drive',
        name: 'Same as Personal',
        note: 'files are being moved to the drive Personal uses',
      }),
      req,
      entityType: 'companies',
      entityId: companyId,
    }, tx);
  });
  return before.scopeCompanyId === companyId
    ? { ok: true, left: { provider: before.provider, companyId } }
    : { ok: true };
}

/** Pause or resume writing to a drive. The stored grant is kept either way. */
export async function setDriveEnabled(
  tenant: TenantFacts,
  companyId: string | null,
  provider: StorageProvider,
  enabled: boolean,
): Promise<ManageResult> {
  if (!companyId && provider === 'google_drive') {
    if (enabled && !tenant.googleDriveTokens) {
      return { ok: false, code: 'NOT_CONNECTED', message: 'Google Drive is not connected. Connect it before enabling it.' };
    }
    await withTenant(tenant.id, async (tx) => {
      await tx.update(tenants).set({ googleDriveEnabled: enabled, updatedAt: new Date() }).where(eq(tenants.id, tenant.id));
    });
    return { ok: true };
  }

  const row = await findConnection(tenant.id, companyId, provider);
  if (!row?.tokens) {
    return { ok: false, code: 'NOT_CONNECTED', message: `${label[provider]} is not connected for this workspace.` };
  }
  await withTenant(tenant.id, async (tx) => {
    await tx
      .update(storageConnections)
      .set({ enabled, updatedAt: new Date() })
      .where(and(eq(storageConnections.id, row.id), eq(storageConnections.tenantId, tenant.id)));
  });
  return { ok: true };
}

async function gmailMailboxes(tenantId: string): Promise<Array<{ email: string | null }>> {
  return withTenant(tenantId, (tx) =>
    tx.select({ email: emailConnections.accountEmail }).from(emailConnections).where(and(
      eq(emailConnections.tenantId, tenantId),
      eq(emailConnections.provider, 'gmail'),
    )),
  );
}

/**
 * For disconnecting a Gmail mailbox (its row already deleted): is that Google
 * account still behind a drive or another mailbox here?
 */
export async function gmailAccountStillInUse(tenantId: string, accountEmail: string): Promise<boolean> {
  const [tenant] = await withTenant(tenantId, (tx) =>
    tx.select({ tokens: tenants.googleDriveTokens, email: tenants.googleAccountEmail })
      .from(tenants).where(eq(tenants.id, tenantId)),
  );
  return sharesGoogleAccount(
    { id: tenantId, googleDriveTokens: tenant?.tokens, googleAccountEmail: tenant?.email },
    { legacy: false, connectionId: null, accountEmail },
  );
}

/**
 * Whether another stored Google grant could belong to the SAME Google account as
 * the one being disconnected.
 *
 * Revoking at Google withdraws the app's permission for the whole account, not
 * for one stored token — so revoking the grant of one workspace also kills the
 * grant another workspace holds on that account, and its files stop opening
 * until someone signs in again. When the accounts match, or either email is
 * unknown (so we cannot tell), the revoke is skipped: the stored grant is still
 * wiped here, and the user can remove the app in their Google account if they
 * want it gone there too.
 */
export async function sharesGoogleAccount(
  tenant: { id: string; googleDriveTokens?: unknown; googleAccountEmail?: string | null },
  disconnecting: { legacy: boolean; connectionId: string | null; accountEmail: string | null },
): Promise<boolean> {
  const others: Array<string | null> = [];
  if (!disconnecting.legacy && tenant.googleDriveTokens) others.push(tenant.googleAccountEmail ?? null);
  const rows = await withTenant(tenant.id, (tx) =>
    tx.select({ email: storageConnections.accountEmail }).from(storageConnections).where(and(
      eq(storageConnections.tenantId, tenant.id),
      eq(storageConnections.provider, 'google_drive'),
      isNotNull(storageConnections.tokens),
      disconnecting.connectionId ? ne(storageConnections.id, disconnecting.connectionId) : undefined,
    )),
  );
  for (const r of rows) others.push(r.email ?? null);
  // A connected Gmail mailbox stands on the same Google approval.
  for (const r of await gmailMailboxes(tenant.id)) others.push(r.email ?? null);
  if (others.length === 0) return false;

  const mine = disconnecting.accountEmail?.trim().toLowerCase() || null;
  return others.some((email) => {
    const theirs = email?.trim().toLowerCase() || null;
    return !mine || !theirs || mine === theirs;
  });
}

/**
 * Disconnects a drive: revokes at the provider where one can be, and wipes the
 * stored grant.
 *
 * ── A DRIVE THAT STILL HOLDS FILES ─────────────────────────────────────────
 * Its files stay in the user's own drive, but without the grant DocsNX cannot
 * open them, and the user must know that before it happens. So without
 * `confirm` this refuses with the counts. With it, the row is KEPT (grant
 * wiped, status `disconnected`) so the pointers to its files still name a drive
 * and the reconnect message can say which — deleting the row would turn them
 * into dangling references.
 */
export async function disconnectDrive(
  actor: Actor,
  tenant: TenantFacts & { googleAccountEmail?: string | null },
  companyId: string | null,
  provider: StorageProvider,
  confirm: boolean,
  req: Request,
  /** An account the admin switched away from has a row of its own; address it by id. */
  opts?: { connectionId?: string },
): Promise<ManageResult> {
  const byId = Boolean(opts?.connectionId);
  const legacy = !byId && !companyId && provider === 'google_drive';
  const row = legacy
    ? null
    : byId
      ? await getConnectionById(tenant.id, opts!.connectionId!)
      : await findConnection(tenant.id, companyId, provider);

  if (legacy ? !tenant.googleDriveTokens : !row) {
    return { ok: false, code: 'NOT_FOUND', message: `${label[provider]} is not connected.` };
  }

  const holds = await countHeldBy(tenant.id, legacy ? null : row!.id);
  // The counts above miss pages and photos that a partial move left behind.
  const refs = holds.documents + holds.stores > 0
    ? { files: 0, unreadable: 0 }
    : await countFileRefsOn(tenant.id, legacy ? null : row!.id, actor.id);
  const holdsAnything = holds.documents + holds.stores + refs.files + refs.unreadable > 0;
  if (holdsAnything && !confirm) {
    const on = `on this ${label[provider]}`;
    return {
      ok: false,
      code: 'HAS_FILES',
      holds,
      message: holds.documents + holds.stores > 0
        ? `${holds.documents} document(s) and ${holds.stores} record store(s) are ${on}. They will stop opening in DocsNX until it is reconnected.`
        : refs.files > 0
          ? `${refs.files} file(s) of your records are still ${on}. They will stop opening in DocsNX until it is reconnected.`
          : `DocsNX could not check whether files are still ${on}. Any that are will stop opening until it is reconnected.`,
    };
  }

  // Files a move left on this drive that the admin can still choose to delete: they can
  // only be deleted while it is connected, so say so before it goes.
  const sourceKey = legacy ? 'null:google_drive' : driveKeyOfRow(row!);
  if (!confirm && await hasOpenCleanup(tenant.id, sourceKey)) {
    return {
      ok: false,
      code: 'HAS_FILES',
      holds,
      message: `The copies of your files that were left in this ${label[provider]} when you switched drives can still be deleted from DocsNX. After disconnecting you will have to delete them in ${label[provider]} yourself.`,
    };
  }

  const rawTokens = legacy ? tenant.googleDriveTokens : row!.tokens;
  const keepGoogleGrant = provider === 'google_drive' && Boolean(rawTokens)
    && await sharesGoogleAccount(tenant, {
      legacy,
      connectionId: legacy ? null : row!.id,
      accountEmail: legacy ? tenant.googleAccountEmail ?? null : row!.accountEmail ?? null,
    });
  const revoked = provider === 'google_drive' && rawTokens && !keepGoogleGrant
    ? await revokeDriveTokens(rawTokens)
    : false;

  // The decrypted stores were opened under a grant that is being withdrawn.
  flushTenant(tenant.id);

  await withTenant(tenant.id, async (tx) => {
    if (legacy) {
      await tx
        .update(tenants)
        .set({
          googleDriveEnabled: false,
          googleDriveTokens: null,
          googleDriveFolderId: null,
          googleDriveFileIds: null,
          googleAccountEmail: null,
          driveUsageBytes: null,
          driveLimitBytes: null,
          driveQuotaCheckedAt: null,
          updatedAt: new Date(),
        })
        .where(eq(tenants.id, tenant.id));
    } else if (holdsAnything) {
      await tx
        .update(storageConnections)
        .set({
          tokens: null,
          enabled: false,
          status: 'disconnected',
          rootFolderId: null,
          usageBytes: null,
          limitBytes: null,
          quotaCheckedAt: null,
          updatedAt: new Date(),
        })
        .where(and(eq(storageConnections.id, row!.id), eq(storageConnections.tenantId, tenant.id)));
    } else {
      await tx
        .delete(storageConnections)
        .where(and(eq(storageConnections.id, row!.id), eq(storageConnections.tenantId, tenant.id)));
    }

    await writeAudit({
      tenantId: tenant.id,
      userId: actor.id,
      companyId,
      action: provider === 'onedrive' ? ACTIONS.onedrive.disconnect : ACTIONS.google_drive.disconnect,
      details: auditSentence('disconnect', {
        kind: label[provider],
        note: provider === 'onedrive'
          ? 'Microsoft has no revoke call, so the access was removed here only'
          : keepGoogleGrant
            ? 'it was not revoked at Google because another workspace uses the same Google account'
            : revoked ? 'the access was also revoked at Google' : 'the access could not be revoked at Google',
      }),
      req,
      entityType: legacy ? 'tenants' : 'storage_connections',
      entityId: legacy ? tenant.id : row!.id,
    }, tx);
  });

  await markCleanupUnavailable(tenant.id, sourceKey, `${label[provider]} was disconnected, so DocsNX can no longer delete from it.`)
    .catch((error) => console.error('[storage-cleanup] could not close the cleanup:', error));

  return { ok: true, revoked };
}
