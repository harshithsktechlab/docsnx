import { eq } from 'drizzle-orm';
import { withTenant } from '@/lib/db';
import { tenants } from '@/db/schema';
import { serializeDriveTokens } from '@/lib/googleDrive';
import { serializeOneDriveTokens, type OneDriveTokens } from '@/lib/oneDrive';
import { writeAudit, ACTIONS, auditSentence } from '@/lib/audit';
import { activateProvider, findConnection, getWriteTarget, replaceConnection, saveConnection } from './connections';
import { switchPersonalGoogleAccount } from './legacyGoogleSwitch';
import { ensureMigration } from './migrationJob';

/**
 * Stores a drive grant that has just been consented to, switches the workspace
 * to it when `activate`, and records it. Shared by the drive-only and the
 * one-approval callbacks. The caller has already proven the admin, the company
 * and that the grant carries file access.
 */
interface GrantArgs {
  req: Request;
  initiator: { id: string; tenantId: string; role: string };
  /** null = the Personal workspace. */
  companyId: string | null;
  accountEmail: string | null;
  /** Make this drive the one new files go to. */
  activate: boolean;
  /** Switch this workspace from its current account of the provider to this one, moving the files. */
  replace?: boolean;
}

/**
 * How a grant ended, for the status the admin is sent back with.
 *   connected      an ordinary connect or sign-in again
 *   switched       the workspace moved to a different account; its files are being copied across
 *   same_account   "switch account" was used but the SAME account signed in: nothing to move
 *   busy           "switch account" while a move or a delete is running: nothing was changed
 */
export type GrantOutcome = 'connected' | 'switched' | 'same_account' | 'busy';

const sameAccount = (a: string | null | undefined, b: string | null | undefined) =>
  Boolean(a && b) && a!.trim().toLowerCase() === b!.trim().toLowerCase();

export async function saveGoogleDriveGrant(args: GrantArgs & { tokens: any }): Promise<GrantOutcome> {
  const { req, initiator, companyId, tokens, accountEmail, activate } = args;
  const note = tokens?.refresh_token ? null : 'without a refresh token, so it will need reconnecting';
  const details = auditSentence('connect', {
    kind: 'Google Drive',
    name: accountEmail || 'an unnamed Google account',
    note,
  });

  // ── A COMPANY'S OWN GOOGLE DRIVE ──────────────────────────────────────
  // Lives in `storage_connections`; the tenant row stays the Personal grant.
  if (companyId) {
    const sealedTokens = serializeDriveTokens(tokens) ?? '';
    const current = args.replace ? await findConnection(initiator.tenantId, companyId, 'google_drive') : null;
    const switching = Boolean(current?.tokens) && current!.status !== 'disconnected' && !sameAccount(current!.accountEmail, accountEmail);
    const connection = switching
      ? await replaceConnection(initiator.tenantId, companyId, 'google_drive', current!, { sealedTokens, accountEmail })
      : await saveConnection(initiator.tenantId, companyId, 'google_drive', { sealedTokens, accountEmail });
    if (switching) {
      // The workspace keeps writing to Google Drive; only the account behind it changed.
      await ensureMigration({ tenantId: initiator.tenantId, actor: initiator, req, newSwitch: true });
    } else if (activate) {
      const before = await getWriteTarget(initiator.tenantId, companyId);
      await activateProvider(initiator.tenantId, companyId, 'google_drive');
      await ensureMigration({
        tenantId: initiator.tenantId, actor: initiator, req,
        leave: { provider: before.provider, companyId: before.scopeCompanyId },
        workspace: companyId,
        newSwitch: before.provider !== 'google_drive' || before.scopeCompanyId !== companyId,
      });
    }
    await withTenant(initiator.tenantId, async (tx) => {
      await writeAudit({
        tenantId: initiator.tenantId,
        userId: initiator.id,
        companyId,
        action: ACTIONS.google_drive.connect,
        details,
        req,
        entityType: 'storage_connections',
        entityId: connection.id,
      }, tx);
    });
    return switching ? 'switched' : args.replace && Boolean(current?.tokens) ? 'same_account' : 'connected';
  }

  // Personal. Re-granting the drive the workspace already writes to changes
  // nothing about where files go; connecting Google AFTER choosing OneDrive is
  // an explicit "use Google again" unless the flow said not to switch.
  // "Switch account" parks the old grant and moves its files (legacyGoogleSwitch.ts).
  let sameAccountAgain = false;
  if (args.replace) {
    const result = await switchPersonalGoogleAccount({ req, initiator, tokens, accountEmail });
    if (result === 'switched' || result === 'busy') return result;
    sameAccountAgain = result === 'same_account';
  }

  const personalBefore = await getWriteTarget(initiator.tenantId, null);

  await withTenant(initiator.tenantId, async (tx) => {
    await tx
      .update(tenants)
      .set({
        googleDriveTokens: serializeDriveTokens(tokens), // encrypted at rest
        googleDriveEnabled: true,
        googleAccountEmail: accountEmail,
        // A reconnect may land on a different Google account, where the old
        // folder and file ids mean nothing. Clear them so the next sync
        // rediscovers or recreates the folder instead of writing into a 404.
        googleDriveFolderId: null,
        googleDriveFileIds: null,
        ...(activate ? { personalStorageProvider: 'google_drive' } : {}),
        updatedAt: new Date(),
      })
      .where(eq(tenants.id, initiator.tenantId));

    await writeAudit({
      tenantId: initiator.tenantId,
      userId: initiator.id,
      action: ACTIONS.google_drive.connect,
      // Never log the tokens themselves — only that a grant was stored.
      details,
      req,
      entityType: 'tenants',
      entityId: initiator.tenantId,
    }, tx);
  });

  if (activate) {
    await ensureMigration({
      tenantId: initiator.tenantId, actor: initiator, req,
      leave: { provider: personalBefore.provider, companyId: personalBefore.scopeCompanyId },
      workspace: null,
      newSwitch: personalBefore.provider !== 'google_drive',
    });
  }
  return sameAccountAgain ? 'same_account' : 'connected';
}

