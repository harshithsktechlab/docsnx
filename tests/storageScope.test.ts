import { describe, it, expect, vi, beforeEach } from 'vitest';

/** Which workspaces a drive switch can change the destination of. */

let followingRows: Array<{ id: string }>;

vi.mock('@/lib/db', () => ({
  withTenant: async (_t: string, cb: any) => cb({
    select: () => ({ from: () => ({ where: async () => followingRows }) }),
  }),
  db: {},
}));
vi.mock('next/server', () => ({ after: (fn: any) => fn() }));
vi.mock('@/lib/storageDrives/connections', () => ({ getWriteTarget: vi.fn() }));
vi.mock('@/lib/storageDrives/manage', () => ({ disconnectDrive: vi.fn() }));
vi.mock('@/lib/storageDrives/status', () => ({ countHeldBy: vi.fn() }));
vi.mock('@/lib/audit', () => ({ ACTIONS: { storage: {} }, auditSentence: () => '', writeAudit: vi.fn() }));
vi.mock('@/lib/storageDrives/migrate', async () => {
  const real = await vi.importActual<any>('@/lib/storageDrives/migrate').catch(() => null);
  return {
    loadTenant: vi.fn(), listWorkspaces: vi.fn(), linkedDrives: vi.fn(), migrateTenantFiles: vi.fn(),
    PERSONAL_SCOPE: 'personal',
    inScope: real?.inScope,
  };
});

import { mergeScopes, workspacesAffectedBy } from '@/lib/storageDrives/migrationJob';

beforeEach(() => { followingRows = []; });

describe('workspacesAffectedBy', () => {
  it("a company's switch touches only that company", async () => {
    expect(await workspacesAffectedBy('t1', 'c1')).toEqual(['c1']);
  });

  it("Personal's switch touches Personal and the companies that follow it", async () => {
    followingRows = [{ id: 'c2' }, { id: 'c3' }];
    expect(await workspacesAffectedBy('t1', null)).toEqual(['personal', 'c2', 'c3']);
  });

  it('Personal alone when no company follows it', async () => {
    expect(await workspacesAffectedBy('t1', null)).toEqual(['personal']);
  });
});

describe('mergeScopes', () => {
  it('joins what two requests asked for, once each', () => {
    expect(mergeScopes(['c1', 'personal'], ['c1', 'c2'])).toEqual(['c1', 'personal', 'c2']);
  });

  it('everything wins over a narrower ask, from either side', () => {
    expect(mergeScopes(null, ['c1'])).toBeNull();
    expect(mergeScopes(['c1'], undefined)).toBeNull();
  });
});
