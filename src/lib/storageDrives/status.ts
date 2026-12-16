import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { withTenant } from '../db';
import { documents, storageConnections, vaultJsonFiles } from '@/db/schema';
import { hasDriveFileScope, isGoogleOAuthConfigured } from '../googleDrive';
import { hasOneDriveFileScope, isOneDriveConfigured, parseOneDriveTokens } from '../oneDrive';
import {
  type StorageConnectionRow,
  findConnection,
  findReplacedConnections,
  getPersonalProvider,
  getWriteTarget,
} from './connections';
import { refPrefixFor } from './fileRef';
import { STORAGE_PROVIDERS, STORAGE_PROVIDER_LABEL, type StorageProvider } from './types';

/**
 * What the Storage card shows for one workspace. Never includes a token.
 */

export interface DriveStatus {
  provider: StorageProvider;
  label: string;
  /** Registered with the platform (env vars present). */
  configured: boolean;
  connected: boolean;
  enabled: boolean;
  scopeOk: boolean;
  accountEmail: string | null;
  /** The drive this workspace writes new files to right now. */
  active: boolean;
  /** Stored objects still on this drive, tenant-wide. They keep opening while it stays connected. */
  holds: { documents: number; stores: number };
  /** The connection's own quota cache, for drives stored in `storage_connections`. */
  quota: { usageBytes: number; limitBytes: number } | null;
  /** Accounts of this provider the admin switched away from that DocsNX can still reach. */
  previousAccounts: Array<{ accountEmail: string | null; holds: { documents: number; stores: number } }>;
}

export interface WorkspaceStorageStatus {
  companyId: string | null;
  /** 'personal' = Personal itself, or a company following it. */
  source: 'personal' | 'own';
  activeProvider: StorageProvider;
  drives: DriveStatus[];
  /** For a company: what "same as Personal" would use today. */
  personal: { provider: StorageProvider; connected: boolean; accountEmail: string | null } | null;
}

function configuredFor(provider: StorageProvider): boolean {
  return provider === 'google_drive' ? isGoogleOAuthConfigured() : isOneDriveConfigured();
}

/** How many documents and stores sit on a connection (null = the tenant's own Google grant). */
export async function countHeldBy(
  tenantId: string,
  connectionId: string | null,
): Promise<{ documents: number; stores: number }> {
  return withTenant(tenantId, async (tx) => {
    const docMatch = connectionId
      ? sql`starts_with(${documents.fileDriveId}, ${refPrefixFor(connectionId)})`
      : sql`${documents.fileDriveId} NOT LIKE 'c:%'`;
    const storeMatch = connectionId
      ? sql`starts_with(${vaultJsonFiles.driveFileId}, ${refPrefixFor(connectionId)})`
      : sql`${vaultJsonFiles.driveFileId} NOT LIKE 'c:%'`;

    const [d] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(documents)
      .where(and(eq(documents.tenantId, tenantId), isNotNull(documents.fileDriveId), docMatch));
    const [s] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(vaultJsonFiles)
      .where(and(eq(vaultJsonFiles.tenantId, tenantId), storeMatch));
    return { documents: d?.n ?? 0, stores: s?.n ?? 0 };
  });
}

function fromRow(row: StorageConnectionRow | null) {
  if (!row) return { connected: false, enabled: false, scopeOk: false, accountEmail: null, quota: null };
  const connected = Boolean(row.tokens) && row.status !== 'disconnected';
  const scopeOk = !connected
    ? false
    : row.provider === 'google_drive'
      ? hasDriveFileScope(row.tokens)
      : hasOneDriveFileScope(parseOneDriveTokens(row.tokens));
  return {
    connected,
    enabled: connected && row.enabled,
    scopeOk,
    accountEmail: row.accountEmail ?? null,
    quota: row.limitBytes != null
      ? { usageBytes: Number(row.usageBytes ?? 0), limitBytes: Number(row.limitBytes) }
      : null,
  };
}

export async function getWorkspaceStorageStatus(
  tenant: { id: string; googleDriveEnabled?: boolean | null; googleDriveTokens?: unknown; googleAccountEmail?: string | null },
  companyId: string | null,
): Promise<WorkspaceStorageStatus> {
  const target = await getWriteTarget(tenant.id, companyId);
  const own = target.scopeCompanyId !== null;

  // The drives listed are the ones this workspace OWNS: Personal's set for
  // Personal, the company's own set for a company — also when it currently
  // follows Personal, because those are what "connect a different drive" acts on.
  const listScope = companyId ?? null;

  const drives: DriveStatus[] = [];
  for (const provider of STORAGE_PROVIDERS) {
    const isLegacyGoogle = listScope === null && provider === 'google_drive';
    const row = isLegacyGoogle ? null : await findConnection(tenant.id, listScope, provider);
    const base = isLegacyGoogle
      ? {
        connected: Boolean(tenant.googleDriveTokens),
        enabled: Boolean(tenant.googleDriveTokens && tenant.googleDriveEnabled),
        scopeOk: hasDriveFileScope(tenant.googleDriveTokens),
        accountEmail: tenant.googleAccountEmail ?? null,
        quota: null as DriveStatus['quota'],
      }
      : fromRow(row);

    const previousAccounts = [];
    for (const old of await findReplacedConnections(tenant.id, listScope, provider)) {
      previousAccounts.push({ accountEmail: old.accountEmail ?? null, holds: await countHeldBy(tenant.id, old.id) });
    }

    drives.push({
      provider,
      label: STORAGE_PROVIDER_LABEL[provider],
      previousAccounts,
      configured: configuredFor(provider),
      ...base,
      active: (companyId ? own : true) && target.provider === provider,
      holds: base.connected || row
        ? await countHeldBy(tenant.id, isLegacyGoogle ? null : row?.id ?? null)
        : { documents: 0, stores: 0 },
    });
  }

  let personal: WorkspaceStorageStatus['personal'] = null;
  if (companyId) {
    const provider = await getPersonalProvider(tenant.id);
    const row = provider === 'google_drive' ? null : await findConnection(tenant.id, null, provider);
    personal = provider === 'google_drive'
      ? { provider, connected: Boolean(tenant.googleDriveTokens), accountEmail: tenant.googleAccountEmail ?? null }
      : { provider, connected: Boolean(row?.tokens), accountEmail: row?.accountEmail ?? null };
  }

  return {
    companyId,
    source: own ? 'own' : 'personal',
    activeProvider: target.provider,
    drives,
    personal,
  };
}
