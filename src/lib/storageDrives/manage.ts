import { and, eq } from 'drizzle-orm';
import { withTenant } from '../db';
import { storageConnections, tenants } from '@/db/schema';
import { ACTIONS, auditSentence, writeAudit } from '../audit';
import { revokeDriveTokens } from '../googleDrive';
import { flushTenant } from '../vault/storeCache';
import {
  activateProvider,
  findConnection,
  followPersonal,
  getWriteTarget,
} from './connections';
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
  | { ok: true; revoked?: boolean }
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
export async function useDrive(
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
        note: `new files now go here instead of ${label[before.provider]}; files already stored stay where they are`,
      }),
      req,
      entityType: 'tenants',
      entityId: tenant.id,
    }, tx);
  });
  return { ok: true };
}

/** A company goes back to using whatever Personal uses. */
export async function useSameAsPersonal(
  actor: Actor,
  tenantId: string,
  companyId: string,
  req: Request,
): Promise<ManageResult> {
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
        note: 'new files now go to the drive Personal uses; files already stored stay where they are',
      }),
      req,
      entityType: 'companies',
      entityId: companyId,
    }, tx);
  });
  return { ok: true };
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
): Promise<ManageResult> {
  const legacy = !companyId && provider === 'google_drive';
  const row = legacy ? null : await findConnection(tenant.id, companyId, provider);

  if (legacy ? !tenant.googleDriveTokens : !row) {
    return { ok: false, code: 'NOT_FOUND', message: `${label[provider]} is not connected.` };
  }

  const holds = await countHeldBy(tenant.id, legacy ? null : row!.id);
  const holdsAnything = holds.documents + holds.stores > 0;
  if (holdsAnything && !confirm) {
    return {
      ok: false,
      code: 'HAS_FILES',
      holds,
      message: `${holds.documents} document(s) and ${holds.stores} record store(s) are on this ${label[provider]}. They will stop opening in DocsNX until it is reconnected.`,
    };
  }

  const rawTokens = legacy ? tenant.googleDriveTokens : row!.tokens;
  const revoked = provider === 'google_drive' && rawTokens ? await revokeDriveTokens(rawTokens) : false;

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
          : revoked ? 'the access was also revoked at Google' : 'the access could not be revoked at Google',
      }),
      req,
      entityType: legacy ? 'tenants' : 'storage_connections',
      entityId: legacy ? tenant.id : row!.id,
    }, tx);
  });

  return { ok: true, revoked };
}
