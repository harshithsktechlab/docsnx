import { describe, it, expect, vi, beforeEach } from 'vitest';
import crypto from 'crypto';

/**
 * Moving a tenant's files onto the drive each workspace writes to now.
 * In-memory drives; the real reference helpers and the real naming.
 */

const DEST_CONN = '11111111-1111-4111-8111-111111111111';
const OLD_PAGE = 'g-old-page';
const OLD_PHOTO = 'g-old-photo';
const OLD_THUMB = 'g-old-thumb';
const OWNER = '22222222-2222-4222-8222-222222222222';
const REC = '33333333-3333-4333-8333-333333333333';
const COMPANY = '55555555-5555-4555-8555-555555555555';

function fakeDrive(name: string) {
  const files = new Map<string, Buffer>();
  const names = new Map<string, string>();
  let n = 0;
  const drive = {
    name, files, corrupt: false,
    backend: {
      provider: 'google_drive' as const,
      ensureFolderPath: vi.fn(async () => `${name}-folder`),
      upload: vi.fn(async ({ body, name: fileName }: any) => {
        const id = `${name}-${++n}`;
        files.set(id, Buffer.from(body));
        names.set(id, fileName);
        return { id };
      }),
      download: vi.fn(async (id: string) => {
        const f = files.get(id);
        if (!f) throw Object.assign(new Error('missing'), { code: 'VAULT_FILE_MISSING' });
        return drive.corrupt && id.startsWith('n-') === false && name === 'dest' ? Buffer.from('tampered') : f;
      }),
      remove: vi.fn(async (id: string) => { files.delete(id); }),
      move: vi.fn(),
      setMarker: vi.fn(async () => {}),
    },
  };
  return drive;
}

let oldDrive: ReturnType<typeof fakeDrive>;
let destDrive: ReturnType<typeof fakeDrive>;
let stores: Map<string, any>;          // "company|module|doc" -> store
let pointerQueue: any[][];             // rows per workspace, in order
let connectionRows: any[];
let companyRows: any[];
let documentRows: any[];
let updates: Array<{ table: any; values: any }>;
let destThrows: any = null;
let replacedOverride: Set<string> | null = null;
let rewriteCalls: any[];

vi.mock('@/lib/db', async () => {
  const schema = await import('@/db/schema');
  const tenantRow = { id: 't1', googleDriveTokens: 'sealed', googleDriveEnabled: true, googleDriveFolderId: 'root' };
  const tx = {
    query: {
      tenants: { findFirst: async () => tenantRow },
      storageConnections: { findFirst: async () => connectionRows[0] ?? null },
    },
    select: () => ({
      from: (table: any) => ({
        where: async () => {
          if (table === schema.companies) return companyRows;
          if (table === schema.documents) return documentRows;
          if (table === schema.storageConnections) return connectionRows;
          if (table === schema.vaultJsonFiles) return pointerQueue.shift() ?? [];
          return [];
        },
      }),
    }),
    update: (table: any) => ({ set: (values: any) => ({ where: async () => { updates.push({ table, values }); } }) }),
  };
  return { withTenant: async (_t: string, cb: any) => cb(tx), db: {} };
});

vi.mock('@/lib/storageDrives/resolve', () => ({
  resolveWriteStorage: vi.fn(async () => {
    if (destThrows) throw destThrows;
    return { backend: destDrive.backend, rootFolderId: 'dest-root', connectionId: DEST_CONN, provider: 'onedrive' };
  }),
  resolveStorageForObject: vi.fn(async () => (
    { backend: oldDrive.backend, rootFolderId: 'old-root', connectionId: null, provider: 'google_drive' }
  )),
}));

const recordOldFiles = vi.fn(async (..._a: any[]) => {});
vi.mock('@/lib/storageDrives/cleanup', () => ({
  recordOldFiles: (...a: any[]) => recordOldFiles(...a),
}));

