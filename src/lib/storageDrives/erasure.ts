import { eq } from 'drizzle-orm';
import { withTenant } from '../db';
import { storageConnections } from '@/db/schema';
import {
  buildDriveClient,
  deleteDriveFile,
  findFolderPath,
  findVaultRoot,
  revokeDriveTokens,
  serializeDriveTokens,
} from '../googleDrive';
import {
  createOneDriveSession,
  deleteOneDriveFile,
  findOneDriveFolderPath,
  findOneDriveRoot,
  parseOneDriveTokens,
  serializeOneDriveTokens,
} from '../oneDrive';
import { FOLDER_BUSINESS, FOLDER_PERSONAL } from '../vault/vaultNaming';
import { persistConnectionTokens } from './connections';

/**
 * Erasure across the drives held in `storage_connections`.
 *
 * The tenant's original Google grant is purged by `purgeTenantDrive` /
 * `purgeWorkspaceDrive` as before. These cover everything else, because a
 * workspace's files can be on ANY drive it has written to: its own, Personal's,
 * or one it has since switched away from. So every connection with a stored
 * grant is searched for the workspace's folder, not just the active one.
 *
 * Never throws, like the functions they sit beside: erasure has committed, and
 * the drive is cleanup behind it. A connection whose grant is gone is reported,
 * not retried — only the user can remove files from a drive they revoked us from.
 */

export interface ExtraDrivePurge {
  folderDeleted: boolean;
  grantsRevoked: number;
  failures: string[];
}

export async function purgeExtraDrives(
  tenantId: string,
  /** 'all' erases the whole `DocsNX_Data`; otherwise one workspace's subtree. */
  scope: 'all' | { companyId: string | null },
): Promise<ExtraDrivePurge> {
  const out: ExtraDrivePurge = { folderDeleted: false, grantsRevoked: 0, failures: [] };

  let rows;
  try {
    rows = await withTenant(tenantId, (tx) =>
      tx.select().from(storageConnections).where(eq(storageConnections.tenantId, tenantId)),
    );
  } catch (error) {
    console.error(`[erasure] tenant ${tenantId}: could not list storage connections:`, error);
    return out;
  }

  const segments = scope === 'all'
    ? null
    : scope.companyId ? [FOLDER_BUSINESS, scope.companyId.toLowerCase()] : [FOLDER_PERSONAL];

  for (const row of rows) {
    if (!row.tokens) continue; // disconnected: beyond our reach
    const tag = `${row.provider} connection ${row.id}`;
    try {
      if (row.provider === 'onedrive') {
        const tokens = parseOneDriveTokens(row.tokens);
        if (!tokens) continue;
        const session = createOneDriveSession(tokens, (fresh) =>
          persistConnectionTokens(tenantId, row.id, serializeOneDriveTokens(fresh)),
        );
        const root = await findOneDriveRoot(session, row.rootFolderId);
        if (!root) continue;
        const target = segments ? await findOneDriveFolderPath(session, root, segments) : root;
        if (!target) continue;
        await deleteOneDriveFile(session, target, { permanent: true });
        out.folderDeleted = true;
        // Microsoft has no revoke call; the grant is removed when the row is.
      } else if (row.provider === 'google_drive') {
        const client = buildDriveClient(row.tokens, (c) =>
          persistConnectionTokens(tenantId, row.id, serializeDriveTokens(c) ?? '').catch(() => {}),
        );
        if (!client) continue;
        const root = await findVaultRoot(client.drive, row.rootFolderId);
        if (!root) continue;
        const target = segments ? await findFolderPath(client.drive, root, segments) : root;
        if (!target) continue;
        await deleteDriveFile(client.drive, target, { permanent: true });
        out.folderDeleted = true;
        if (scope === 'all' && (await revokeDriveTokens(row.tokens))) out.grantsRevoked += 1;
      }
    } catch (error) {
      out.failures.push(tag);
      console.error(`[erasure] tenant ${tenantId}: could not purge ${tag}:`, error);
    }
  }

  // Whole-account erasure also drops the connections themselves, so no grant
  // outlives the data it was for.
  if (scope === 'all') {
    try {
      await withTenant(tenantId, (tx) =>
        tx.delete(storageConnections).where(eq(storageConnections.tenantId, tenantId)),
      );
    } catch (error) {
      console.error(`[erasure] tenant ${tenantId}: could not remove storage connections:`, error);
    }
  }
  return out;
}
