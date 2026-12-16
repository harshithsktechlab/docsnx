import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Resolving a workspace or a stored object to a ready drive.
 *
 * The rule under test: a WRITE asks the workspace; a READ (or replace, or
 * delete) of something already stored asks the OBJECT. A drive that is paused
 * or no longer the active one must still serve what it already holds.
 */

let target: any;
let rows: Record<string, any>;
const googleCtx = { drive: { __google: true }, folderId: 'g-root' };

vi.mock('@/lib/storageDrives/connections', () => ({
  getWriteTarget: vi.fn(async () => target),
  findConnection: vi.fn(async (_t: string, company: string | null, provider: string) =>
    Object.values(rows).find((r: any) => (r.companyId ?? null) === company && r.provider === provider) ?? null),
  getConnectionById: vi.fn(async (_t: string, id: string) => rows[id] ?? null),
  persistConnectionRoot: vi.fn(async () => undefined),
  persistConnectionTokens: vi.fn(async () => undefined),
}));
vi.mock('@/lib/db', () => ({ db: {}, withTenant: async (_t: string, cb: any) => cb({}) }));

vi.mock('@/lib/googleDrive', async (orig) => {
  const real: any = await orig();
  return { ...real, getTenantDriveContext: vi.fn(async () => googleCtx) };
});

const od = { ensureRoot: vi.fn(async (_s: any, cached: string | null) => cached ?? 'od-root-new') };
vi.mock('@/lib/oneDrive', async (orig) => {
  const real: any = await orig();
  return { ...real, ensureOneDriveRoot: (s: any, c: any) => od.ensureRoot(s, c) };
});

const { resolveWriteStorage, resolveStorageForObject } = await import('@/lib/storageDrives/resolve');
const { serializeOneDriveTokens } = await import('@/lib/oneDrive');
const connections = await import('@/lib/storageDrives/connections');

const T = '11111111-1111-4111-8111-111111111111';
const C = '22222222-2222-4222-8222-222222222222';
const OD = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const TENANT = { id: T, googleDriveTokens: 'x' } as any;

const odRow = (over: any = {}) => ({
  id: OD, tenantId: T, companyId: null, provider: 'onedrive', enabled: true, status: 'active', rootFolderId: 'od-root',
  tokens: serializeOneDriveTokens({ access_token: 'a', refresh_token: 'r', expiry_date: Date.now() + 3.6e6, scope: 'Files.ReadWrite' }), ...over,
});

beforeEach(() => {
  target = { scopeCompanyId: null, provider: 'google_drive' };
  rows = {};
  vi.clearAllMocks();
});

describe('resolveWriteStorage', () => {
  it('Personal on Google uses the tenant\'s own grant and stamps NO connection id', async () => {
    const ctx = await resolveWriteStorage(TENANT, null);
    expect(ctx.provider).toBe('google_drive');
    expect(ctx.connectionId).toBeNull();
    expect(ctx.rootFolderId).toBe('g-root');
  });

  it('Personal on OneDrive uses the connection row and stamps ITS id', async () => {
    target = { scopeCompanyId: null, provider: 'onedrive' };
    rows[OD] = odRow();
    const ctx = await resolveWriteStorage(TENANT, null);
    expect(ctx).toMatchObject({ provider: 'onedrive', connectionId: OD, rootFolderId: 'od-root' });
  });

  it('a company\'s own drive is looked up under the COMPANY, not Personal', async () => {
    target = { scopeCompanyId: C, provider: 'onedrive' };
    rows[OD] = odRow({ companyId: C });
    await resolveWriteStorage(TENANT, C);
    expect(connections.findConnection).toHaveBeenCalledWith(T, C, 'onedrive');
  });

  it('refuses, as NOT_CONNECTED, to write to a drive that is selected but not connected', async () => {
    target = { scopeCompanyId: null, provider: 'onedrive' };
    await expect(resolveWriteStorage(TENANT, null)).rejects.toMatchObject({ code: 'DRIVE_NOT_CONNECTED' });
  });

  it('refuses to write to a PAUSED drive', async () => {
    target = { scopeCompanyId: null, provider: 'onedrive' };
    rows[OD] = odRow({ enabled: false });
    await expect(resolveWriteStorage(TENANT, null)).rejects.toMatchObject({ code: 'DRIVE_NOT_CONNECTED' });
  });

  it('refuses a grant that lacks file access, naming no secret', async () => {
    target = { scopeCompanyId: null, provider: 'onedrive' };
    rows[OD] = odRow({
      tokens: serializeOneDriveTokens({ access_token: 'a', refresh_token: 'r', expiry_date: 1, scope: 'User.Read' }),
    });
    await expect(resolveWriteStorage(TENANT, null)).rejects.toMatchObject({ code: 'DRIVE_NOT_CONNECTED' });
  });

  it('caches a newly resolved root on the row so the next call does not search again', async () => {
    target = { scopeCompanyId: null, provider: 'onedrive' };
    rows[OD] = odRow({ rootFolderId: null });
    await resolveWriteStorage(TENANT, null);
    expect(connections.persistConnectionRoot).toHaveBeenCalledWith(T, OD, 'od-root-new');
  });
});

describe('resolveStorageForObject', () => {
  it('no connection id means the tenant\'s own Google grant, whatever the workspace writes to now', async () => {
    target = { scopeCompanyId: null, provider: 'onedrive' };
    const ctx = await resolveStorageForObject(TENANT, null);
    expect(ctx.provider).toBe('google_drive');
    expect(connections.getWriteTarget).not.toHaveBeenCalled();
  });

  it('a PAUSED drive still serves what it already holds', async () => {
    rows[OD] = odRow({ enabled: false });
    expect(await resolveStorageForObject(TENANT, OD)).toMatchObject({ provider: 'onedrive', connectionId: OD });
  });

  it('a disconnected drive reports NOT_CONNECTED (reconnect it to open those files), never a silent miss', async () => {
    rows[OD] = odRow({ tokens: null, status: 'disconnected' });
    await expect(resolveStorageForObject(TENANT, OD)).rejects.toMatchObject({ code: 'DRIVE_NOT_CONNECTED' });
  });

  it('a connection that no longer exists is NOT_CONNECTED, not "the tenant\'s Google"', async () => {
    await expect(resolveStorageForObject(TENANT, OD)).rejects.toMatchObject({ code: 'DRIVE_NOT_CONNECTED' });
  });
});
