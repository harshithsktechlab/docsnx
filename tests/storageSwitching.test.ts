import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * A workspace that switches drives.
 *
 * The promise being tested: documents and stores ALREADY stored stay on the
 * drive they were written to and keep opening, while everything written AFTER
 * the switch goes to the new drive — and a category's metadata store follows the
 * workspace to the new drive on its first write ("rolls forward") rather than
 * quietly continuing to grow on the old one.
 *
 * Two in-memory drives stand in for Google (the tenant's own grant, NULL
 * connection) and OneDrive (a `storage_connections` row). The resolver is faked
 * to hand out one or the other; everything above it is the real vault code.
 */

const CONN = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const TENANT = '11111111-1111-4111-8111-111111111111';

interface Op { drive: string; op: string; args: any[] }
let ops: Op[] = [];

function fakeDrive(name: string, provider: 'google_drive' | 'onedrive', connectionId: string | null) {
  const files = new Map<string, Buffer>();
  const names = new Map<string, string>();
  let n = 0;
  const backend = {
    provider,
    ensureFolderPath: vi.fn(async (_root: string, segs: string[]) => `${name}-folder:${segs.join('/')}`),
    upload: vi.fn(async (a: any) => {
      ops.push({ drive: name, op: 'upload', args: [a.name, a.existingId ?? null] });
      const id = a.existingId ?? `${name}-file-${++n}`;
      files.set(id, Buffer.isBuffer(a.body) ? a.body : Buffer.from(a.body));
      names.set(id, a.name);
      return { id };
    }),
    findByName: vi.fn(async (_folderId: string, name: string) =>
      [...names].filter(([id, n2]) => n2 === name && files.has(id)).map(([id]) => ({ id }))),
    download: vi.fn(async (id: string) => {
      ops.push({ drive: name, op: 'download', args: [id] });
      const f = files.get(id);
      if (!f) throw Object.assign(new Error('not found'), { status: 404 });
      return f;
    }),
    remove: vi.fn(async (id: string, o?: any) => {
      ops.push({ drive: name, op: 'remove', args: [id, o?.permanent ?? false] });
      if (name === 'broken') throw new Error('unreachable');
      files.delete(id);
    }),
    move: vi.fn(async (...args: any[]) => { ops.push({ drive: name, op: 'move', args }); }),
    setMarker: vi.fn(async () => undefined),
  };
  return { name, files, backend, ctx: { backend, rootFolderId: `${name}-root`, connectionId, provider } as any };
}

let GOOGLE = fakeDrive('google', 'google_drive', null);
let ONEDRIVE = fakeDrive('onedrive', 'onedrive', CONN);
let active: 'google' | 'onedrive' = 'google';

vi.mock('@/lib/storageDrives/resolve', () => ({
  resolveWriteStorage: vi.fn(async () => (active === 'google' ? GOOGLE.ctx : ONEDRIVE.ctx)),
  resolveStorageForObject: vi.fn(async (_t: any, connectionId: string | null) => {
    if (!connectionId) return GOOGLE.ctx;
    if (connectionId === CONN) return ONEDRIVE.ctx;
    throw new Error(`unknown connection ${connectionId}`);
  }),
}));

let pointer: { driveFileId: string; driveFolderId: string; revision: number } | null = null;
vi.mock('@/lib/db', () => ({
  db: { query: { vaultJsonFiles: { findFirst: vi.fn(async () => pointer ?? undefined) } } },
  withTenant: async (_t: string, cb: any) => cb({
    insert: () => ({
      values: (values: any) => ({
        onConflictDoUpdate: async ({ set }: any) => {
          const v = { ...values, ...set };
          pointer = { driveFileId: v.driveFileId, driveFolderId: v.driveFolderId, revision: v.revision };
        },
      }),
    }),
  }),
}));

vi.mock('@/lib/tenantCrypto', () => ({
  sealJson: vi.fn(async (_t: string, value: unknown) => ({ envelope: JSON.stringify(value), keyVersion: 1 })),
  openJson: vi.fn(async (_t: string, envelope: string) => JSON.parse(envelope)),
  sealBuffer: vi.fn(async (_t: string, plain: Buffer) => ({ framed: Buffer.concat([Buffer.from('S:'), plain]), keyVersion: 1 })),
  openBuffer: vi.fn(async (_t: string, framed: Buffer) => framed.subarray(2)),
  TenantKeyError: class TenantKeyError extends Error { code = 'VAULT_KEY_UNAVAILABLE'; },
}));
vi.mock('@/lib/vault/vaultLock', () => ({ withVaultLock: async (_k: any, fn: any) => fn() }));

const { upsertRecord, readJsonStore } = await import('@/lib/vault/vaultRecords');
const { storeDocumentFile, openDocumentFile, purgeDocumentFiles } = await import('@/lib/vault/vaultFiles');
const { makeFileRef, parseFileRef, isLegacyGoogleRef, refPrefixFor } = await import('@/lib/storageDrives/fileRef');

