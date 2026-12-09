import { NextResponse } from 'next/server';
import { hasDriveFileScope } from '../googleDrive';
import { getStorageReadiness, notReadyMessage } from '../storageDrives/readiness';

/**
 * Which storage path a tenant's records take.
 *
 *   'drive' — encrypted on the tenant's Google Drive (the vault)
 *   'db'    — the legacy flat upload via saveUploadedFile
 *
 * The default in the database is 'drive', but this resolver DOWNGRADES rather
 * than upgrades: a tenant with no usable Drive grant always gets 'db'. That
 * asymmetry is deliberate — it means the column can only ever opt a tenant OUT,
 * so a tenant who has never connected Drive can never be routed down a path
 * that would fail for them.
 *
 * Flipping a tenant to 'db' reverts them with a single UPDATE and no deploy,
 * which is the operational escape hatch if the vault path misbehaves.
 */

export type VaultMode = 'db' | 'drive';

/** The tenant columns this decision needs. */
export interface VaultModeTenant {
  vaultMode?: string | null;
  googleDriveEnabled?: boolean | null;
  googleDriveTokens?: unknown;
}

export function getVaultMode(tenant: VaultModeTenant | null | undefined): VaultMode {
  if (!tenant) return 'db';
  // No grant, no vault — regardless of what the column says.
  if (!tenant.googleDriveEnabled || !tenant.googleDriveTokens) return 'db';
  return tenant.vaultMode === 'db' ? 'db' : 'drive';
}

/** Convenience predicate for the common `if (usesVault(tenant))` branch. */
export function usesVault(tenant: VaultModeTenant | null | undefined): boolean {
  return getVaultMode(tenant) === 'drive';
}

/**
 * Gate for any route that stores a file.
 *
 * Storing needs Google Drive: DocsNX holds metadata and nothing else, so without
 * a grant there is genuinely nowhere for the bytes to go. Drive is optional at
 * sign-up, so this is where a skipped workspace is told — the client turns the
 * `DRIVE_NOT_CONNECTED` body into a "Connect Google Drive" prompt
 * (src/lib/driveConnectPrompt.ts). Returns a response to return directly, or
 * null to proceed.
 *
 *   const blocked = requireDriveConnected(user.tenant);
 *   if (blocked) return blocked;
 *
 * The body matches `vaultErrorBody` and `driveReauthResponse` so the client has
 * one contract for "your Drive needs attention", not three.
 */
export function requireDriveConnected(
  tenant: VaultModeTenant | null | undefined
): NextResponse | null {
  const connected = Boolean(tenant?.googleDriveEnabled && tenant?.googleDriveTokens);

  // A grant is only a connection if it can actually write. Consent given with
  // the Drive checkbox unticked stores tokens and sets the flag, so the two
  // tests above pass while every upload 403s — which is how a tenant ends up
  // retrying a save that was never going to succeed. The distinct message
  // matters: "connect Drive" is not something an admin looking at a screen that
  // says "connected" can act on.
  const scopeMissing = connected && !hasDriveFileScope(tenant?.googleDriveTokens);
  if (connected && !scopeMissing) return null;

  const message = scopeMissing
    ? 'Google Drive is linked without permission to store files. Reconnect it from Settings and allow access to your Drive files.'
    : 'Connect Google Drive to upload. DocsNX stores your files only on your own Drive — we keep just the metadata.';

  return NextResponse.json(
    {
      success: false,
      status: 'DRIVE_NOT_CONNECTED',
      message,
      // Both keys, matching `vaultErrorBody` and `storageLimitResponse` — the
      // forms read `error` and show a generic line without it.
      error: message,
      retryable: false,
      reconnectUrl: '/settings?connect=google',
    },
    { status: 400 }
  );
}

/* ------------------------------------------------------------------ *
 * Workspace-aware gates
 *
 * The functions above read only the tenant row, which can describe nothing but
 * the original Google grant. A workspace can now write to OneDrive, or to its
 * own drive, so these ask the workspace.
 * ------------------------------------------------------------------ */

/**
 * `usesVault`, for a workspace. True when it has a usable drive to store into.
 * Also honours the tenant's `vaultMode: 'db'` opt-out, as `getVaultMode` does.
 */
export async function usesVaultFor(
  tenant: (VaultModeTenant & { id: string }) | null | undefined,
  companyId: string | null | undefined
): Promise<boolean> {
  if (!tenant) return false;
  if (tenant.vaultMode === 'db') return false;
  return (await getStorageReadiness(tenant, companyId)).ready;
}

/**
 * `requireDriveConnected`, for a workspace: a response to return directly when
 * the workspace has nowhere to store files, or null to proceed. Same body shape,
 * so the client keeps one contract for "your drive needs attention".
 */
export async function requireStorageConnected(
  tenant: (VaultModeTenant & { id: string }) | null | undefined,
  companyId: string | null | undefined
): Promise<NextResponse | null> {
  if (!tenant) return requireDriveConnected(tenant);
  const readiness = await getStorageReadiness(tenant, companyId);
  if (readiness.ready) return null;

  const message = notReadyMessage(readiness);
  return NextResponse.json(
    {
      success: false,
      status: 'DRIVE_NOT_CONNECTED',
      message,
      error: message,
      retryable: false,
      // The company's own Settings when the gap is the company's, so the link
      // lands where the fix is.
      reconnectUrl: companyId ? `/settings?company=${companyId}&connect=storage` : '/settings?connect=storage',
    },
    { status: 400 }
  );
}