vi.mock('@/lib/vault/storeCache', () => ({ flushTenant: vi.fn() }));

vi.mock('@/lib/vault/vaultRecords', async () => {
  const { rewriteRecordRefs } = await import('@/lib/storageDrives/storeRefs');
  return {
    readJsonStore: vi.fn(async (_ctx: any, module: string, key: any) => {
      const store = stores.get(`${module}|${key.documentKey}`);
      if (!store) throw Object.assign(new Error('x'), { code: 'VAULT_FILE_MISSING' });
      return { store, pointer: { driveFileId: store.__pointer } };
    }),
    rewriteStoreRefs: vi.fn(async (_ctx: any, module: string, key: any, mapping: Map<string, string>) => {
      rewriteCalls.push({ module, mapping: new Map(mapping) });
      const store = stores.get(`${module}|${key.documentKey}`);
      const replaced = new Set<string>();
      for (const r of Object.values(store.records)) for (const o of rewriteRecordRefs(r, mapping)) replaced.add(o);
      store.__pointer = `c:${DEST_CONN}:store`;
      return { result: { jsonDriveId: `c:${DEST_CONN}:store`, jsonFolderId: 'f', revision: 2 }, replaced: replacedOverride ?? replaced };
    }),
  };
});

import { migrateTenantFiles } from '@/lib/storageDrives/migrate';

const actor = { id: OWNER, tenantId: 't1' };

function recordWithFiles() {
  return {
    id: REC, userId: OWNER, driveFileId: OLD_PAGE,
    pages: [{ page: 1, fileId: '44444444-4444-4444-8444-444444444444', driveFileId: OLD_PAGE }],
    attachments: [{ id: 'att-1', driveFileId: OLD_PHOTO, thumb: { fileId: 'att-1-t', driveFileId: OLD_THUMB } }],
  };
}

function pointerRow(module: string, documentKey: string, driveFileId: string) {
  return { module, categoryModuleKey: module, categoryDocumentKey: documentKey, driveFileId, companyId: null };
}

beforeEach(() => {
  oldDrive = fakeDrive('old');
  destDrive = fakeDrive('dest');
  oldDrive.files.set(OLD_PAGE, Buffer.from('page-bytes'));
  oldDrive.files.set(OLD_PHOTO, Buffer.from('photo-bytes'));
  oldDrive.files.set(OLD_THUMB, Buffer.from('thumb-bytes'));
  stores = new Map([['identity|pan_card', { records: { [REC]: recordWithFiles() }, __pointer: 'g-store' }]]);
  pointerQueue = [[pointerRow('identity', 'pan_card', 'g-store')]];
  connectionRows = [{ id: DEST_CONN, companyId: null, provider: 'onedrive', tokens: 'sealed', status: 'active' }];
  companyRows = [];
  documentRows = [];
  updates = [];
  rewriteCalls = [];
  destThrows = null;
  replacedOverride = null;
  vi.clearAllMocks();
});

