import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { withTenant } from '../db';
import { companies, storageConnections, tenants } from '@/db/schema';
import type { StorageProvider } from './types';
import { isStorageProvider } from './types';

/**
 * Reads and writes of `storage_connections` and of the two "which drive do new
 * files go to" pointers. Everything is tenant-fenced: `withTenant` for RLS plus
 * an explicit tenant predicate, as the rest of the app does.
 */

export type StorageConnectionRow = typeof storageConnections.$inferSelect;

/** The Personal workspace's write target, as a provider id. */
export async function getPersonalProvider(tenantId: string): Promise<StorageProvider> {
  const row = await withTenant(tenantId, (tx) =>
    tx.query.tenants.findFirst({
      where: eq(tenants.id, tenantId),
      columns: { personalStorageProvider: true },
    }),
  );
  return isStorageProvider(row?.personalStorageProvider) ? row.personalStorageProvider : 'google_drive';
}

/**
 * Which drive a workspace WRITES to: either Personal's (`companyId` null on the
 * result) or the company's own.
 *
 * "Same as Personal" is the default and simply means the company inherits
 * whatever Personal currently writes to — switch Personal and every company that
 * follows it switches with it.
 */
export async function getWriteTarget(
  tenantId: string,
  companyId: string | null,
): Promise<{ scopeCompanyId: string | null; provider: StorageProvider }> {
  if (companyId) {
    const company = await withTenant(tenantId, (tx) =>
      tx.query.companies.findFirst({
        where: and(eq(companies.id, companyId), eq(companies.tenantId, tenantId)),
        columns: { storageSource: true, storageProvider: true },
      }),
    );
    if (company?.storageSource === 'own' && isStorageProvider(company.storageProvider)) {
      return { scopeCompanyId: companyId, provider: company.storageProvider };
    }
  }
  return { scopeCompanyId: null, provider: await getPersonalProvider(tenantId) };
}

/** A connection the admin switched away from to another account of the same provider (0113). */
export const isReplaced = (row: Pick<StorageConnectionRow, 'replacedAt'>) => row.replacedAt != null;

/**
 * The drive identity used to ask "is this the drive a workspace writes to / the
 * drive a move emptied". A live connection is `<company|null>:<provider>`. A
 * REPLACED one gets its id appended, because the live connection of the same
 * workspace and provider shares the first two parts and the two must never be
 * confused — retiring the old account must not retire the new one.
 */
export function driveKeyOfRow(row: Pick<StorageConnectionRow, 'companyId' | 'provider' | 'id' | 'replacedAt'>): string {
  return isReplaced(row)
    ? `${row.companyId}:${row.provider}:${row.id}`
    : `${row.companyId}:${row.provider}`;
}

/** The live connection of a workspace for a provider. A replaced one is never it. */
export async function findConnection(
  tenantId: string,
  scopeCompanyId: string | null,
  provider: StorageProvider,
): Promise<StorageConnectionRow | null> {
  const row = await withTenant(tenantId, (tx) =>
    tx.query.storageConnections.findFirst({
      where: and(
        eq(storageConnections.tenantId, tenantId),
        scopeCompanyId
          ? eq(storageConnections.companyId, scopeCompanyId)
          : isNull(storageConnections.companyId),
        eq(storageConnections.provider, provider),
        isNull(storageConnections.replacedAt),
      ),
    }),
  );
  return row ?? null;
}

/** Earlier accounts of this workspace and provider that still hold a grant. */
export async function findReplacedConnections(
  tenantId: string,
  scopeCompanyId: string | null,
  provider: StorageProvider,
): Promise<StorageConnectionRow[]> {
  const rows = await withTenant(tenantId, (tx) =>
    tx.select().from(storageConnections).where(and(
      eq(storageConnections.tenantId, tenantId),
      scopeCompanyId
        ? eq(storageConnections.companyId, scopeCompanyId)
        : isNull(storageConnections.companyId),
      eq(storageConnections.provider, provider),
      isNotNull(storageConnections.replacedAt),
      isNotNull(storageConnections.tokens),
    )),
  );
  return rows.filter((r) => r.status !== 'disconnected');
}

export async function getConnectionById(
  tenantId: string,
  id: string,
): Promise<StorageConnectionRow | null> {
  const row = await withTenant(tenantId, (tx) =>
    tx.query.storageConnections.findFirst({
      where: and(eq(storageConnections.id, id), eq(storageConnections.tenantId, tenantId)),
    }),
  );
  return row ?? null;
}