export async function saveOneDriveGrant(args: GrantArgs & { tokens: OneDriveTokens }): Promise<GrantOutcome> {
  const { req, initiator, companyId, tokens, accountEmail, activate } = args;
  const tenantId = initiator.tenantId;

  const sealedTokens = serializeOneDriveTokens(tokens);
  const current = args.replace ? await findConnection(tenantId, companyId, 'onedrive') : null;
  const hadAccount = Boolean(current?.tokens) && current!.status !== 'disconnected';
  const switching = hadAccount && !sameAccount(current!.accountEmail, accountEmail);
  const connection = switching
    ? await replaceConnection(tenantId, companyId, 'onedrive', current!, { sealedTokens, accountEmail })
    : await saveConnection(tenantId, companyId, 'onedrive', { sealedTokens, accountEmail });
  if (switching) {
    // The workspace keeps writing to OneDrive; only the account behind it changed.
    await ensureMigration({ tenantId, actor: initiator, req, newSwitch: true });
  } else if (activate) {
    const before = await getWriteTarget(tenantId, companyId);
    await activateProvider(tenantId, companyId, 'onedrive');
    await ensureMigration({
      tenantId, actor: initiator, req,
      leave: { provider: before.provider, companyId: before.scopeCompanyId },
      workspace: companyId ?? null,
      newSwitch: before.provider !== 'onedrive' || before.scopeCompanyId !== companyId,
    });
  }

  await withTenant(tenantId, async (tx) => {
    await writeAudit({
      tenantId,
      userId: initiator.id,
      companyId,
      action: ACTIONS.onedrive.connect,
      // Never the tokens — only that a grant was stored.
      details: auditSentence('connect', {
        kind: 'OneDrive',
        name: accountEmail || 'an unnamed Microsoft account',
        note: switching
          ? `switched from ${current!.accountEmail || 'the previous account'}; files are being moved to it`
          : activate ? null : 'without switching new files to it',
      }),
      req,
      entityType: 'storage_connections',
      entityId: connection.id,
    }, tx);
  });
  return switching ? 'switched' : args.replace && hadAccount ? 'same_account' : 'connected';
}
