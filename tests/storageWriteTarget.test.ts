import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Which drive a workspace WRITES to.
 *
 *   Personal                    → tenants.personal_storage_provider
 *   company, "same as Personal" → whatever Personal writes to right now
 *   company, "own"              → the company's own drive and provider
 *
 * "Same as Personal" is a FOLLOW, not a copy: switch Personal and every company
 * that follows it switches with it.
 */

let tenantRow: any;
let companyRow: any;
let connRows: any[];

vi.mock('@/lib/db', () => ({
  db: {},
  withTenant: async (_t: string, cb: any) =>
    cb({
      query: {
        tenants: { findFirst: async () => tenantRow },
        companies: { findFirst: async () => companyRow },
        storageConnections: { findFirst: async () => connRows[0] },
      },
    }),
}));

const { getWriteTarget, getPersonalProvider } = await import('@/lib/storageDrives/connections');
const { getStorageReadiness, notReadyMessage } = await import('@/lib/storageDrives/readiness');
const { serializeOneDriveTokens } = await import('@/lib/oneDrive');
const { serializeDriveTokens } = await import('@/lib/googleDrive');

const T = '11111111-1111-4111-8111-111111111111';
const C = '22222222-2222-4222-8222-222222222222';

beforeEach(() => {
  tenantRow = { personalStorageProvider: 'google_drive' };
  companyRow = { storageSource: 'personal', storageProvider: null };
  connRows = [];
});

describe('getWriteTarget', () => {
  it('Personal defaults to Google', async () => {
    expect(await getWriteTarget(T, null)).toEqual({ scopeCompanyId: null, provider: 'google_drive' });
  });

  it('Personal on OneDrive', async () => {
    tenantRow = { personalStorageProvider: 'onedrive' };
    expect(await getWriteTarget(T, null)).toEqual({ scopeCompanyId: null, provider: 'onedrive' });
  });

  it('an unrecognised stored value falls back to Google rather than to nothing', async () => {
    tenantRow = { personalStorageProvider: 'dropbox' };
    expect(await getPersonalProvider(T)).toBe('google_drive');
  });

  it('a company on "same as Personal" FOLLOWS Personal when Personal switches', async () => {
    expect((await getWriteTarget(T, C)).provider).toBe('google_drive');
    tenantRow = { personalStorageProvider: 'onedrive' };
    expect(await getWriteTarget(T, C)).toEqual({ scopeCompanyId: null, provider: 'onedrive' });
  });

  it('a company with its OWN drive ignores Personal entirely', async () => {
    tenantRow = { personalStorageProvider: 'google_drive' };
    companyRow = { storageSource: 'own', storageProvider: 'onedrive' };
    expect(await getWriteTarget(T, C)).toEqual({ scopeCompanyId: C, provider: 'onedrive' });
  });

  it('"own" with no recognisable provider is not trusted — it follows Personal instead', async () => {
    companyRow = { storageSource: 'own', storageProvider: null };
    expect((await getWriteTarget(T, C)).scopeCompanyId).toBeNull();
  });

  it('a company that is not found follows Personal', async () => {
    companyRow = undefined;
    expect((await getWriteTarget(T, C)).scopeCompanyId).toBeNull();
  });
});

describe('getStorageReadiness', () => {
  const googleTenant = (over: any = {}) => ({
    id: T, googleDriveEnabled: true, googleDriveTokens: serializeDriveTokens({ refresh_token: 'r', scope: 'https://www.googleapis.com/auth/drive.file' }), ...over,
  });
  const odTokens = (scope = 'Files.ReadWrite') => serializeOneDriveTokens({ access_token: 'a', refresh_token: 'r', expiry_date: 1, scope });

  it('Personal on Google: ready only with a stored, enabled grant that carries the scope', async () => {
    expect(await getStorageReadiness(googleTenant(), null)).toMatchObject({ ready: true, provider: 'google_drive' });
    expect(await getStorageReadiness(googleTenant({ googleDriveTokens: null }), null)).toMatchObject({ ready: false, reason: 'not_connected' });
    expect(await getStorageReadiness(googleTenant({ googleDriveEnabled: false }), null)).toMatchObject({ ready: false, reason: 'paused' });
    expect(await getStorageReadiness(googleTenant({
      googleDriveTokens: serializeDriveTokens({ refresh_token: 'r', scope: 'email' }),
    }), null)).toMatchObject({ ready: false, reason: 'scope_missing' });
  });

  it('Personal on OneDrive: judged by the connection row, NOT by the tenant\'s old Google grant', async () => {
    tenantRow = { personalStorageProvider: 'onedrive' };
    // A perfectly good Google grant must not make a OneDrive workspace "ready".
    expect(await getStorageReadiness(googleTenant(), null)).toMatchObject({ ready: false, provider: 'onedrive', reason: 'not_connected' });

    connRows = [{ tokens: odTokens(), enabled: true, status: 'active', provider: 'onedrive' }];
    expect(await getStorageReadiness(googleTenant({ googleDriveTokens: null }), null)).toMatchObject({ ready: true, provider: 'onedrive' });
  });

  it('a OneDrive grant without file access is "scope missing", a paused one "paused", a wiped one "not connected"', async () => {
    tenantRow = { personalStorageProvider: 'onedrive' };
    connRows = [{ tokens: odTokens('User.Read'), enabled: true, status: 'active' }];
    expect(await getStorageReadiness(googleTenant(), null)).toMatchObject({ reason: 'scope_missing' });
    connRows = [{ tokens: odTokens(), enabled: false, status: 'active' }];
    expect(await getStorageReadiness(googleTenant(), null)).toMatchObject({ reason: 'paused' });
    connRows = [{ tokens: null, enabled: false, status: 'disconnected' }];
    expect(await getStorageReadiness(googleTenant(), null)).toMatchObject({ reason: 'not_connected' });
  });

  it('a company with its own drive is judged by ITS connection, not Personal\'s', async () => {
    companyRow = { storageSource: 'own', storageProvider: 'onedrive' };
    expect(await getStorageReadiness(googleTenant(), C)).toMatchObject({ ready: false, provider: 'onedrive', reason: 'not_connected' });
    connRows = [{ tokens: odTokens(), enabled: true, status: 'active' }];
    expect(await getStorageReadiness(googleTenant({ googleDriveTokens: null }), C)).toMatchObject({ ready: true });
  });

  it('names the drive actually in play in the message', () => {
    expect(notReadyMessage({ ready: false, provider: 'onedrive', reason: 'not_connected' })).toContain('OneDrive');
    expect(notReadyMessage({ ready: false, provider: 'google_drive', reason: 'paused' })).toContain('Google Drive');
  });
});