/** Fire-and-forget by design, like persistDriveTokens: a cache miss must not fail a request. */
export async function persistConnectionTokens(
  tenantId: string,
  id: string,
  sealedTokens: string,
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx
      .update(storageConnections)
      .set({ tokens: sealedTokens, updatedAt: new Date() })
      .where(and(eq(storageConnections.id, id), eq(storageConnections.tenantId, tenantId)));
  });
}

export async function persistConnectionRoot(
  tenantId: string,
  id: string,
  rootFolderId: string,
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx
      .update(storageConnections)
      .set({ rootFolderId, updatedAt: new Date() })
      .where(and(eq(storageConnections.id, id), eq(storageConnections.tenantId, tenantId)));
  });
}

/* ------------------------------------------------------------------ *
 * Connecting and choosing
 * ------------------------------------------------------------------ */

/**
 * Stores a freshly consented drive, replacing any earlier grant for the same
 * (workspace, provider). The root folder is forgotten on purpose: a reconnect may
 * land on a different account, where the old folder id means nothing.
 */
export async function saveConnection(
  tenantId: string,
  scopeCompanyId: string | null,
  provider: StorageProvider,
  values: { sealedTokens: string; accountEmail: string | null },
): Promise<StorageConnectionRow> {
  const existing = await findConnection(tenantId, scopeCompanyId, provider);
  return withTenant(tenantId, async (tx) => {
    if (existing) {
      const [row] = await tx
        .update(storageConnections)
        .set({
          tokens: values.sealedTokens,
          accountEmail: values.accountEmail,
          rootFolderId: null,
          enabled: true,
          status: 'active',
          usageBytes: null,
          limitBytes: null,
          quotaCheckedAt: null,
          updatedAt: new Date(),
        })
        .where(and(eq(storageConnections.id, existing.id), eq(storageConnections.tenantId, tenantId)))
        .returning();
      return row;
    }
    const [row] = await tx
      .insert(storageConnections)
      .values({
        tenantId,
        companyId: scopeCompanyId,
        provider,
        tokens: values.sealedTokens,
        accountEmail: values.accountEmail,
      })
      .returning();
    return row;
  });
}

/**
 * "Switch account": the workspace's live connection for this provider becomes a
 * REPLACED one and a fresh connection for the new account takes its place.
 *
 * Both rows stay, so every reference naming the old one (`c:<oldId>:<item>`)
 * still opens, and the ordinary move can copy those files to the new account —
 * overwriting the old row's tokens instead would make them unreachable.
 */
export async function replaceConnection(
  tenantId: string,
  scopeCompanyId: string | null,
  provider: StorageProvider,
  previous: StorageConnectionRow,
  values: { sealedTokens: string; accountEmail: string | null },
): Promise<StorageConnectionRow> {
  return withTenant(tenantId, async (tx) => {
    await tx
      .update(storageConnections)
      .set({ replacedAt: new Date(), enabled: false, updatedAt: new Date() })
      .where(and(eq(storageConnections.id, previous.id), eq(storageConnections.tenantId, tenantId)));
    const [row] = await tx
      .insert(storageConnections)
      .values({
        tenantId,
        companyId: scopeCompanyId,
        provider,
        tokens: values.sealedTokens,
        accountEmail: values.accountEmail,
      })
      .returning();
    return row;
  });
}

/**
 * Makes `provider` the drive new files go to. For a company this also means the
 * company stops following Personal ('own'); to follow Personal again use
 * `followPersonal`.
 */
export async function activateProvider(
  tenantId: string,
  scopeCompanyId: string | null,
  provider: StorageProvider,
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    if (scopeCompanyId) {
      await tx
        .update(companies)
        .set({ storageSource: 'own', storageProvider: provider, updatedAt: new Date() })
        .where(and(eq(companies.id, scopeCompanyId), eq(companies.tenantId, tenantId)));
    } else {
      await tx
        .update(tenants)
        .set({ personalStorageProvider: provider, updatedAt: new Date() })
        .where(eq(tenants.id, tenantId));
    }
  });
}

/** A company goes back to "same as Personal". Its own connection is kept, not deleted. */
export async function followPersonal(tenantId: string, companyId: string): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx
      .update(companies)
      .set({ storageSource: 'personal', storageProvider: null, updatedAt: new Date() })
      .where(and(eq(companies.id, companyId), eq(companies.tenantId, tenantId)));
  });
}

/** A live company of this tenant, or null. The check every company-scoped connect makes. */
export async function companyOfTenant(tenantId: string, companyId: string) {
  const row = await withTenant(tenantId, (tx) =>
    tx.query.companies.findFirst({
      where: and(eq(companies.id, companyId), eq(companies.tenantId, tenantId), isNull(companies.deletedAt)),
      columns: { id: true, name: true },
    }),
  );
  return row ?? null;
}