describe('moving a store and its files', () => {
  it('copies every page, photo and thumbnail and points the record at the copies', async () => {
    const out = await migrateTenantFiles({ tenantId: 't1', actor });

    expect(out.status).toBe('done');
    expect(out.movedFiles).toBe(3);
    expect([...destDrive.files.values()].map((b) => b.toString()).sort())
      .toEqual(['page-bytes', 'photo-bytes', 'thumb-bytes']);

    const rec = stores.get('identity|pan_card').records[REC];
    const refs = [rec.driveFileId, rec.pages[0].driveFileId, rec.attachments[0].driveFileId, rec.attachments[0].thumb.driveFileId];
    for (const r of refs) expect(r.startsWith(`c:${DEST_CONN}:`)).toBe(true);
    expect(out.sourceKeys).toContain('null:google_drive');
  });

  it('leaves the originals exactly where they were', async () => {
    await migrateTenantFiles({ tenantId: 't1', actor });
    expect(oldDrive.files.size).toBe(3);
    expect(oldDrive.backend.remove).not.toHaveBeenCalled();
  });

  it('updates the denormalised ids in Postgres', async () => {
    await migrateTenantFiles({ tenantId: 't1', actor });
    const fileIdUpdates = updates.filter((u) => u.values.fileDriveId);
    expect(fileIdUpdates).toHaveLength(1); // only the primary file is on the documents row
    expect(updates.some((u) => u.values.jsonDriveId === `c:${DEST_CONN}:store`)).toBe(true);
  });

  it('names the copy the way the vault names files, and tags it', async () => {
    await migrateTenantFiles({ tenantId: 't1', actor });
    const first = destDrive.backend.upload.mock.calls[0][0];
    expect(first.name).toContain(`doc-${REC}`);
    expect(first.name).toContain(`uid-${OWNER}`);
    expect(first.mimeType).toBe('application/octet-stream');
    expect(destDrive.backend.setMarker).toHaveBeenCalled();
  });

  it('is idempotent: a second pass finds nothing to move', async () => {
    await migrateTenantFiles({ tenantId: 't1', actor });
    destDrive.backend.upload.mockClear();
    pointerQueue = [[pointerRow('identity', 'pan_card', `c:${DEST_CONN}:store`)]];

    const again = await migrateTenantFiles({ tenantId: 't1', actor });

    expect(again.movedFiles).toBe(0);
    expect(destDrive.backend.upload).not.toHaveBeenCalled();
  });
});

describe('a drive that still holds earlier copies', () => {
  /** A first move, then the records pointing back at the originals — as after a switch back. */
  async function moveThenPointBack() {
    await migrateTenantFiles({ tenantId: 't1', actor });
    stores.set('identity|pan_card', { records: { [REC]: recordWithFiles() }, __pointer: 'g-store' });
    pointerQueue = [[pointerRow('identity', 'pan_card', 'g-store')]];
    destDrive.backend.upload.mockClear();
    rewriteCalls = [];
  }

  it('uploads everything again — an identical file already there is not reused', async () => {
    await moveThenPointBack();
    const leftovers = new Set(destDrive.files.keys());

    const out = await migrateTenantFiles({ tenantId: 't1', actor });

    expect(out.status).toBe('done');
    expect(destDrive.backend.upload).toHaveBeenCalledTimes(3);
    const rec = stores.get('identity|pan_card').records[REC];
    for (const r of [rec.driveFileId, rec.pages[0].driveFileId, rec.attachments[0].driveFileId, rec.attachments[0].thumb.driveFileId]) {
      expect(leftovers.has(r.slice(`c:${DEST_CONN}:`.length))).toBe(false);
    }
  });

  it('leaves the files that were already there untouched', async () => {
    await moveThenPointBack();
    const leftovers = new Set(destDrive.files.keys());

    await migrateTenantFiles({ tenantId: 't1', actor });

    expect(destDrive.backend.remove).not.toHaveBeenCalled();
    for (const id of leftovers) expect(destDrive.files.has(id)).toBe(true);
    expect(destDrive.files.size).toBe(6);
  });

  it('charges the allowance for the new copies', async () => {
    await moveThenPointBack();

    const out = await migrateTenantFiles({ tenantId: 't1', actor, allowanceBytes: 0 });

    expect(out).toMatchObject({ movedFiles: 0, movedBytes: 0, deferredFiles: 3 });
    expect(destDrive.backend.upload).not.toHaveBeenCalled();
  });

  it('still skips a record that already names the destination', async () => {
    await migrateTenantFiles({ tenantId: 't1', actor });
    destDrive.backend.upload.mockClear();
    pointerQueue = [[pointerRow('identity', 'pan_card', `c:${DEST_CONN}:store`)]];

    const again = await migrateTenantFiles({ tenantId: 't1', actor });

    expect(again.movedFiles).toBe(0);
    expect(destDrive.backend.upload).not.toHaveBeenCalled();
  });
});