const TENANT_ROW = { id: TENANT } as any;
const CTX = { tenant: TENANT_ROW, tenantId: TENANT, userId: 'u1', companyId: null };
const CAT = { moduleKey: 'identity', documentKey: 'pan_card' };
const DOC = '9f2c1a44-8e31-4b02-91da-77c0e5b1a3f9';

beforeEach(() => {
  ops = [];
  pointer = null;
  GOOGLE = fakeDrive('google', 'google_drive', null);
  ONEDRIVE = fakeDrive('onedrive', 'onedrive', CONN);
  active = 'google';
});

describe('file references', () => {
  it('leaves an id on the tenant\'s own Google grant exactly as it was', () => {
    expect(makeFileRef(null, '1AbC')).toBe('1AbC');
    expect(parseFileRef('1AbC')).toEqual({ connectionId: null, itemId: '1AbC' });
    expect(isLegacyGoogleRef('1AbC')).toBe(true);
  });

  it('carries the drive for any other connection, and round-trips ids with odd characters', () => {
    const ref = makeFileRef(CONN, '01ABC!123:xyz');
    expect(ref).toBe(`c:${CONN}:01ABC!123:xyz`);
    expect(parseFileRef(ref)).toEqual({ connectionId: CONN, itemId: '01ABC!123:xyz' });
    expect(isLegacyGoogleRef(ref)).toBe(false);
    expect(ref.startsWith(refPrefixFor(CONN))).toBe(true);
  });

  it('fits the 128-character id columns with a long Graph item id', () => {
    expect(makeFileRef(CONN, 'x'.repeat(70)).length).toBeLessThanOrEqual(128);
  });

  it('is not fooled by an id that merely starts with c:', () => {
    expect(parseFileRef('c:not-a-uuid:thing')).toEqual({ connectionId: null, itemId: 'c:not-a-uuid:thing' });
  });
});

describe('documents', () => {
  const store = (over: any = {}) => storeDocumentFile({
    tenant: TENANT_ROW, companyId: null, documentId: DOC, ownerId: '22222222-2222-4222-8222-222222222222', categoryKey: CAT as any, bytes: Buffer.from('hello'), ...over,
  });

  it('writes to the workspace\'s CURRENT drive and records which one in the reference', async () => {
    active = 'onedrive';
    const out = await store();
    expect(out.driveFileId.startsWith(`c:${CONN}:`)).toBe(true);
    expect(ONEDRIVE.backend.upload).toHaveBeenCalledTimes(1);
    expect(GOOGLE.backend.upload).not.toHaveBeenCalled();
  });

  it('a Google workspace still produces a plain id — nothing about it changes', async () => {
    const out = await store();
    expect(isLegacyGoogleRef(out.driveFileId)).toBe(true);
  });

  it('opens a file from the drive it was written to, even after the workspace switched', async () => {
    const onGoogle = await store(); // written while on Google
    active = 'onedrive';            // …then the workspace switches
    const bytes = await openDocumentFile({
      tenant: TENANT_ROW, companyId: null, documentId: DOC, categoryKey: CAT as any, driveFileId: onGoogle.driveFileId,
    });
    expect(bytes.toString()).toBe('hello');
    expect(GOOGLE.backend.download).toHaveBeenCalledTimes(1);
    expect(ONEDRIVE.backend.download).not.toHaveBeenCalled();
  });

  it('a replace of a file left on the previous drive writes a fresh file on the current one', async () => {
    const onGoogle = await store();
    active = 'onedrive';
    const replaced = await store({ bytes: Buffer.from('v2'), existingFileId: onGoogle.driveFileId });

    // Not overwritten in place: the old file may be mid-move, and a stale copy of the edit is worse.
    expect(replaced.driveFileId).not.toBe(onGoogle.driveFileId);
    expect(replaced.driveFileId.startsWith('c:')).toBe(true);
    expect(ONEDRIVE.backend.upload).toHaveBeenLastCalledWith(expect.objectContaining({ existingId: null }));
    expect(GOOGLE.backend.upload).toHaveBeenCalledTimes(1); // only the original write
  });

  it('a replace of a file already on the current drive still overwrites it in place', async () => {
    const first = await store();
    const replaced = await store({ bytes: Buffer.from('v2'), existingFileId: first.driveFileId });

    expect(replaced.driveFileId).toBe(first.driveFileId);
    expect(GOOGLE.backend.upload).toHaveBeenLastCalledWith(expect.objectContaining({ existingId: first.driveFileId }));
  });

  it('one record\'s files on two drives are each deleted from their own drive', async () => {
    const a = await store({ fileId: '33333333-3333-4333-8333-333333333331' });          // Google
    active = 'onedrive';
    const b = await store({ fileId: '33333333-3333-4333-8333-333333333332' });          // OneDrive

    const res = await purgeDocumentFiles(TENANT_ROW, [a.driveFileId, b.driveFileId]);

    expect(res.failed).toEqual([]);
    expect(GOOGLE.backend.remove).toHaveBeenCalledWith(parseFileRef(a.driveFileId).itemId, { permanent: true });
    expect(ONEDRIVE.backend.remove).toHaveBeenCalledWith(parseFileRef(b.driveFileId).itemId, { permanent: true });
  });

  it('an unreachable drive fails ITS ids and leaves the other drive\'s purged', async () => {
    const a = await store({ fileId: '33333333-3333-4333-8333-333333333331' });
    active = 'onedrive';
    const b = await store({ fileId: '33333333-3333-4333-8333-333333333332' });
    ONEDRIVE.backend.remove.mockRejectedValueOnce(Object.assign(new Error('down'), { status: 503 }));

    const res = await purgeDocumentFiles(TENANT_ROW, [a.driveFileId, b.driveFileId]);

    expect(res.purged).toEqual([a.driveFileId]);
    expect(res.failed.map((f) => f.driveFileId)).toEqual([b.driveFileId]);
  });
});

