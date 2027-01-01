import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getUserFromRequest } from '@/lib/auth';
import { requireTrialNotEnded } from '@/lib/planGate';
import { isOneDriveConfigured, oneDriveAdminConsentUrl } from '@/lib/oneDrive';
import { serverError } from '@/lib/routeError';
import { companyOfTenant } from '@/lib/storageDrives/connections';
import { disconnectDrive, setDriveEnabled, activateDrive, followPersonalDrive, type ManageResult } from '@/lib/storageDrives/manage';
import { getMigrationAllowance } from '@/lib/storageDrives/allowance';
import { dismissCleanup, hasDeletingCleanup, listCleanups, skipCleanup } from '@/lib/storageDrives/cleanup';
import { resumeStaleCleanups, startCleanupDelete } from '@/lib/storageDrives/cleanupJob';
import {
  dismissLeftBehind, ensureMigration, getLeftBehind, getMigrationStatus, hasActiveMigration,
} from '@/lib/storageDrives/migrationJob';
import { getWorkspaceStorageStatus } from '@/lib/storageDrives/status';
import { STORAGE_PROVIDERS } from '@/lib/storageDrives/types';

export const dynamic = 'force-dynamic';

/**
 * A workspace's storage drives — Personal, or one company.
 *
 *   GET     status of every drive this workspace can hold, which one it writes to,
 *           the data migration allowance and anything it did not cover
 *   PUT     { companyId?, action: 'use', provider } | { companyId, action: 'same_as_personal' }
 *           | { companyId?, action: 'retry_migration' | 'dismiss_remaining' }
 *           | { companyId?, action: 'delete_old_data' | 'skip_old_data' | 'dismiss_old_data', cleanupId }
 *   PATCH   { companyId?, provider, enabled }     pause / resume
 *   DELETE  { companyId?, provider, confirm? }    disconnect
 *
 * Connecting is a browser redirect flow and lives in /api/auth/google and
 * /api/auth/microsoft. Tenant admin only, like the Google integration route this
 * generalises.
 */

const provider = z.enum(STORAGE_PROVIDERS);
const workspace = z.object({ companyId: z.string().uuid().nullish() });

const putSchema = workspace.and(z.discriminatedUnion('action', [
  z.object({ action: z.literal('use'), provider }),
  z.object({ action: z.literal('same_as_personal') }),
  z.object({ action: z.literal('retry_migration') }),
  z.object({ action: z.literal('dismiss_remaining') }),
  z.object({ action: z.literal('delete_old_data'), cleanupId: z.string().uuid() }),
  z.object({ action: z.literal('skip_old_data'), cleanupId: z.string().uuid() }),
  z.object({ action: z.literal('dismiss_old_data'), cleanupId: z.string().uuid() }),
]));
const patchSchema = workspace.and(z.object({ provider, enabled: z.boolean() }));
const deleteSchema = workspace.and(z.object({ provider, confirm: z.boolean().optional() }));

async function requireTenantAdmin(req: Request) {
  const user = await getUserFromRequest(req);
  if (!user) return { user: null, response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  if (user.role !== 'TENANT_ADMIN') return { user: null, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) };
  const trialGate = requireTrialNotEnded(user);
  if (trialGate) return { user: null, response: trialGate };
  return { user, response: null };
}

/** A company id from the caller is proven against the tenant before anything uses it. */
async function resolveCompany(tenantId: string, companyId: string | null | undefined) {
  if (!companyId) return { ok: true as const, companyId: null };
  const company = await companyOfTenant(tenantId, companyId);
  if (!company) return { ok: false as const, response: NextResponse.json({ error: 'Company not found' }, { status: 404 }) };
  return { ok: true as const, companyId: company.id };
}

function respond(result: ManageResult, extra: Record<string, unknown> = {}) {
  if (result.ok) return NextResponse.json({ success: true, ...extra, ...(result.revoked !== undefined ? { revoked: result.revoked } : {}) });
  const status = result.code === 'NOT_FOUND' ? 404 : 409;
  return NextResponse.json(
    { success: false, status: result.code, error: result.message, message: result.message, holds: result.holds },
    { status },
  );
}

export async function GET(req: Request) {
  try {
    const { user, response } = await requireTenantAdmin(req);
    if (!user) return response;
    const ws = await resolveCompany(user.tenantId, new URL(req.url).searchParams.get('companyId'));
    if (!ws.ok) return ws.response;

    // Also resumes a delete whose runner died with a restart.
    await resumeStaleCleanups({ tenantId: user.tenantId, actor: user, req });

    return NextResponse.json({
      success: true,
      storage: await getWorkspaceStorageStatus(user.tenant, ws.companyId),
      // Files a move left on an old drive, and whether they were deleted.
      oldData: await listCleanups(user.tenantId, ws.companyId),
      // Also resumes a move whose runner died with a restart.
      migration: await getMigrationStatus({ tenantId: user.tenantId, actor: user, req }),
      allowance: await getMigrationAllowance(user.tenantId),
      leftBehind: await getLeftBehind(user.tenantId, ws.companyId),
      // For a work or school admin who has to approve the app once.
      oneDriveAdminConsentUrl: isOneDriveConfigured() ? oneDriveAdminConsentUrl(req) : null,
    });
  } catch (error) {
    return serverError(error, 'loading storage status');
  }
}

