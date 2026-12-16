import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Deleting what a drive switch left on the old drive: the safety rules of the
 * runner, and the wording and dates of the daily reminder. The database is a
 * small in-memory fake keyed by table; drizzle's `and` / `inArray` are replaced
 * so the fake can see which ids a query names.
 */

vi.mock('drizzle-orm', async (orig) => ({
  ...(await orig<typeof import('drizzle-orm')>()),
  and: (...parts: any[]) => ({ __and: parts }),
  inArray: (_col: any, values: any[]) => ({ __in: values }),
}));

let cleanup: any;
let files: Array<{ itemId: string; deletedAt: Date | null }>;
let connection: any;
let reminderConfig: { days: number | null };
const writeAudit = vi.fn(async (..._a: any[]) => {});
const retireEmptied = vi.fn(async (..._a: any[]) => []);
const collectLiveItemIds = vi.fn();
const remove = vi.fn();
let tenantRow: any;

const idsIn = (where: any): string[] | null => {
  const walk = (n: any): string[] | null => {
    if (!n || typeof n !== 'object') return null;
    if (n.__in) return n.__in;
    for (const p of n.__and ?? []) { const r = walk(p); if (r) return r; }
    return null;
  };
  return walk(where);
};

function builder(kind: string, table?: any, fields?: any) {
  const b: any = { kind, table, fields };
  b.from = (t: any) => { b.table = t; return b; };
  for (const m of ['innerJoin', 'limit', 'orderBy', 'onConflictDoNothing']) b[m] = () => b;
  b.set = (v: any) => { b.payload = v; return b; };
  b.values = (v: any) => { b.payload = v; return b; };
  b.where = (w: any) => { b.cond = w; return b; };
  b.returning = () => b;
  b.then = (res: any, rej: any) => Promise.resolve(run(b)).then(res, rej);
  return b;
}

function run(b: any): any {
  const s = schema;
  if (b.table === s.storageCleanups) {
    if (b.kind === 'update') {
      const { noticesSent, ...rest } = b.payload;
      Object.assign(cleanup, rest);
      return [cleanup];
    }
    return [cleanup];
  }
  if (b.table === s.storageConnections) return connection ? [connection] : [];
  if (b.table === s.storageCleanupFiles) {
    const ids = idsIn(b.cond);
    if (b.kind === 'select' && b.fields && 'total' in b.fields) return [{ total: files.length }];
    if (b.kind === 'select') return files.filter((f) => !f.deletedAt).map((f) => ({ itemId: f.itemId }));
    if (b.kind === 'update') {
      for (const f of files) if (!ids || ids.includes(f.itemId)) f.deletedAt = b.payload.deletedAt;
      return [];
    }
    if (b.kind === 'delete') { files = files.filter((f) => !(ids ?? []).includes(f.itemId)); return []; }
  }
  if (b.table === s.systemConfigs) return [{ days: reminderConfig.days }];
  return [];
}

vi.mock('@/lib/db', () => {
  const tx = {
    select: (fields?: any) => builder('select', undefined, fields),
    update: (t: any) => builder('update', t),
    insert: (t: any) => builder('insert', t),
    delete: (t: any) => builder('delete', t),
  };
  return { withTenant: async (_t: string, cb: any) => cb(tx), db: tx };
});
vi.mock('next/server', () => ({ after: (fn: any) => fn() }));
vi.mock('@/lib/audit', () => ({ ACTIONS: { storage: { old_data_deleted: 'x' } }, auditSentence: () => 'sentence', writeAudit: (...a: any[]) => writeAudit(...a) }));
vi.mock('@/lib/push', () => ({ sendPushNotification: vi.fn() }));
vi.mock('@/lib/storageDrives/refScan', () => ({ collectLiveItemIds: (...a: any[]) => collectLiveItemIds(...a) }));
vi.mock('@/lib/storageDrives/migrate', () => ({ loadTenant: async () => tenantRow }));
vi.mock('@/lib/storageDrives/migrationJob', () => ({ retireEmptied: (...a: any[]) => retireEmptied(...a) }));
vi.mock('@/lib/storageDrives/resolve', () => ({
  resolveStorageForObject: vi.fn(async () => ({ backend: { remove: (...a: any[]) => remove(...a) } })),
}));

import * as schema from '@/db/schema';
import { runCleanupJob } from '@/lib/storageDrives/cleanupJob';
import { getReminderDays, istDate, reminderNotice } from '@/lib/storageDrives/cleanup';

const actor = { id: 'u1', tenantId: 't1' };
const req = new Request('https://x.test');
const run1 = () => runCleanupJob({ cleanupId: 'c1', tenantId: 't1', actor, req });

beforeEach(() => {
  vi.clearAllMocks();
  cleanup = {
    id: 'c1', tenantId: 't1', status: 'deleting', provider: 'google_drive', companyId: null,
    connectionId: null, sourceKey: 'null:google_drive', accountEmail: 'me@example.com',
  };
  files = [{ itemId: 'a', deletedAt: null }, { itemId: 'b', deletedAt: null }, { itemId: 'c', deletedAt: null }];
  tenantRow = { id: 't1', googleDriveTokens: 'sealed', googleAccountEmail: 'Me@Example.com' };
  connection = null;
  reminderConfig = { days: null };
  collectLiveItemIds.mockResolvedValue({ ids: new Set<string>(), unreadable: 0 });
  remove.mockResolvedValue(undefined);
});

