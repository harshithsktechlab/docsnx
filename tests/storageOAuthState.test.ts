import { describe, it, expect, beforeEach } from 'vitest';
import jwt from 'jsonwebtoken';

/**
 * The signed `state` for connecting an extra drive. Identity travels in it (the
 * session cookie is withheld on the redirect back), so what it will and will not
 * be accepted as is the security boundary of the callback.
 */

const { signStorageOAuthState, verifyStorageOAuthState } = await import('@/lib/storageDrives/oauthState');
const { signOAuthState, verifyOAuthState } = await import('@/lib/googleDrive');

const base = {
  tenantId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222',
  returnTo: '/settings', provider: 'onedrive' as const, companyId: null, activate: true,
};

beforeEach(() => { process.env.JWT_SECRET = 'test-secret-for-state'; });

describe('storage OAuth state', () => {
  it('round-trips the workspace, provider and activate flag', () => {
    const s = verifyStorageOAuthState(signStorageOAuthState({ ...base, companyId: 'c-1', activate: false }))!;
    expect(s).toMatchObject({ provider: 'onedrive', companyId: 'c-1', activate: false, tenantId: base.tenantId });
  });

  it('defaults to activating, and to Personal', () => {
    const s = verifyStorageOAuthState(signStorageOAuthState(base))!;
    expect(s.activate).toBe(true);
    expect(s.companyId).toBeNull();
  });

  it('is NOT accepted as the original Google state, and that is not accepted as this', () => {
    expect(verifyOAuthState(signStorageOAuthState(base))).toBeNull();
    const google = signOAuthState({ tenantId: base.tenantId, userId: base.userId, returnTo: '/settings' });
    expect(verifyStorageOAuthState(google)).toBeNull();
  });

  it('is not satisfied by a 7-day session token signed with the same secret', () => {
    const session = jwt.sign({ userId: base.userId, tenantId: base.tenantId }, process.env.JWT_SECRET!, { expiresIn: '7d' });
    expect(verifyStorageOAuthState(session)).toBeNull();
  });

  it('rejects a tampered, expired or unsigned state', () => {
    const good = signStorageOAuthState(base);
    expect(verifyStorageOAuthState(good.slice(0, -2) + 'xx')).toBeNull();
    expect(verifyStorageOAuthState(jwt.sign({ ...base, typ: 'storage_oauth_state' }, process.env.JWT_SECRET!, { expiresIn: -10 }))).toBeNull();
    expect(verifyStorageOAuthState(jwt.sign({ ...base, typ: 'storage_oauth_state' }, 'a-different-secret'))).toBeNull();
    expect(verifyStorageOAuthState(null)).toBeNull();
  });

  it('rejects a provider this app does not know', () => {
    const forged = jwt.sign({ ...base, provider: 'dropbox', typ: 'storage_oauth_state' }, process.env.JWT_SECRET!, { expiresIn: '5m' });
    expect(verifyStorageOAuthState(forged)).toBeNull();
  });

  it('turns an off-site returnTo into a safe internal path', () => {
    const s = verifyStorageOAuthState(signStorageOAuthState({ ...base, returnTo: 'https://evil.example/x' }))!;
    expect(s.returnTo).toBe('/dashboard');
  });
});