describe('record stores', () => {
  const put = (id: string) => upsertRecord(CTX as any, 'identity' as any, CAT as any, id, () => ({ id, name: id }));

  it('updates in place when the workspace has not switched', async () => {
    await put('r1');
    const first = pointer!.driveFileId;
    await put('r2');
    expect(pointer!.driveFileId).toBe(first);
    expect(GOOGLE.backend.upload).toHaveBeenLastCalledWith(expect.objectContaining({ existingId: first }));
  });

  it('ROLLS FORWARD on the first write after a switch: whole store to the new drive, row repointed', async () => {
    await put('r1');
    const oldRef = pointer!.driveFileId;
    expect(isLegacyGoogleRef(oldRef)).toBe(true);

    active = 'onedrive';
    await put('r2');

    // A fresh file on the NEW drive — never an in-place update of the old id.
    expect(ONEDRIVE.backend.upload).toHaveBeenCalledTimes(1);
    expect(ONEDRIVE.backend.upload).toHaveBeenCalledWith(expect.objectContaining({ existingId: null }));
    expect(pointer!.driveFileId.startsWith(`c:${CONN}:`)).toBe(true);

    // Nothing the user already had was lost on the way: both records are there.
    const { store } = await readJsonStore(CTX as any, 'identity' as any, CAT as any);
    expect(Object.keys(store.records).sort()).toEqual(['r1', 'r2']);
    expect(store.revision).toBe(2);
  });

  it('leaves the old drive\'s copy alone — no delete, no move, no overwrite', async () => {
    await put('r1');
    active = 'onedrive';
    await put('r2');
    expect(GOOGLE.backend.remove).not.toHaveBeenCalled();
    expect(GOOGLE.backend.move).not.toHaveBeenCalled();
    expect(GOOGLE.backend.upload).toHaveBeenCalledTimes(1); // only the original write
  });

  it('after the roll-forward, later writes update the NEW drive\'s file in place', async () => {
    await put('r1');
    active = 'onedrive';
    await put('r2');
    const rolled = pointer!.driveFileId;
    await put('r3');
    expect(pointer!.driveFileId).toBe(rolled);
    expect(ONEDRIVE.backend.upload).toHaveBeenLastCalledWith(
      expect.objectContaining({ existingId: parseFileRef(rolled).itemId }),
    );
  });

  it('READS a store from the drive its pointer names, without touching the active drive', async () => {
    await put('r1');            // Google
    active = 'onedrive';        // switched, but nothing written yet
    ops = [];
    const { store } = await readJsonStore(CTX as any, 'identity' as any, CAT as any);
    expect(Object.keys(store.records)).toEqual(['r1']);
    expect(ops.every((o) => o.drive === 'google')).toBe(true);
  });

  it('switching BACK to the first drive rolls the store back forward again', async () => {
    await put('r1');
    active = 'onedrive';
    await put('r2');
    active = 'google';
    await put('r3');
    expect(isLegacyGoogleRef(pointer!.driveFileId)).toBe(true);
    const { store } = await readJsonStore(CTX as any, 'identity' as any, CAT as any);
    expect(Object.keys(store.records).sort()).toEqual(['r1', 'r2', 'r3']);
  });

  it('switching BACK reuses the store file still on that drive instead of adding a second one', async () => {
    await put('r1');
    const original = pointer!.driveFileId;
    active = 'onedrive';
    await put('r2');
    active = 'google';
    await put('r3');
    // Same file, overwritten with the current content — not a same-named twin.
    expect(GOOGLE.backend.upload).toHaveBeenLastCalledWith(expect.objectContaining({ existingId: original }));
    expect(pointer!.driveFileId).toBe(original);
    expect(GOOGLE.files.size).toBe(1);
  });

  it('still creates a fresh file when the lookup finds nothing or fails', async () => {
    await put('r1');
    active = 'onedrive';
    await put('r2');
    expect(ONEDRIVE.backend.findByName).toHaveBeenCalledTimes(1);
    expect(ONEDRIVE.backend.upload).toHaveBeenCalledWith(expect.objectContaining({ existingId: null }));

    active = 'google';
    GOOGLE.backend.findByName.mockRejectedValueOnce(new Error('boom'));
    await put('r3');
    expect(GOOGLE.backend.upload).toHaveBeenLastCalledWith(expect.objectContaining({ existingId: null }));
    expect(isLegacyGoogleRef(pointer!.driveFileId)).toBe(true);
  });
});
