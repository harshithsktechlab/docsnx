import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The mailbox callback arrives as a cross-site redirect, so a SameSite=Strict
 * session cookie is NOT sent with it. Everything here therefore runs with no
 * session: the person is known from the signed `state` alone.
 */
const loadAuthUser = vi.fn();
const hasCompanyAccess = vi.fn();
const saveConnectedMailbox = vi.fn();

vi.mock('@/lib/auth', () => ({
  getUserFromRequest: vi.fn(async () => null),
  loadAuthUser: (id: string) => loadAuthUser(id),
  hasCompanyAccess: (...args: unknown[]) => hasCompanyAccess(...args),
  hasPersonalAccess: () => true,
}));
vi.mock('@/lib/db', () => ({
  db: {},
  withTenant: vi.fn(async (_tenant: string, run: (tx: unknown) => unknown) => run({})),
}));
vi.mock('@/lib/emailSync/shares', () => ({
  saveConnectedMailbox: (...args: unknown[]) => saveConnectedMailbox(...args),
}));
vi.mock('@/lib/audit', () => ({ writeAudit: vi.fn(), ACTIONS: { email_sync: {} }, auditSentence: vi.fn() }));
vi.mock('@/lib/appUrl', () => ({
  getAppBaseUrl: () => 'https://dev.example.test',
  isAllowedAppOrigin: () => true,
}));
vi.mock('@/lib/emailSync/oauthState', () => ({
  verifyEmailOAuthState: () => ({ tenantId: 't1', userId: 'u1', provider: 'gmail', companyId: 'c1' }),
}));
vi.mock('@/lib/emailSync/gmail', () => ({
  gmailExchangeCode: vi.fn(async () => ({ accessToken: 'a', refreshToken: 'r', scope: 's' })),
  gmailHasReadScope: () => true,
  gmailAccountEmail: vi.fn(async () => 'someone@example.test'),
}));
vi.mock('@/lib/emailSync/outlook', () => ({}));
vi.mock('@/lib/emailSync/connections', () => ({ sealRefreshToken: () => 'sealed' }));
vi.mock('@/lib/emailSync/sync', () => ({ syncConnection: vi.fn(async () => undefined) }));

import { GET } from '../src/app/api/email-sync/callback/[provider]/route';

const landing = async () => {
  const res = await GET(
    new Request('https://dev.example.test/api/email-sync/callback/gmail?state=x&code=y'),
    { params: Promise.resolve({ provider: 'gmail' }) },
  );
  return new URL(res.headers.get('location')!);
};

describe('mailbox callback from a business workspace, without the session cookie', () => {
  beforeEach(() => {
    loadAuthUser.mockReset().mockResolvedValue({ id: 'u1', tenantId: 't1', role: 'STANDARD' });
    hasCompanyAccess.mockReset().mockResolvedValue(true);
    saveConnectedMailbox.mockReset().mockResolvedValue({ row: { id: 'conn-1' }, addedHere: false });
  });

  it('connects, and returns to Settings in that workspace', async () => {
    const url = await landing();
    expect(url.pathname).toBe('/settings');
    expect(url.searchParams.get('email_sync')).toBe('connected');
    expect(url.searchParams.get('company')).toBe('c1');
  });

  it('says so when the mailbox was already connected and is now used here too', async () => {
    saveConnectedMailbox.mockResolvedValue({ row: { id: 'conn-1' }, addedHere: true });
    expect((await landing()).searchParams.get('email_sync')).toBe('shared');
    expect(saveConnectedMailbox.mock.calls[0][2]).toBe('c1');
  });

  it('still refuses someone who lost access to the company', async () => {
    hasCompanyAccess.mockResolvedValue(false);
    expect((await landing()).searchParams.get('email_sync')).toBe('forbidden');
  });

  it('still refuses an account that can no longer sign in', async () => {
    loadAuthUser.mockResolvedValue(null);
    expect((await landing()).searchParams.get('email_sync')).toBe('forbidden');
  });
});