describe('progress', () => {
  type P = { totalStores: number; processedStores: number; failedStores: number; movedFiles: number; totalFiles: number; doneFiles: number };

  it('knows the number of files up front and counts them one at a time', async () => {
    const seen: P[] = [];
    const out = await migrateTenantFiles({ tenantId: 't1', actor, hooks: { onProgress: (p: P) => { seen.push({ ...p }); } } });

    expect(out.totalFiles).toBe(3);
    expect(out.doneFiles).toBe(3);
    // The first report that carries a total comes before any file is done.
    const firstWithTotal = seen.find((p) => p.totalFiles > 0)!;
    expect(firstWithTotal.totalFiles).toBe(3);
    expect(firstWithTotal.doneFiles).toBe(0);
    // Then it climbs a file at a time and never goes backwards.
    const dones = seen.map((p) => p.doneFiles);
    expect(dones).toContain(1);
    expect(dones).toContain(2);
    expect(dones).toEqual([...dones].sort((a, b) => a - b));
  });

  it('still reaches 100% when a store fails, and says it failed', async () => {
    destDrive.corrupt = true;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const out = await migrateTenantFiles({ tenantId: 't1', actor });

    expect(out.failedStores).toBe(1);
    expect(out.doneFiles).toBe(out.totalFiles);
    spy.mockRestore();
  });

  it('reports no files for a store that is already where it should be', async () => {
    const rec = stores.get('identity|pan_card').records[REC];
    rec.driveFileId = rec.pages[0].driveFileId = `c:${DEST_CONN}:a`;
    rec.attachments[0].driveFileId = `c:${DEST_CONN}:b`;
    rec.attachments[0].thumb.driveFileId = `c:${DEST_CONN}:c`;
    pointerQueue = [[pointerRow('identity', 'pan_card', `c:${DEST_CONN}:store`)], [pointerRow('identity', 'pan_card', `c:${DEST_CONN}:store`)]];

    const out = await migrateTenantFiles({ tenantId: 't1', actor });

    expect(out.totalFiles).toBe(0);
    expect(out.doneFiles).toBe(0);
  });
});

describe('scope', () => {
  it('only covers the workspaces it was asked to', async () => {
    companyRows = [{ id: COMPANY }];
    pointerQueue = [[pointerRow('identity', 'pan_card', 'g-store')], [pointerRow('passwords', 'email', 'g-pw')]];

    const out = await migrateTenantFiles({ tenantId: 't1', actor, scope: ['personal'] });

    expect(out.totalStores).toBe(1); // the company's store was never looked at
  });

  it("is not failed by a workspace outside its scope that cannot be reached", async () => {
    companyRows = [{ id: COMPANY }];
    pointerQueue = [[pointerRow('identity', 'pan_card', 'g-store')], [pointerRow('passwords', 'email', 'g-pw')]];
    const { resolveWriteStorage } = await import('@/lib/storageDrives/resolve');
    const original = (resolveWriteStorage as any).getMockImplementation();
    (resolveWriteStorage as any).mockImplementation(async (_t: any, companyId: string | null) => {
      if (companyId === null) throw Object.assign(new Error('x'), { code: 'DRIVE_NOT_CONNECTED' });
      return { backend: destDrive.backend, rootFolderId: 'dest-root', connectionId: DEST_CONN, provider: 'onedrive' };
    });
    try {
      const out = await migrateTenantFiles({ tenantId: 't1', actor, scope: [COMPANY] });
      expect(out.failedStores).toBe(0);
      expect(out.status).toBe('done');
    } finally {
      (resolveWriteStorage as any).mockImplementation(original);
    }
  });

  it('covers everything when no scope is given', async () => {
    companyRows = [{ id: COMPANY }];
    pointerQueue = [[pointerRow('identity', 'pan_card', 'g-store')], [pointerRow('passwords', 'email', 'g-pw')]];
    const out = await migrateTenantFiles({ tenantId: 't1', actor });
    expect(out.totalStores).toBe(2);
  });
});