describe('deleting the old copy', () => {
  it('moves every recorded file to the trash, then finishes and unlinks the old drive', async () => {
    await run1();
    expect(remove.mock.calls.map((c) => c[0]).sort()).toEqual(['a', 'b', 'c']);
    // trash, never permanent
    for (const c of remove.mock.calls) expect(c[1]).toBeUndefined();
    expect(cleanup.status).toBe('deleted');
    expect(cleanup.deletedFiles).toBe(3);
    expect(files.every((f) => f.deletedAt)).toBe(true);
    expect(writeAudit).toHaveBeenCalledTimes(1);
    expect(retireEmptied).toHaveBeenCalledTimes(1);
    expect((retireEmptied.mock.calls[0] as any[])[0].sourceKeys).toEqual(new Set(['null:google_drive']));
  });

  it('never deletes a file the records still use, and drops it from the list', async () => {
    collectLiveItemIds.mockResolvedValue({ ids: new Set(['b']), unreadable: 0 });
    await run1();
    expect(remove.mock.calls.map((c) => c[0]).sort()).toEqual(['a', 'c']);
    expect(files.map((f) => f.itemId)).toEqual(['a', 'c']);
    expect(cleanup.status).toBe('deleted');
  });

  it('deletes nothing when a store could not be read', async () => {
    collectLiveItemIds.mockResolvedValue({ ids: new Set<string>(), unreadable: 1 });
    await run1();
    expect(remove).not.toHaveBeenCalled();
    expect(cleanup.status).toBe('ready');
    expect(cleanup.lastError).toMatch(/Nothing was deleted/);
    expect(retireEmptied).not.toHaveBeenCalled();
  });

  it('refuses when the drive is signed in with a different account', async () => {
    tenantRow.googleAccountEmail = 'someone.else@example.com';
    await run1();
    expect(remove).not.toHaveBeenCalled();
    expect(cleanup.status).toBe('unavailable');
    expect(cleanup.lastError).toMatch(/different account/);
  });

  it('refuses when the drive is no longer connected', async () => {
    tenantRow.googleDriveTokens = null;
    await run1();
    expect(remove).not.toHaveBeenCalled();
    expect(cleanup.status).toBe('unavailable');
  });

  it('checks the account of a connection row too', async () => {
    cleanup.connectionId = '11111111-1111-4111-8111-111111111111';
    cleanup.provider = 'onedrive';
    connection = { tokens: 'sealed', status: 'active', accountEmail: 'other@example.com' };
    await run1();
    expect(cleanup.status).toBe('unavailable');
    expect(remove).not.toHaveBeenCalled();
  });

  it('keeps going past a failed file, hands the rest back for another try and does not unlink', async () => {
    remove.mockImplementation(async (id: string) => { if (id === 'b') throw new Error('boom'); });
    await run1();
    expect(cleanup.status).toBe('ready');
    expect(cleanup.lastError).toMatch(/1 file could not be deleted/);
    expect(files.find((f) => f.itemId === 'b')!.deletedAt).toBeNull();
    expect(files.filter((f) => f.deletedAt).map((f) => f.itemId).sort()).toEqual(['a', 'c']);
    expect(retireEmptied).not.toHaveBeenCalled();

    // The retry only touches what is left.
    remove.mockReset().mockResolvedValue(undefined);
    cleanup.status = 'deleting';
    await run1();
    expect(remove.mock.calls.map((c) => c[0])).toEqual(['b']);
    expect(cleanup.status).toBe('deleted');
  });
});

describe('the daily reminder', () => {
  it('counts the day in India, where the daily run is scheduled', () => {
    expect(istDate(new Date('2026-12-15T20:00:00Z'))).toBe('2026-12-16');
    expect(istDate(new Date('2026-12-15T10:00:00Z'))).toBe('2026-12-15');
  });

  it('says how many reminders there are and links to the right Settings page', () => {
    const personal = reminderNotice({ id: 'c1', provider: 'google_drive', companyId: null }, 2, 5, '2026-12-16');
    expect(personal.message).toContain('reminder 2 of 5');
    expect(personal.title).toContain('Google Drive');
    expect(personal.link).toBe('/settings');
    expect(personal.dedupeKey).toBe('old-drive:c1:2026-12-16');
    const company = reminderNotice({ id: 'c2', provider: 'onedrive', companyId: 'co-1' }, 1, 5, '2026-12-16');
    expect(company.link).toBe('/settings?company=co-1');
  });

  it('uses the super admin number of days, or 5', async () => {
    reminderConfig.days = 3;
    expect(await getReminderDays()).toBe(3);
    reminderConfig.days = null;
    expect(await getReminderDays()).toBe(5);
    reminderConfig.days = 0;
    expect(await getReminderDays()).toBe(5);
    reminderConfig.days = 99;
    expect(await getReminderDays()).toBe(5);
  });
});
