import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GB } from '@/lib/storageDrives/limits';

/** The balance, and the scan that finds files a partial move left on a drive. */

let configRows: any[];
let boughtGb: string;
/** What successive sums over storage_migrations answer: add-on bytes used, then the switch's free bytes. */
let sums: string[];
let pointerRows: any[];
let stores: Map<string, any>;

vi.mock('@/lib/db', async () => {
  const schema = await import('@/db/schema');
  const tx = {
    query: { tenants: { findFirst: async () => ({ id: 't1' }) } },
    select: () => ({
      from: (table: any) => ({
        innerJoin: () => ({ where: async () => [{ gb: boughtGb }] }),
        where: async () => (table === schema.storageMigrations ? [{ bytes: sums.shift() ?? '0' }] : pointerRows),
      }),
    }),
  };
  return {
    withTenant: async (_t: string, cb: any) => cb(tx),
    db: { select: () => ({ from: () => ({ limit: async () => configRows }) }) },
  };
});
vi.mock('@/lib/vault/vaultRecords', () => ({
  readJsonStore: vi.fn(async (_ctx: any, _module: string, key: any) => {
    const store = stores.get(key.documentKey);
    if (!store) throw new Error('unreadable');
    return { store };
  }),
}));

import { getMigrationAllowance } from '@/lib/storageDrives/allowance';
import { countFileRefsOn } from '@/lib/storageDrives/refScan';

beforeEach(() => {
  configRows = [{ gb: null }];
  boughtGb = '0';
  sums = [];
  pointerRows = [];
  stores = new Map();
});

describe('getMigrationAllowance', () => {
  it('is 10 GB when the super admin has set nothing', async () => {
    expect(await getMigrationAllowance('t1')).toMatchObject({ freeBytes: 10 * GB, remainingBytes: 10 * GB });
  });

  it('gives a new switch the whole free amount, whatever earlier switches moved', async () => {
    configRows = [{ gb: 2 }];
    expect(await getMigrationAllowance('t1')).toMatchObject({ freeLeftBytes: 2 * GB, remainingBytes: 2 * GB });
  });

  it('takes off what this switch has used of the free amount, and what any switch used of the bought GB', async () => {
    boughtGb = '5';
    sums = [String(3 * GB), String(4 * GB)];
    expect(await getMigrationAllowance('t1', 's1')).toMatchObject({
      freeLeftBytes: 6 * GB, extraLeftBytes: 2 * GB, remainingBytes: 8 * GB,
    });
  });

  it('never goes below zero, as when the admin lowers the free amount', async () => {
    configRows = [{ gb: 1 }];
    sums = [String(2 * GB), String(8 * GB)];
    expect((await getMigrationAllowance('t1', 's1')).remainingBytes).toBe(0);
  });
});

describe('countFileRefsOn', () => {
  const row = (documentKey: string) => ({
    module: 'identity', categoryModuleKey: 'identity', categoryDocumentKey: documentKey, companyId: null,
  });

  it('finds pages and photos left on a drive, and reports stores it cannot read', async () => {
    pointerRows = [row('pan_card'), row('broken')];
    stores.set('pan_card', {
      records: {
        r1: {
          driveFileId: 'c:11111111-1111-4111-8111-111111111111:moved',
          attachments: [{ id: 'a', driveFileId: 'old-photo', thumb: { driveFileId: 'old-thumb' } }],
        },
      },
    });
    expect(await countFileRefsOn('t1', null, 'u1')).toEqual({ files: 2, unreadable: 1 });
  });
});
