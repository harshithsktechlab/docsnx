import {
  type TenantDriveRow,
  buildDriveClient,
  ensureDriveFolder,
  getTenantDriveContext,
  hasDriveFileScope,
  isDriveReauthRequired,
  serializeDriveTokens,
} from '../googleDrive';
import {
  createOneDriveSession,
  ensureOneDriveRoot,
  hasOneDriveFileScope,
  parseOneDriveTokens,
  serializeOneDriveTokens,
} from '../oneDrive';
import { VaultError, toVaultError } from '../vault/vaultErrors';
import {
  type StorageConnectionRow,
  findConnection,
  getConnectionById,
  getWriteTarget,
  persistConnectionRoot,
  persistConnectionTokens,
} from './connections';
import { googleBackend } from './googleBackend';
import { oneDriveBackend } from './oneDriveBackend';
import { STORAGE_PROVIDER_LABEL, type StorageContext } from './types';

/**
 * Turns "this workspace" or "this stored object" into a ready-to-use drive.
 *
 *   resolveWriteStorage(tenant, companyId)    where NEW objects go
 *   resolveStorageForObject(tenant, connId)   where an EXISTING object lives
 *
 * The split is the whole point. A workspace can switch drives at any time, but
 * the objects already stored stay on the drive they were written to, so every
 * read, replace and delete follows the object's own `storage_connection_id`
 * (NULL = the tenant's original Google grant) and only a fresh write consults
 * the workspace's current choice.
 */

type TenantRef = TenantDriveRow & { id: string };

function notConnected(tenantId: string, what: string, cause?: unknown): VaultError {
  return new VaultError('DRIVE_NOT_CONNECTED', `tenant ${tenantId}: ${what}`, cause);
}

/** The tenant's original Google grant — the "NULL connection". */
async function legacyGoogleContext(tenant: TenantRef): Promise<StorageContext> {
  let context;
  try {
    context = await getTenantDriveContext(tenant);
  } catch (error) {
    if (isDriveReauthRequired(error)) throw notConnected(tenant.id, 'Google grant unusable', error);
    throw toVaultError(error, `tenant ${tenant.id} Drive context`);
  }
  if (!context) {
    throw notConnected(tenant.id, 'no usable Google grant — none stored, or one granted without drive.file');
  }
  return {
    backend: googleBackend(context.drive),
    rootFolderId: context.folderId,
    connectionId: null,
    provider: 'google_drive',
  };
}

/** A drive stored in `storage_connections`. */
async function rowContext(tenantId: string, row: StorageConnectionRow): Promise<StorageContext> {
  const label = STORAGE_PROVIDER_LABEL[row.provider as 'google_drive' | 'onedrive'] ?? row.provider;
  if (!row.tokens || row.status === 'disconnected') {
    throw notConnected(tenantId, `${label} connection ${row.id} has no stored grant`);
  }

  try {
    if (row.provider === 'google_drive') {
      if (!hasDriveFileScope(row.tokens)) {
        throw notConnected(tenantId, `${label} connection ${row.id} lacks drive.file`);
      }
      const client = buildDriveClient(row.tokens, (credentials) =>
        persistConnectionTokens(tenantId, row.id, serializeDriveTokens(credentials) ?? '').catch((error) => {
          console.error('Failed to persist refreshed Google Drive tokens:', error);
        }),
      );
      if (!client) throw notConnected(tenantId, `${label} connection ${row.id} tokens unreadable`);
      const rootFolderId = await ensureDriveFolder(
        client.drive,
        tenantId,
        row.rootFolderId,
        (id) => persistConnectionRoot(tenantId, row.id, id),
      );
      return { backend: googleBackend(client.drive), rootFolderId, connectionId: row.id, provider: 'google_drive' };
    }

    if (row.provider === 'onedrive') {
      const tokens = parseOneDriveTokens(row.tokens);
      if (!tokens) throw notConnected(tenantId, `${label} connection ${row.id} tokens unreadable`);
      if (!hasOneDriveFileScope(tokens)) {
        throw notConnected(tenantId, `${label} connection ${row.id} lacks Files.ReadWrite`);
      }
      const session = createOneDriveSession(tokens, (fresh) =>
        persistConnectionTokens(tenantId, row.id, serializeOneDriveTokens(fresh)),
      );
      const rootFolderId = await ensureOneDriveRoot(session, row.rootFolderId);
      if (rootFolderId !== row.rootFolderId) await persistConnectionRoot(tenantId, row.id, rootFolderId);
      return { backend: oneDriveBackend(session), rootFolderId, connectionId: row.id, provider: 'onedrive' };
    }
  } catch (error) {
    if (error instanceof VaultError) throw error;
    if (isDriveReauthRequired(error)) throw notConnected(tenantId, `${label} grant unusable`, error);
    throw toVaultError(error, `tenant ${tenantId} ${label} context`);
  }

  throw notConnected(tenantId, `unknown storage provider '${row.provider}'`);
}

/** Where a NEW object for this workspace should be written. */
export async function resolveWriteStorage(
  tenant: TenantRef,
  companyId: string | null | undefined,
): Promise<StorageContext> {
  const target = await getWriteTarget(tenant.id, companyId ?? null);

  // Personal, still on Google: the original grant on the tenant row.
  if (target.scopeCompanyId === null && target.provider === 'google_drive') {
    return legacyGoogleContext(tenant);
  }

  const row = await findConnection(tenant.id, target.scopeCompanyId, target.provider);
  if (!row || !row.enabled) {
    throw notConnected(
      tenant.id,
      `${STORAGE_PROVIDER_LABEL[target.provider]} is selected for ${target.scopeCompanyId ? `company ${target.scopeCompanyId}` : 'Personal'} but not connected`,
    );
  }
  return rowContext(tenant.id, row);
}

/** The drive an EXISTING object was written to. */
export async function resolveStorageForObject(
  tenant: TenantRef,
  connectionId: string | null | undefined,
): Promise<StorageContext> {
  if (!connectionId) return legacyGoogleContext(tenant);

  const row = await getConnectionById(tenant.id, connectionId);
  if (!row) throw notConnected(tenant.id, `storage connection ${connectionId} no longer exists`);
  return rowContext(tenant.id, row);
}
