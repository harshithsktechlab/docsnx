import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getTableName } from 'drizzle-orm';

/**
 * Revoking at Google withdraws the app for the whole ACCOUNT, so a grant is only
 * revoked when no other stored grant could be on the same account.
 */

let connectionRows: Array<{ email: string | null }>;
let mailboxRows: Array<{ email: string | null }>;

vi.mock('@/lib/db', () => ({
  withTenant: async (_t: string, cb: any) => cb({
    select: () => ({
      from: (table: any) => ({
        where: async () => (getTableName(table) === 'email_connections' ? mailboxRows : connectionRows),
      }),
    }),
  }),
  db: {},
}));
vi.mock('@/lib/audit', () => ({ ACTIONS: {}, auditSentence: () => '', writeAudit: vi.fn() }));
vi.mock('@/lib/googleDrive', () => ({ revokeDriveTokens: vi.fn() }));
vi.mock('@/lib/vault/storeCache', () => ({ flushTenant: vi.fn() }));
vi.mock('@/lib/storageDrives/connections', () => ({
  activateProvider: vi.fn(), findConnection: vi.fn(), followPersonal: vi.fn(), getWriteTarget: vi.fn(),
}));
vi.mock('@/lib/storageDrives/status', () => ({ countHeldBy: vi.fn() }));

import { sharesGoogleAccount } from '@/lib/storageDrives/manage';

const tenant = (over: any = {}) => ({ id: 't1', googleDriveTokens: 'sealed', googleAccountEmail: 'owner@gmail.com', ...over });

beforeEach(() => { connectionRows = []; mailboxRows = []; });

describe('sharesGoogleAccount', () => {
  it('is false when it is the only Google grant', async () => {
    expect(await sharesGoogleAccount(tenant({ googleDriveTokens: null }), { legacy: false, connectionId: 'c-1', accountEmail: 'owner@gmail.com' })).toBe(false);
  });

  it("is true when Personal's grant is the same account as the company's being disconnected", async () => {
    expect(await sharesGoogleAccount(tenant(), { legacy: false, connectionId: 'c-1', accountEmail: 'Owner@Gmail.com' })).toBe(true);
  });

  it('is false when the other grant is a different account', async () => {
    expect(await sharesGoogleAccount(tenant({ googleAccountEmail: 'other@gmail.com' }), { legacy: false, connectionId: 'c-1', accountEmail: 'owner@gmail.com' })).toBe(false);
  });

  it("looks at other companies' Google connections when disconnecting Personal's", async () => {
    connectionRows = [{ email: 'owner@gmail.com' }];
    expect(await sharesGoogleAccount(tenant(), { legacy: true, connectionId: null, accountEmail: 'owner@gmail.com' })).toBe(true);
  });

  it("does not count Personal's own grant against itself", async () => {
    expect(await sharesGoogleAccount(tenant(), { legacy: true, connectionId: null, accountEmail: 'owner@gmail.com' })).toBe(false);
  });

  it('keeps the grant when an email is unknown, because it cannot be ruled out', async () => {
    connectionRows = [{ email: null }];
    expect(await sharesGoogleAccount(tenant({ googleDriveTokens: null }), { legacy: false, connectionId: 'c-1', accountEmail: 'owner@gmail.com' })).toBe(true);
    connectionRows = [{ email: 'owner@gmail.com' }];
    expect(await sharesGoogleAccount(tenant({ googleDriveTokens: null }), { legacy: false, connectionId: 'c-1', accountEmail: null })).toBe(true);
  });
});

describe('a Gmail mailbox on the same approval', () => {
  const company = { legacy: false, connectionId: 'c-1', accountEmail: 'owner@gmail.com' };

  it('stops a drive disconnect from revoking it', async () => {
    mailboxRows = [{ email: 'owner@gmail.com' }];
    expect(await sharesGoogleAccount(tenant({ googleDriveTokens: null }), company)).toBe(true);
  });

  it('does not matter when it is another account', async () => {
    mailboxRows = [{ email: 'someone@gmail.com' }];
    expect(await sharesGoogleAccount(tenant({ googleDriveTokens: null }), company)).toBe(false);
  });
});
