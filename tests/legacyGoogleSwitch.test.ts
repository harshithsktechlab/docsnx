import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Switching PERSONAL Google Drive to another account: the old grant is parked in a
 * connection row, every plain reference is renamed to name it, and only then does
 * the new account take the tenant's slot.
 */

const PARKED = '99999999-9999-4999-8999-999999999999';
const OWNER = '22222222-2222-4222-8222-222222222222';

let tenantRow: any;
let pointerRows: any[];
let stores: Map<string, any>;
let readCount: number;
let ops: Array<{ kind: string; table: any; payload?: any }>;
let activeMigration = false;
let deleting = false;
let existingParked: any[] = [];
let missingOnNew: Set<string>;
const ensureMigration = vi.fn(async (..._a: any[]) => ({}));
const rewriteStoreRefs = vi.fn();

vi.mock('@/lib/db', async () => {
  const schema = await import('@/db/schema');
  const rec = (kind: string, table: any, rows: any[] = []) => {
    const b: any = { payload: undefined };
    b.set = (v: any) => { b.payload = v; return b; };
    b.values = (v: any) => { b.payload = v; return b; };
    b.from = (t: any) => { table = t; return b; };
    b.where = () => b;
    b.returning = () => b;
    b.then = (res: any, rej: any) => {
      ops.push({ kind, table, payload: b.payload });
      let out: any = rows;
      if (kind === 'select' && table === schema.vaultJsonFiles) out = pointerRows;
      if (kind === 'select' && table !== schema.vaultJsonFiles) out = [];
      if (kind === 'insert' && table === schema.storageConnections) out = [{ id: PARKED, accountEmail: tenantRow.googleAccountEmail }];
      return Promise.resolve(out).then(res, rej);
    };
    return b;
  };
  const tx = {
    select: () => rec('select', undefined),
    update: (t: any) => rec('update', t),
    insert: (t: any) => rec('insert', t),
  };
  return { withTenant: async (_t: string, cb: any) => cb(tx), db: tx };
});
vi.mock('@/lib/audit', () => ({ ACTIONS: { google_drive: { connect: 'g.connect' } }, auditSentence: (_v: string, s: any) => s.note ?? '', writeAudit: vi.fn(async () => {}) }));
vi.mock('@/lib/googleDrive', () => ({ serializeDriveTokens: () => 'sealed-new' }));
vi.mock('@/lib/vault/storeCache', () => ({ flushTenant: vi.fn() }));
vi.mock('@/lib/vault/vaultRecords', () => ({
  readJsonStore: async (_c: any, module: string, key: any) => {
    readCount += 1;
    const store = stores.get(`${module}|${key.documentKey}`);
    if (!store) throw Object.assign(new Error('x'), { code: 'VAULT_FILE_MISSING' });
    return { store: structuredClone(store), pointer: {} };
  },
  rewriteStoreRefs: (...a: any[]) => rewriteStoreRefs(...a),
}));
vi.mock('@/lib/storageDrives/cleanup', () => ({ hasDeletingCleanup: async () => deleting }));
vi.mock('@/lib/storageDrives/connections', () => ({ findReplacedConnections: async () => existingParked }));
vi.mock('@/lib/storageDrives/migrate', () => ({ loadTenant: async () => tenantRow }));
vi.mock('@/lib/storageDrives/migrationJob', () => ({
  ensureMigration: (...a: any[]) => ensureMigration(...a),
  hasActiveMigration: async () => activeMigration,
}));
vi.mock('@/lib/storageDrives/resolve', () => ({
  resolveStorageForObject: async () => ({
    backend: {
      download: async (id: string) => {
        if (missingOnNew.has(id)) {
          const { VaultError } = await import('@/lib/vault/vaultErrors');
          throw new VaultError('VAULT_FILE_MISSING', `missing ${id}`);
        }
        return Buffer.from('x');
      },
    },
  }),
}));

import * as schema from '@/db/schema';
import { switchPersonalGoogleAccount } from '@/lib/storageDrives/legacyGoogleSwitch';

const initiator = { id: OWNER, tenantId: 't1', role: 'TENANT_ADMIN' };
const req = new Request('https://x.test');
const run = (email: string | null = 'new@example.com') =>
  switchPersonalGoogleAccount({ req, initiator, tokens: { refresh_token: 'r' }, accountEmail: email });

