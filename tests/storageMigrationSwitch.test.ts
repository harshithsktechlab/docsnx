import { describe, it, expect, vi, beforeEach } from 'vitest';

/** Which switch a run belongs to — that decides whether it gets a new free allowance. */

let inserted: any;

vi.mock('@/lib/db', () => ({
  withTenant: async (_t: string, cb: any) => cb({
    select: () => ({
      from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [{ switchId: 'last-switch' }] }) }) }),
    }),
    insert: () => ({
      values: (values: any) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            inserted = values;
            return [{ id: 'job', status: 'queued', ...values }];
          },
        }),
      }),
    }),
  }),
  db: {},
}));
vi.mock('next/server', () => ({ after: () => {} }));

import { ensureMigration } from '@/lib/storageDrives/migrationJob';

const args = { tenantId: 't1', actor: { id: 'u1', tenantId: 't1' }, req: new Request('https://x.test') };

beforeEach(() => { inserted = undefined; });

describe('ensureMigration', () => {
  it('keeps the last switch for a retry, so it cannot refill the free amount', async () => {
    await ensureMigration(args);
    expect(inserted.switchId).toBe('last-switch');
  });

  it('starts a new switch when the drive or account changed', async () => {
    await ensureMigration({ ...args, newSwitch: true });
    expect(inserted).not.toHaveProperty('switchId'); // the column's default makes a fresh one
  });
});