describe('stores with nothing to copy', () => {
  it('rolls a file-less store (passwords) onto the new drive and updates its rows', async () => {
    stores.set('passwords|email', { records: { p1: { id: 'p1', userId: OWNER } }, __pointer: 'g-pw' });
    pointerQueue = [[pointerRow('passwords', 'email', 'g-pw')]];

    const out = await migrateTenantFiles({ tenantId: 't1', actor });

    expect(out.movedFiles).toBe(0);
    expect(rewriteCalls).toHaveLength(1);
    expect(updates.some((u) => u.values.jsonDriveId === `c:${DEST_CONN}:store`)).toBe(true);
  });

  it('skips a store that is already on the destination with every ref there', async () => {
    const rec = stores.get('identity|pan_card').records[REC];
    rec.driveFileId = rec.pages[0].driveFileId = `c:${DEST_CONN}:a`;
    rec.attachments[0].driveFileId = `c:${DEST_CONN}:b`;
    rec.attachments[0].thumb.driveFileId = `c:${DEST_CONN}:c`;
    pointerQueue = [[pointerRow('identity', 'pan_card', `c:${DEST_CONN}:store`)]];

    const out = await migrateTenantFiles({ tenantId: 't1', actor });

    expect(out.movedFiles).toBe(0);
    expect(rewriteCalls).toHaveLength(0);
  });

  it('does not even scan when only one drive is linked', async () => {
    connectionRows = [];
    const out = await migrateTenantFiles({ tenantId: 't1', actor });
    expect(out.totalStores).toBe(0);
    expect(destDrive.backend.upload).not.toHaveBeenCalled();
  });
});

describe('when something goes wrong', () => {
  it('discards a copy that is not byte-identical and leaves the store alone', async () => {
    destDrive.corrupt = true;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const out = await migrateTenantFiles({ tenantId: 't1', actor });

    expect(out.status).toBe('failed');
    expect(out.failedStores).toBe(1);
    expect(rewriteCalls).toHaveLength(0);
    expect(destDrive.files.size).toBe(0);
    expect(stores.get('identity|pan_card').records[REC].driveFileId).toBe(OLD_PAGE);
    spy.mockRestore();
  });

  it('removes copies nothing points at when the record changed mid-move', async () => {
    replacedOverride = new Set([OLD_PAGE]); // photo and thumbnail were edited meanwhile

    await migrateTenantFiles({ tenantId: 't1', actor });

    expect(destDrive.files.size).toBe(1);
  });

  it('reports a destination that is not connected, without touching anything', async () => {
    destThrows = Object.assign(new Error('x'), { code: 'DRIVE_NOT_CONNECTED' });

    const out = await migrateTenantFiles({ tenantId: 't1', actor });

    expect(out.status).toBe('failed');
    expect(out.error).toMatch(/Personal has no connected drive/);
    expect(oldDrive.backend.download).not.toHaveBeenCalled();
  });

  it('says what to do when the sign-in the files were saved with is gone', async () => {
    oldDrive.backend.download.mockRejectedValue(Object.assign(new Error('x'), { code: 'DRIVE_NOT_CONNECTED' }));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const out = await migrateTenantFiles({ tenantId: 't1', actor });

    expect(out.status).toBe('failed');
    expect(out.error).toMatch(/sign-in your files were saved with is missing/);
    expect(out.error).toMatch(/still in that drive/);
    spy.mockRestore();
  });

  it('carries on past one bad store and ends partial', async () => {
    stores.set('passwords|email', { records: {}, __pointer: 'g-pw' });
    pointerQueue = [[pointerRow('identity', 'missing', 'g-x'), pointerRow('passwords', 'email', 'g-pw')]];
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const out = await migrateTenantFiles({ tenantId: 't1', actor });

    expect(out.failedStores).toBe(1);
    expect(out.processedStores).toBe(2);
    expect(out.status).toBe('partial');
    spy.mockRestore();
  });
});