beforeEach(() => {
  vi.clearAllMocks();
  ops = [];
  readCount = 0;
  activeMigration = false;
  deleting = false;
  existingParked = [];
  missingOnNew = new Set();
  tenantRow = { id: 't1', googleDriveTokens: 'sealed-old', googleAccountEmail: 'old@example.com', googleDriveFolderId: 'old-root' };
  pointerRows = [{ module: 'identity', categoryModuleKey: 'identity', categoryDocumentKey: 'pan_card', companyId: null }];
  stores = new Map([['identity|pan_card', {
    records: {
      r1: { id: 'r1', driveFileId: 'plain-page', pages: [{ driveFileId: 'plain-page' }], attachments: [{ id: 'a', driveFileId: `c:${PARKED}:already` }] },
    },
  }]]);
  rewriteStoreRefs.mockResolvedValue({ result: {}, replaced: new Set() });
});

const updatesTo = (table: any) => ops.filter((o) => o.kind === 'update' && o.table === table);

describe('switching Personal Google to another account', () => {
  it('parks the old grant, renames the references, then swaps the account and starts the move', async () => {
    expect(await run()).toBe('switched');

    const parked = ops.find((o) => o.kind === 'insert' && o.table === schema.storageConnections)!;
    expect(parked.payload).toMatchObject({
      companyId: null, provider: 'google_drive', tokens: 'sealed-old', accountEmail: 'old@example.com',
      rootFolderId: 'old-root', enabled: false,
    });
    expect(parked.payload.replacedAt).toBeInstanceOf(Date);

    // Only the plain reference is renamed; the one already naming a connection is left.
    expect(rewriteStoreRefs).toHaveBeenCalledTimes(1);
    const mapping = rewriteStoreRefs.mock.calls[0][3] as Map<string, string>;
    expect([...mapping]).toEqual([['plain-page', `c:${PARKED}:plain-page`]]);

    // The new grant takes the slot, with the old folder and file ids forgotten.
    const [swap] = updatesTo(schema.tenants);
    expect(swap.payload).toMatchObject({
      googleDriveTokens: 'sealed-new', googleAccountEmail: 'new@example.com', googleDriveFolderId: null, googleDriveFileIds: null,
    });
    // Postgres ids are renamed in the same transaction, before the swap.
    const order = ops.map((o) => o.table);
    expect(order.indexOf(schema.documents)).toBeLessThan(order.indexOf(schema.tenants));
    expect(updatesTo(schema.vaultJsonFiles).length).toBeGreaterThanOrEqual(1);
    expect(updatesTo(schema.passwords).length).toBeGreaterThanOrEqual(1);

    expect(ensureMigration).toHaveBeenCalledWith({ tenantId: 't1', actor: initiator, req, newSwitch: true });
  });

  it('does nothing when the same account signs in again', async () => {
    expect(await run('OLD@example.com')).toBe('same_account');
    expect(ops).toEqual([]);
    expect(ensureMigration).not.toHaveBeenCalled();
  });

  it('is an ordinary connect when there was no Personal Google grant', async () => {
    tenantRow.googleDriveTokens = null;
    expect(await run()).toBe('none');
    expect(ops).toEqual([]);
  });

  it('changes nothing while a move or a delete is running', async () => {
    activeMigration = true;
    expect(await run()).toBe('busy');
    activeMigration = false;
    deleting = true;
    expect(await run()).toBe('busy');
    expect(ops).toEqual([]);
    expect(ensureMigration).not.toHaveBeenCalled();
  });

  it('leaves the old account in the slot when a store cannot be read', async () => {
    stores.clear();
    await expect(run()).rejects.toBeTruthy();
    expect(updatesTo(schema.tenants)).toHaveLength(0);
    expect(ensureMigration).not.toHaveBeenCalled();
  });

  it('reuses the parked row of an earlier attempt instead of making a second', async () => {
    existingParked = [{ id: PARKED, accountEmail: 'old@example.com' }];
    await run();
    expect(ops.some((o) => o.kind === 'insert' && o.table === schema.storageConnections)).toBe(false);
    const mapping = rewriteStoreRefs.mock.calls[0][3] as Map<string, string>;
    expect(mapping.get('plain-page')).toBe(`c:${PARKED}:plain-page`);
  });

  it('renames a reference saved to the old account during the switch, and keeps one the new account owns', async () => {
    // After the swap the stores still show two plain refs: one written to the old
    // account (not on the new one) and one genuinely on the new account.
    let reads = 0;
    const base = stores.get('identity|pan_card');
    stores.set('identity|pan_card', {
      get records() {
        reads += 1;
        return reads === 1
          ? base.records
          : { r2: { id: 'r2', driveFileId: 'late-on-old', pages: [{ driveFileId: 'late-on-old' }, { driveFileId: 'on-new' }] } };
      },
    });
    missingOnNew = new Set(['late-on-old']);

    expect(await run()).toBe('switched');

    const second = rewriteStoreRefs.mock.calls.at(-1)![3] as Map<string, string>;
    expect([...second.keys()]).toEqual(['late-on-old']);
  });
});
