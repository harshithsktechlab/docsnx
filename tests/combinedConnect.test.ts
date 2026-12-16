import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * One approval for drive and mail: what is offered, what is asked of the vendor,
 * and what is saved when only part of it is granted.
 */
const saveGoogle = vi.fn();
const saveOneDrive = vi.fn();
const connectMailbox = vi.fn(async (_a: any) => 'connected');
let grantedScope = '';
let user: any;

vi.mock('@/lib/auth', () => ({
  loadAuthUser: async () => user,
  getUserFromRequest: async () => null,
  hasCompanyAccess: async () => true,
  hasPersonalAccess: () => true,
}));
vi.mock('@/lib/googleDrive', async (original) => ({
  ...(await original<any>()),
  getGoogleOAuthClient: () => ({
    getToken: async () => ({ tokens: { scope: grantedScope, access_token: 'a', refresh_token: 'r' } }),
    setCredentials: () => {},
  }),
  fetchGoogleAccountEmail: async () => 'owner@gmail.com',
}));
vi.mock('@/lib/storageDrives/grant', () => ({
  saveGoogleDriveGrant: (a: any) => saveGoogle(a),
  saveOneDriveGrant: (a: any) => saveOneDrive(a),
}));
vi.mock('@/lib/storageDrives/connections', () => ({ companyOfTenant: async () => true }));
vi.mock('@/lib/emailSync/connect', () => ({ connectMailbox: (a: any) => connectMailbox(a) }));

import { offerFor } from '@/lib/connect/offer';
import { signCombinedState, verifyCombinedState } from '@/lib/connect/state';
import { finishCombinedConnect, MICROSOFT_COMBINED_SCOPES } from '@/lib/connect/finish';
import { signStorageOAuthState } from '@/lib/storageDrives/oauthState';
import { DRIVE_FILE_SCOPE } from '@/lib/googleDrive';

const GMAIL = 'https://www.googleapis.com/auth/gmail.readonly';
const base = { tenantId: 't1', userId: 'u1', companyId: null, returnTo: '/settings' };
const facts = { storageAllowed: true, hasDrive: false, mailAllowed: true, mailHere: false };

beforeEach(() => {
  process.env.JWT_SECRET = 'test-secret';
  user = { id: 'u1', tenantId: 't1', role: 'TENANT_ADMIN' };
  saveGoogle.mockClear();
  saveOneDrive.mockClear();
  connectMailbox.mockClear();
});

const finish = async (vendor: 'google' | 'microsoft', query: string) => {
  const res = await finishCombinedConnect(
    new Request(`http://localhost/cb?${query}`), { ...base, vendor },
  );
  return new URL(res.headers.get('location')!).searchParams;
};

describe('offerFor', () => {
  it('offers both on a fresh workspace, from either card', () => {
    expect(offerFor('storage', facts)).toEqual({ storage: true, mail: true });
    expect(offerFor('mail', facts)).toEqual({ mail: true, storage: true });
  });

  it('never offers storage from Email Sync when a drive is already in use', () => {
    expect(offerFor('mail', { ...facts, hasDrive: true }).storage).toBe(false);
  });

  it('offers a member mail only, and skips a mailbox already here', () => {
    expect(offerFor('mail', { ...facts, storageAllowed: false }).storage).toBe(false);
    expect(offerFor('storage', { ...facts, mailHere: true }).mail).toBe(false);
  });

  it('falls back to what was clicked when the options could not be read', () => {
    expect(offerFor('storage', null)).toEqual({ storage: true, mail: false });
    expect(offerFor('mail', null)).toEqual({ mail: true, storage: false });
  });
});

describe('combined state', () => {
  it('round-trips, and is not a drive-only state', () => {
    expect(verifyCombinedState(signCombinedState({ ...base, vendor: 'google' }))?.vendor).toBe('google');
    const driveOnly = signStorageOAuthState({ ...base, provider: 'google_drive', activate: true });
    expect(verifyCombinedState(driveOnly)).toBeNull();
  });
});

describe('finishCombinedConnect (Google)', () => {
  it('saves both when both boxes stayed ticked', async () => {
    grantedScope = `${DRIVE_FILE_SCOPE} ${GMAIL}`;
    const out = await finish('google', 'code=c');
    expect(out.get('google')).toBe('connected');
    expect(out.get('email_sync')).toBe('connected');
    expect(saveGoogle).toHaveBeenCalledTimes(1);
    expect(connectMailbox).toHaveBeenCalledWith(expect.objectContaining({ provider: 'gmail', refreshToken: 'r' }));
  });

  it('saves the drive alone when Gmail was unticked on Google’s screen', async () => {
    grantedScope = DRIVE_FILE_SCOPE;
    const out = await finish('google', 'code=c');
    expect(out.get('google')).toBe('connected');
    expect(out.get('email_sync')).toBe('missing_scope');
    expect(connectMailbox).not.toHaveBeenCalled();
  });

  it('saves the mailbox alone when the file permission was unticked', async () => {
    grantedScope = GMAIL;
    const out = await finish('google', 'code=c');
    expect(out.get('google')).toBe('missing_drive_scope');
    expect(out.get('email_sync')).toBe('connected');
    expect(saveGoogle).not.toHaveBeenCalled();
  });

  it('keeps the drive when the mailbox cannot be stored', async () => {
    grantedScope = `${DRIVE_FILE_SCOPE} ${GMAIL}`;
    connectMailbox.mockRejectedValueOnce(new Error('api down'));
    const out = await finish('google', 'code=c');
    expect(out.get('google')).toBe('connected');
    expect(out.get('email_sync')).toBe('error');
  });

  it('writes nothing for someone who is no longer an admin', async () => {
    user = { ...user, role: 'STANDARD' };
    const out = await finish('google', 'code=c');
    expect(out.get('google')).toBe('forbidden');
    expect(saveGoogle).not.toHaveBeenCalled();
    expect(connectMailbox).not.toHaveBeenCalled();
  });
});

describe('finishCombinedConnect (Microsoft)', () => {
  it('asks for file and mail access together', () => {
    expect(MICROSOFT_COMBINED_SCOPES.sort()).toEqual(['Files.ReadWrite', 'Mail.Read', 'User.Read', 'offline_access']);
  });

  it('says once that an admin must approve, and offers the drive alone', async () => {
    const out = await finish('microsoft', 'error=consent_required');
    expect(out.get('onedrive')).toBe('admin_approval');
    expect(out.get('combined')).toBe('failed');
    expect(out.has('email_sync')).toBe(false);
  });
});
