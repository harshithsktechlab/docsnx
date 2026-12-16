import { describe, it, expect } from 'vitest';
import { listRecordRefs, rewriteRecordRefs } from '@/lib/storageDrives/storeRefs';

const record = () => ({
  id: 'r1',
  driveFileId: 'g-page1',
  pages: [
    { page: 1, fileId: 'f-1', driveFileId: 'g-page1' },
    { page: 2, fileId: 'f-2', driveFileId: 'g-page2' },
  ],
  attachments: [
    { id: 'att-1', driveFileId: 'g-photo', thumb: { fileId: 'att-1-t', driveFileId: 'g-thumb' } },
  ],
});

describe('listRecordRefs', () => {
  it('finds the primary, every page, each photo and its thumbnail — once each', () => {
    const refs = listRecordRefs(record());
    expect(refs.map((r) => r.ref).sort()).toEqual(['g-page1', 'g-page2', 'g-photo', 'g-thumb']);
  });

  it('keeps the sealed-under id, including for the primary that repeats pages[0]', () => {
    const byRef = Object.fromEntries(listRecordRefs(record()).map((r) => [r.ref, r.fileId]));
    expect(byRef['g-page1']).toBe('f-1');
    expect(byRef['g-photo']).toBe('att-1');
    expect(byRef['g-thumb']).toBe('att-1-t');
  });

  it('copes with a record that has no file at all', () => {
    expect(listRecordRefs({ id: 'x' })).toEqual([]);
    expect(listRecordRefs(null)).toEqual([]);
  });
});

describe('rewriteRecordRefs', () => {
  it('replaces every place a moved ref appears and reports what it replaced', () => {
    const r = record();
    const replaced = rewriteRecordRefs(r, new Map([
      ['g-page1', 'n-page1'], ['g-page2', 'n-page2'], ['g-photo', 'n-photo'], ['g-thumb', 'n-thumb'],
    ]));
    expect(r.driveFileId).toBe('n-page1');
    expect(r.pages.map((p) => p.driveFileId)).toEqual(['n-page1', 'n-page2']);
    expect(r.attachments[0].driveFileId).toBe('n-photo');
    expect(r.attachments[0].thumb.driveFileId).toBe('n-thumb');
    expect(new Set(replaced)).toEqual(new Set(['g-page1', 'g-page2', 'g-photo', 'g-thumb']));
  });

  it('leaves a ref alone when the record no longer holds the one that was copied', () => {
    const r = record();
    r.pages[1].driveFileId = 'edited-since';
    rewriteRecordRefs(r, new Map([['g-page2', 'n-page2']]));
    expect(r.pages[1].driveFileId).toBe('edited-since');
  });

  it('does nothing for an empty mapping', () => {
    const r = record();
    expect(rewriteRecordRefs(r, new Map())).toEqual([]);
    expect(r).toEqual(record());
  });
});
