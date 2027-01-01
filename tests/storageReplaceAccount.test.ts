import { describe, it, expect, vi, beforeEach } from 'vitest';

/** "Switch account": a second account of the same provider, kept beside the first so files can be moved across. */

const findConnection = vi.fn();
const saveConnection = vi.fn(async () => ({ id: 'saved' }));
const replaceConnection = vi.fn(async () => ({ id: 'new-row' }));
const activateProvider = vi.fn();
const ensureMigration = vi.fn(async () => ({}));

vi.mock('@/lib/db', () => ({ withTenant: async (_t: string, cb: any) => cb({}), db: {} }));
vi.mock('@/lib/audit', () => ({ ACTIONS: { onedrive: { connect: 'x' }, google_drive: { connect: 'y' } }, auditSentence: (_v: string, s: any) => s.note ?? '', writeAudit: vi.fn() }));
vi.mock('@/lib/googleDrive', () => ({ serializeDriveTokens: () => 'sealed-google' }));
vi.mock('@/lib/oneDrive', () => ({ serializeOneDriveTokens: () => 'sealed-onedrive' }));
vi.mock('@/lib/storageDrives/connections', () => ({
  activateProvider: (...a: any[]) => activateProvider(...a),
  findConnection: (...a: any[]) => findConnection(...a),
  getWriteTarget: async () => ({ scopeCompanyId: null, provider: 'onedrive' }),
  replaceConnection: (...a: any[]) => (replaceConnection as any)(...a),
  saveConnection: (...a: any[]) => (saveConnection as any)(...a),
}));
vi.mock('@/lib/storageDrives/migrationJob', () => ({ ensureMigration: (...a: any[]) => (ensureMigration as any)(...a) }));

import { saveGoogleDriveGrant, saveOneDriveGrant } from '@/lib/storageDrives/grant';

const initiator = { id: 'u1', tenantId: 't1', role: 'TENANT_ADMIN' };
const req = new Request('https://x.test');
const COMPANY = '55555555-5555-4555-8555-555555555555';
const live = { id: 'old-row', tokens: 'sealed', status: 'active', accountEmail: 'old@example.com' };
const base = { req, initiator, companyId: COMPANY, tokens: { refresh_token: 'r' } as any, activate: true };

beforeEach(() => {
  vi.clearAllMocks();
  findConnection.mockResolvedValue(live);
});

describe('switching to another OneDrive account', () => {
  it('keeps the old connection beside a new one and moves every workspace\'s files across', async () => {
    const outcome = await saveOneDriveGrant({ ...base, accountEmail: 'new@example.com', replace: true });
    expect(outcome).toBe('switched');
    expect(replaceConnection).toHaveBeenCalledWith('t1', COMPANY, 'onedrive', live, { sealedTokens: 'sealed-onedrive', accountEmail: 'new@example.com' });
    expect(saveConnection).not.toHaveBeenCalled();
    // Not switching provider, so no provider change and no "leave" drive.
    expect(activateProvider).not.toHaveBeenCalled();
    expect(ensureMigration).toHaveBeenCalledWith({ tenantId: 't1', actor: initiator, req, newSwitch: true });
  });

  it('treats the same account (any letter case) as a plain sign-in again: nothing replaced, nothing to move', async () => {
    const outcome = await saveOneDriveGrant({ ...base, accountEmail: 'OLD@example.com', replace: true });
    expect(outcome).toBe('same_account');
    expect(replaceConnection).not.toHaveBeenCalled();
    expect(saveConnection).toHaveBeenCalledTimes(1);
  });

  it('does not replace anything unless asked to', async () => {
    const outcome = await saveOneDriveGrant({ ...base, accountEmail: 'new@example.com' });
    expect(outcome).toBe('connected');
    expect(replaceConnection).not.toHaveBeenCalled();
    expect(findConnection).not.toHaveBeenCalled();
  });

  it('is an ordinary first connect when there was no account to switch from', async () => {
    findConnection.mockResolvedValue(null);
    const outcome = await saveOneDriveGrant({ ...base, accountEmail: 'new@example.com', replace: true });
    expect(outcome).toBe('connected');
    expect(replaceConnection).not.toHaveBeenCalled();
  });

  it('switches when the new account\'s email is unknown, rather than risk overwriting the old one', async () => {
    const outcome = await saveOneDriveGrant({ ...base, accountEmail: null, replace: true });
    expect(outcome).toBe('switched');
  });
});

describe("switching a company's Google account", () => {
  it('replaces the connection the same way', async () => {
    const outcome = await saveGoogleDriveGrant({ ...base, accountEmail: 'new@example.com', replace: true });
    expect(outcome).toBe('switched');
    expect(replaceConnection).toHaveBeenCalledTimes(1);
    expect(ensureMigration).toHaveBeenCalledTimes(1);
  });
});

describe('drive keys', () => {
  it('tells a replaced account from the live one of the same workspace and provider', async () => {
    const { driveKeyOfRow: real } = await vi.importActual<typeof import('@/lib/storageDrives/connections')>('@/lib/storageDrives/connections');
    const liveKey = real({ id: 'a', companyId: null, provider: 'onedrive', replacedAt: null });
    const oldKey = real({ id: 'b', companyId: null, provider: 'onedrive', replacedAt: new Date() });
    expect(liveKey).toBe('null:onedrive');
    expect(oldKey).toBe('null:onedrive:b');
    expect(oldKey).not.toBe(liveKey);
    // storage_cleanups.source_key is varchar(128): the longest key (company + connection uuids) must fit.
    const uuid = '16191043-803f-4636-b90d-baa84cb5eef1';
    expect(real({ id: uuid, companyId: uuid, provider: 'google_drive', replacedAt: new Date() }).length).toBeLessThanOrEqual(128);
  });
});
