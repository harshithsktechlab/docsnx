import { hasDriveFileScope } from '../googleDrive';
import { hasOneDriveFileScope, parseOneDriveTokens } from '../oneDrive';
import { findConnection, getWriteTarget } from './connections';
import { STORAGE_PROVIDER_LABEL, type StorageProvider } from './types';

/**
 * Can this workspace store a file right now, and if not, why?
 *
 * The cheap, no-network counterpart of `resolveWriteStorage`: it reads only what
 * is already stored (the tenant's Google grant, or the connection row), so it can
 * gate an upload route before any bytes are read. It decides "is there a usable
 * grant to write to", nothing more — a grant Google or Microsoft has since
 * revoked is only discovered by calling them.
 */

export interface StorageTenantFacts {
  id: string;
  googleDriveEnabled?: boolean | null;
  googleDriveTokens?: unknown;
}

export type StorageReadiness =
  | { ready: true; provider: StorageProvider }
  | { ready: false; provider: StorageProvider; reason: 'not_connected' | 'scope_missing' | 'paused' };

export async function getStorageReadiness(
  tenant: StorageTenantFacts,
  companyId: string | null | undefined,
): Promise<StorageReadiness> {
  const target = await getWriteTarget(tenant.id, companyId ?? null);
  const { provider } = target;

  // The tenant's original Google grant (Personal, still on Google).
  if (target.scopeCompanyId === null && provider === 'google_drive') {
    if (!tenant.googleDriveTokens) return { ready: false, provider, reason: 'not_connected' };
    if (!tenant.googleDriveEnabled) return { ready: false, provider, reason: 'paused' };
    if (!hasDriveFileScope(tenant.googleDriveTokens)) return { ready: false, provider, reason: 'scope_missing' };
    return { ready: true, provider };
  }

  const row = await findConnection(tenant.id, target.scopeCompanyId, provider);
  if (!row || !row.tokens || row.status === 'disconnected') {
    return { ready: false, provider, reason: 'not_connected' };
  }
  if (!row.enabled) return { ready: false, provider, reason: 'paused' };

  const scopeOk = provider === 'google_drive'
    ? hasDriveFileScope(row.tokens)
    : hasOneDriveFileScope(parseOneDriveTokens(row.tokens));
  return scopeOk ? { ready: true, provider } : { ready: false, provider, reason: 'scope_missing' };
}

/** The sentence a blocked upload shows, naming the drive actually in play. */
export function notReadyMessage(r: Extract<StorageReadiness, { ready: false }>): string {
  const drive = STORAGE_PROVIDER_LABEL[r.provider];
  if (r.reason === 'scope_missing') {
    return `${drive} is linked without permission to store files. Reconnect it from Settings and allow access to your files.`;
  }
  if (r.reason === 'paused') {
    return `${drive} storage is paused. Resume it from Settings to upload.`;
  }
  return `Connect ${drive} to upload. DocsNX stores your files only on your own drive — we keep just the metadata.`;
}
