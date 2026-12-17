import { and, eq, sql } from 'drizzle-orm';
import { db, withTenant } from '../db';
import { addons, storageMigrations, systemConfigs, tenantAddons } from '@/db/schema';
import { DEFAULT_FREE_MIGRATION_GB, GB } from './limits';

/**
 * How much data a drive switch may move.
 *
 * DERIVED, never stored:
 *
 *   free (super admin setting), afresh for EVERY SWITCH
 *   + bought add-on GB not yet used, one balance per account
 *
 * A switch is a `switch_id` on `storage_migrations`. A retry, or a sign-in
 * again, reuses the last one, so pressing retry cannot refill the free amount.
 * Add-on GB is only touched above it and carries over until spent. Only real
 * uploads are counted.
 *
 * A bought GB is consumed, not rented, so an add-on row counts whatever its
 * expiry or active flag says — checkout only sells these as one-time.
 */

export interface MigrationAllowance {
  /** The free amount each switch gets, and what this switch has left of it. */
  freeBytes: number;
  freeLeftBytes: number;
  purchasedBytes: number;
  extraLeftBytes: number;
  /** What the switch can still upload: its free amount plus the unused add-on GB. */
  remainingBytes: number;
}

/** `switchId` omitted = a switch not made yet. */
export async function getMigrationAllowance(tenantId: string, switchId?: string): Promise<MigrationAllowance> {
  const [config] = await db.select({ gb: systemConfigs.maxMigrationGb }).from(systemConfigs).limit(1);
  const { bought, extraUsed, freeUsed } = await withTenant(tenantId, async (tx) => {
    const [b] = await tx
      .select({ gb: sql<string>`coalesce(sum(${tenantAddons.quantity} * ${addons.migrationGb}), 0)` })
      .from(tenantAddons)
      .innerJoin(addons, eq(addons.id, tenantAddons.addonId))
      .where(eq(tenantAddons.tenantId, tenantId));
    const [extra] = await tx
      .select({ bytes: sql<string>`coalesce(sum(${storageMigrations.addonBytes}), 0)` })
      .from(storageMigrations)
      .where(eq(storageMigrations.tenantId, tenantId));
    const [free] = switchId
      ? await tx
        .select({ bytes: sql<string>`coalesce(sum(${storageMigrations.freeUsedBytes}), 0)` })
        .from(storageMigrations)
        .where(and(eq(storageMigrations.tenantId, tenantId), eq(storageMigrations.switchId, switchId)))
      : [];
    return { bought: Number(b?.gb ?? 0), extraUsed: Number(extra?.bytes ?? 0), freeUsed: Number(free?.bytes ?? 0) };
  });

  const freeBytes = (config?.gb ?? DEFAULT_FREE_MIGRATION_GB) * GB;
  const freeLeftBytes = Math.max(0, freeBytes - freeUsed);
  const purchasedBytes = bought * GB;
  const extraLeftBytes = Math.max(0, purchasedBytes - extraUsed);
  return { freeBytes, freeLeftBytes, purchasedBytes, extraLeftBytes, remainingBytes: freeLeftBytes + extraLeftBytes };
}
