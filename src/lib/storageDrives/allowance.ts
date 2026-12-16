import { eq, sql } from 'drizzle-orm';
import { db, withTenant } from '../db';
import { addons, storageMigrations, systemConfigs, tenantAddons } from '@/db/schema';
import { DEFAULT_FREE_MIGRATION_GB, GB } from './limits';

/**
 * How much data an account may still move between drives.
 *
 * ONE BALANCE PER ACCOUNT, DERIVED — never stored:
 *
 *   free (super admin setting) + bought add-on GB − bytes migrations uploaded
 *
 * It is a total across every switch, so switching back and forth cannot refill
 * it. Only real uploads are counted (`storage_migrations.moved_bytes`): pointing
 * at an identical copy already on the destination costs nothing.
 *
 * A bought GB is consumed, not rented, so an add-on row counts whatever its
 * expiry or active flag says — checkout only sells these as one-time.
 */

export interface MigrationAllowance {
  freeBytes: number;
  purchasedBytes: number;
  usedBytes: number;
  remainingBytes: number;
}

export async function getMigrationAllowance(tenantId: string): Promise<MigrationAllowance> {
  const [config] = await db.select({ gb: systemConfigs.maxMigrationGb }).from(systemConfigs).limit(1);
  const { bought, used } = await withTenant(tenantId, async (tx) => {
    const [b] = await tx
      .select({ gb: sql<string>`coalesce(sum(${tenantAddons.quantity} * ${addons.migrationGb}), 0)` })
      .from(tenantAddons)
      .innerJoin(addons, eq(addons.id, tenantAddons.addonId))
      .where(eq(tenantAddons.tenantId, tenantId));
    const [u] = await tx
      .select({ bytes: sql<string>`coalesce(sum(${storageMigrations.movedBytes}), 0)` })
      .from(storageMigrations)
      .where(eq(storageMigrations.tenantId, tenantId));
    return { bought: Number(b?.gb ?? 0), used: Number(u?.bytes ?? 0) };
  });

  const freeBytes = (config?.gb ?? DEFAULT_FREE_MIGRATION_GB) * GB;
  const purchasedBytes = bought * GB;
  return {
    freeBytes,
    purchasedBytes,
    usedBytes: used,
    remainingBytes: Math.max(0, freeBytes + purchasedBytes - used),
  };
}