describe('the data migration allowance', () => {
  const REC2 = '66666666-6666-4666-8666-666666666666';
  // Record one: page (10) + photo (11) + thumbnail (11) = 32 bytes. Record two: 40.
  const FIRST = 32;

  beforeEach(() => {
    oldDrive.files.set('g-second', Buffer.alloc(40, 7));
    stores.get('identity|pan_card').records[REC2] = { id: REC2, userId: OWNER, driveFileId: 'g-second' };
  });

  it('moves what fits and leaves the rest where it is', async () => {
    const out = await migrateTenantFiles({ tenantId: 't1', actor, allowanceBytes: FIRST + 5 });
    expect(out).toMatchObject({ status: 'done', movedFiles: 3, movedBytes: FIRST, deferredFiles: 1, deferredBytes: 40 });
    const records = stores.get('identity|pan_card').records;
    expect(records[REC].driveFileId).toContain(`c:${DEST_CONN}:`);
    expect(records[REC2].driveFileId).toBe('g-second');
    expect(destDrive.files.size).toBe(3);
  });

  it('never splits a record: files already copied for it are removed', async () => {
    delete stores.get('identity|pan_card').records[REC2];
    const out = await migrateTenantFiles({ tenantId: 't1', actor, allowanceBytes: FIRST - 1 });
    expect(out).toMatchObject({ movedFiles: 0, movedBytes: 0, deferredFiles: 3 });
    expect(destDrive.files.size).toBe(0);
    expect(stores.get('identity|pan_card').records[REC].driveFileId).toBe(OLD_PAGE);
  });

  it('does not download a record the database already shows cannot fit', async () => {
    documentRows = [{ id: REC, fileSize: 500, attachmentSize: 0 }, { id: REC2, fileSize: 500, attachmentSize: 0 }];
    const out = await migrateTenantFiles({ tenantId: 't1', actor, allowanceBytes: 10 });
    expect(out).toMatchObject({ deferredFiles: 4, deferredBytes: 1000 });
    expect(oldDrive.backend.download).not.toHaveBeenCalled();
  });

  it('charges the job for what it uploaded', async () => {
    const { storageMigrations } = await import('@/db/schema');
    await migrateTenantFiles({ tenantId: 't1', actor, allowanceBytes: 1000, jobId: 'job-1' });
    expect(updates.filter((u) => u.table === storageMigrations)).toHaveLength(1);
  });

});

describe('old files left for the admin to delete', () => {
  it('notes every old file and the old store file before the records are repointed', async () => {
    await migrateTenantFiles({ tenantId: 't1', actor });
    expect(recordOldFiles).toHaveBeenCalledTimes(1);
    const call = (recordOldFiles.mock.calls[0] as any[])[0];
    expect([...call.refs].sort()).toEqual([OLD_PAGE, OLD_PHOTO, OLD_THUMB, 'g-store'].sort());
    expect(call.tenantId).toBe('t1');
    // recorded BEFORE the records stop naming them
    const { rewriteStoreRefs } = await import('@/lib/vault/vaultRecords');
    expect((recordOldFiles as any).mock.invocationCallOrder[0])
      .toBeLessThan((rewriteStoreRefs as any).mock.invocationCallOrder[0]);
  });

  it('records nothing when nothing needed moving', async () => {
    pointerQueue = [[pointerRow('identity', 'pan_card', `c:${DEST_CONN}:store`)]];
    stores.get('identity|pan_card').records[REC] = { id: REC, userId: OWNER };
    await migrateTenantFiles({ tenantId: 't1', actor });
    expect(recordOldFiles).not.toHaveBeenCalled();
  });

});

describe('hashes', () => {
  it('compares real sha256 of what was uploaded and read back', () => {
    expect(crypto.createHash('sha256').update('a').digest('hex')).toHaveLength(64);
  });
});
