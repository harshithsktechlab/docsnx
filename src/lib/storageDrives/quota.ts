import { and, eq } from 'drizzle-orm';
import { withTenant } from '../db';
import { storageConnections } from '@/db/schema';
import { DRIVE_QUOTA_TTL_MS, buildDriveClient, serializeDriveTokens } from '../googleDrive';
import { createOneDriveSession, getOneDriveQuota, parseOneDriveTokens, serializeOneDriveTokens } from '../oneDrive';
import { type StorageConnectionRow, persistConnectionTokens } from './connections';

/**
 * Quota for a drive stored in `storage_connections`, cached on its row exactly as
 * the tenant's Google quota is cached on the tenant row: a read is only taken
 * once the TTL has passed, and `NULL` means "never read", never "full".
 */

async function measure(tenantId: string, row: StorageConnectionRow): Promise<{ usage: number; limit: number } | null> {
  if (!row.tokens) return null;

  if (row.provider === 'onedrive') {
    const tokens = parseOneDriveTokens(row.tokens);
    if (!tokens) return null;
    const session = createOneDriveSession(tokens, (fresh) =>
      persistConnectionTokens(tenantId, row.id, serializeOneDriveTokens(fresh)),
    );
    const q = await getOneDriveQuota(session);
    return q ? { usage: q.usageBytes, limit: q.limitBytes } : null;
  }

  const client = buildDriveClient(row.tokens, (c) =>
    persistConnectionTokens(tenantId, row.id, serializeDriveTokens(c) ?? '').catch(() => {}),
  );
  if (!client) return null;
  try {
    const { data } = await client.drive.about.get({ fields: 'storageQuota' });
    // A pooled Workspace account reports no limit: 0 means "no ceiling we can measure".
    return { usage: Number(data.storageQuota?.usage || 0), limit: Number(data.storageQuota?.limit || 0) };
  } catch {
    return null;
  }
}

export async function refreshConnectionQuotaIfStale(
  tenantId: string,
  row: StorageConnectionRow,
  ttlMs: number = DRIVE_QUOTA_TTL_MS,
): Promise<void> {
  if (!row.tokens) return;
  const checkedAt = row.quotaCheckedAt ? new Date(row.quotaCheckedAt) : null;
  if (checkedAt && Date.now() - checkedAt.getTime() < ttlMs) return;

  const m = await measure(tenantId, row);
  if (!m) return;
  try {
    await withTenant(tenantId, async (tx) => {
      await tx
        .update(storageConnections)
        .set({ usageBytes: m.usage, limitBytes: m.limit, quotaCheckedAt: new Date() })
        .where(and(eq(storageConnections.id, row.id), eq(storageConnections.tenantId, tenantId)));
    });
  } catch (error) {
    console.error('Could not cache the drive quota:', error);
  }
}