export async function PUT(req: Request) {
  try {
    const { user, response } = await requireTenantAdmin(req);
    if (!user) return response;
    const parsed = putSchema.safeParse(await req.json());
    if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
    const ws = await resolveCompany(user.tenantId, parsed.data.companyId);
    if (!ws.ok) return ws.response;

    if (parsed.data.action === 'skip_old_data') {
      const ok = await skipCleanup(user.tenantId, ws.companyId, parsed.data.cleanupId);
      return ok
        ? NextResponse.json({ success: true })
        : NextResponse.json({ success: false, error: 'Nothing to skip here.' }, { status: 404 });
    }

    if (parsed.data.action === 'dismiss_old_data') {
      const ok = await dismissCleanup(user.tenantId, ws.companyId, parsed.data.cleanupId);
      return ok
        ? NextResponse.json({ success: true })
        : NextResponse.json({ success: false, error: 'Nothing to close here.' }, { status: 404 });
    }

    if (parsed.data.action === 'delete_old_data') {
      // Files must not be moving while others are deleted: a move could point a record at one.
      if (await hasActiveMigration(user.tenantId)) {
        return NextResponse.json({
          success: false, status: 'MIGRATION_RUNNING',
          error: 'Your files are still being moved. Delete the old data once that finishes.',
          message: 'Your files are still being moved. Delete the old data once that finishes.',
        }, { status: 409 });
      }
      const started = await startCleanupDelete({
        tenantId: user.tenantId, companyId: ws.companyId, cleanupId: parsed.data.cleanupId, actor: user, req,
      });
      return started.ok
        ? NextResponse.json({ success: true })
        : NextResponse.json({ success: false, status: started.code, error: started.message, message: started.message }, { status: 409 });
    }

    // A switch must not start while old files are being deleted.
    if (await hasDeletingCleanup(user.tenantId)) {
      return NextResponse.json({
        success: false, status: 'CLEANUP_RUNNING',
        error: 'Your old drive data is being deleted. Try again when that finishes.',
        message: 'Your old drive data is being deleted. Try again when that finishes.',
      }, { status: 409 });
    }

    if (parsed.data.action === 'retry_migration') {
      const migration = await ensureMigration({ tenantId: user.tenantId, actor: user, req, workspace: ws.companyId });
      return NextResponse.json({ success: true, migration });
    }

    if (parsed.data.action === 'dismiss_remaining') {
      await dismissLeftBehind(user.tenantId, ws.companyId);
      return NextResponse.json({ success: true });
    }

    let result: ManageResult;
    if (parsed.data.action === 'same_as_personal') {
      if (!ws.companyId) return NextResponse.json({ error: 'Only a company can follow Personal.' }, { status: 400 });
      result = await followPersonalDrive(user, user.tenantId, ws.companyId, req);
    } else {
      result = await activateDrive(user, user.tenant, ws.companyId, parsed.data.provider, req);
    }

    // The switch only decides where NEW files go; moving the existing ones and
    // unlinking the old drive is a background job the card then watches.
    if (result.ok && result.left) {
      const migration = await ensureMigration({
        tenantId: user.tenantId, actor: user, req, leave: result.left, workspace: ws.companyId, newSwitch: true,
      });
      return respond(result, { migration });
    }
    return respond(result);
  } catch (error) {
    return serverError(error, 'changing the storage drive');
  }
}

export async function PATCH(req: Request) {
  try {
    const { user, response } = await requireTenantAdmin(req);
    if (!user) return response;
    const parsed = patchSchema.safeParse(await req.json());
    if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
    const ws = await resolveCompany(user.tenantId, parsed.data.companyId);
    if (!ws.ok) return ws.response;

    return respond(await setDriveEnabled(user.tenant, ws.companyId, parsed.data.provider, parsed.data.enabled));
  } catch (error) {
    return serverError(error, 'updating the storage drive');
  }
}

export async function DELETE(req: Request) {
  try {
    const { user, response } = await requireTenantAdmin(req);
    if (!user) return response;
    const parsed = deleteSchema.safeParse(await req.json());
    if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
    const ws = await resolveCompany(user.tenantId, parsed.data.companyId);
    if (!ws.ok) return ws.response;

    if (await hasDeletingCleanup(user.tenantId)) {
      return NextResponse.json({
        success: false, status: 'CLEANUP_RUNNING',
        error: 'Your old drive data is being deleted. Disconnect once that finishes.',
        message: 'Your old drive data is being deleted. Disconnect once that finishes.',
      }, { status: 409 });
    }

    // A drive that files are being moved off must stay connected until the move ends.
    if (await hasActiveMigration(user.tenantId)) {
      return NextResponse.json({
        success: false,
        status: 'MIGRATION_RUNNING',
        error: 'Your files are being moved to the new drive. Disconnect once that finishes.',
        message: 'Your files are being moved to the new drive. Disconnect once that finishes.',
      }, { status: 409 });
    }

    return respond(
      await disconnectDrive(user, user.tenant, ws.companyId, parsed.data.provider, parsed.data.confirm === true, req),
    );
  } catch (error) {
    return serverError(error, 'disconnecting the storage drive');
  }
}
