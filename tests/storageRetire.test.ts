import { describe, it, expect, vi, beforeEach } from 'vitest';

/** After a move, only a drive the move emptied — and that no workspace writes to — is unlinked. */

const disconnectDrive = vi.fn(async () => ({ ok: true }));
const getWriteTarget = vi.fn();
const countHeldBy = vi.fn();
const hasOpenCleanup = vi.fn(async (..._a: any[]) => false);
const settleAfterCleanRun = vi.fn(async (..._a: any[]) => {});
let drives: any[];
let workspaces: any[];

vi.mock('@/lib/db', () => ({
  withTenant: async (_t: string, cb: any) => cb({
    query: { storageConnections: { findFirst: async () => ({ id: 'conn-1' }) } },
  }),
  db: {},
}));
vi.mock('next/server', () => ({ after: (fn: any) => fn() }));
vi.mock('@/lib/storageDrives/connections', () => ({ getWriteTarget: (...a: any[]) => getWriteTarget(...a) }));
vi.mock('@/lib/storageDrives/manage', () => ({ disconnectDrive: (...a: any[]) => (disconnectDrive as any)(...a) }));
vi.mock('@/lib/storageDrives/cleanup', () => ({
  hasOpenCleanup: (...a: any[]) => hasOpenCleanup(...a),
  settleAfterCleanRun: (...a: any[]) => settleAfterCleanRun(...a),
}));
vi.mock('@/lib/storageDrives/status', () => ({ countHeldBy: (...a: any[]) => countHeldBy(...a) }));
vi.mock('@/lib/storageDrives/migrate', () => ({
  loadTenant: async () => ({ id: 't1' }),
  listWorkspaces: async () => workspaces,
  linkedDrives: async () => drives,
  migrateTenantFiles: vi.fn(),
  PERSONAL_SCOPE: 'personal',
}));
vi.mock('@/lib/audit', () => ({ ACTIONS: { storage: {} }, auditSentence: () => '', writeAudit: vi.fn() }));

import { retireEmptied } from '@/lib/storageDrives/migrationJob';

const actor = { id: 'u1', tenantId: 't1' };
const req = new Request('https://x.test');
const GOOGLE = { key: 'null:google_drive', provider: 'google_drive', companyId: null };
const ONEDRIVE = { key: 'null:onedrive', provider: 'onedrive', companyId: null };

beforeEach(() => {
  vi.clearAllMocks();
  workspaces = [{ companyId: null }];
  drives = [GOOGLE, ONEDRIVE];
  getWriteTarget.mockResolvedValue({ scopeCompanyId: null, provider: 'onedrive' });
  countHeldBy.mockResolvedValue({ documents: 0, stores: 0 });
  hasOpenCleanup.mockResolvedValue(false);
});

describe('retireEmptied', () => {
  it('unlinks the drive the files were moved off once it holds nothing', async () => {
    const retired = await retireEmptied({ actor, tenantId: 't1', sourceKeys: new Set(['null:google_drive']), leave: null, req });
    expect(retired).toEqual(['google_drive']);
    expect(disconnectDrive).toHaveBeenCalledWith(actor, { id: 't1' }, null, 'google_drive', false, req);
  });

  it('keeps a drive that still holds files', async () => {
    countHeldBy.mockResolvedValue({ documents: 2, stores: 0 });
    const retired = await retireEmptied({ actor, tenantId: 't1', sourceKeys: new Set(['null:google_drive']), leave: null, req });
    expect(retired).toEqual([]);
    expect(disconnectDrive).not.toHaveBeenCalled();
  });

  it('never unlinks a drive a workspace still writes to', async () => {
    const retired = await retireEmptied({ actor, tenantId: 't1', sourceKeys: new Set(['null:onedrive', 'null:google_drive']), leave: null, req });
    expect(retired).toEqual(['google_drive']);
    expect(disconnectDrive).not.toHaveBeenCalledWith(actor, expect.anything(), null, 'onedrive', false, req);
  });

  it('keeps the sign-in of a drive whose old files the admin can still delete', async () => {
    hasOpenCleanup.mockResolvedValue(true);
    const retired = await retireEmptied({ actor, tenantId: 't1', sourceKeys: new Set(['null:google_drive']), leave: null, req });
    expect(retired).toEqual([]);
    expect(hasOpenCleanup).toHaveBeenCalledWith('t1', 'null:google_drive');
    expect(disconnectDrive).not.toHaveBeenCalled();
  });

  it('unlinks an account the admin switched away from — by its own row, never the live one — once it holds nothing', async () => {
    const OLD = { key: 'null:onedrive:old-row', provider: 'onedrive', companyId: null, connectionId: 'old-row', replaced: true };
    drives = [OLD, ONEDRIVE];
    // OneDrive is still what Personal writes to: the live account must stay.
    const retired = await retireEmptied({ actor, tenantId: 't1', sourceKeys: new Set(), leave: null, req });
    expect(retired).toEqual(['onedrive']);
    expect(disconnectDrive).toHaveBeenCalledTimes(1);
    expect(disconnectDrive).toHaveBeenCalledWith(actor, { id: 't1' }, null, 'onedrive', false, req, { connectionId: 'old-row' });
    expect(countHeldBy).toHaveBeenCalledWith('t1', 'old-row');
  });

  it('keeps a switched-away account that still holds files, or whose old data can still be deleted', async () => {
    drives = [{ key: 'null:onedrive:old-row', provider: 'onedrive', companyId: null, connectionId: 'old-row', replaced: true }, ONEDRIVE];
    countHeldBy.mockResolvedValue({ documents: 1, stores: 0 });
    expect(await retireEmptied({ actor, tenantId: 't1', sourceKeys: new Set(), leave: null, req })).toEqual([]);
    countHeldBy.mockResolvedValue({ documents: 0, stores: 0 });
    hasOpenCleanup.mockResolvedValue(true);
    expect(await retireEmptied({ actor, tenantId: 't1', sourceKeys: new Set(), leave: null, req })).toEqual([]);
    expect(hasOpenCleanup).toHaveBeenCalledWith('t1', 'null:onedrive:old-row');
    expect(disconnectDrive).not.toHaveBeenCalled();
  });

  it('leaves alone a drive the move never read from (one kept connected on purpose)', async () => {
    const retired = await retireEmptied({ actor, tenantId: 't1', sourceKeys: new Set(), leave: null, req });
    expect(retired).toEqual([]);
  });

  it('unlinks the drive a switch just left even when it held no files at all', async () => {
    const retired = await retireEmptied({ actor, tenantId: 't1', sourceKeys: new Set(), leave: { provider: 'google_drive', companyId: null }, req });
    expect(retired).toEqual(['google_drive']);
  });

  it("does not unlink Personal's drive because a company stopped using it", async () => {
    workspaces = [{ companyId: null }, { companyId: 'c1' }];
    getWriteTarget.mockImplementation(async (_t: string, companyId: string | null) =>
      companyId ? { scopeCompanyId: 'c1', provider: 'onedrive' } : { scopeCompanyId: null, provider: 'google_drive' });
    drives = [GOOGLE, { key: 'c1:onedrive', provider: 'onedrive', companyId: 'c1' }];

    const retired = await retireEmptied({ actor, tenantId: 't1', sourceKeys: new Set(['null:google_drive']), leave: { provider: 'google_drive', companyId: null }, req });

    expect(retired).toEqual([]);
  });
});
