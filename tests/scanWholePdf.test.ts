/**
 * A scanned PDF is saved as ONE complete PDF — and never as fewer pages than it
 * has. `scratchPagesForRecord` picks what a scanned record stores; every
 * "falls back to the pages" case below is a case where storing the original
 * would add, drop or expose something it should not.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { scratchPagesForRecord } from '@/lib/records/scanWholePdf';

let dir = '';
const original = () => join(dir, 'original_123_Report.pdf');

/** The five page entries /api/ai/scan returns for one five-page PDF. */
const pagesOf = (n = 5, over: Record<string, unknown> = {}) =>
  Array.from({ length: n }, (_, i) => {
    const filePath = join(dir, `123_page-${i + 1}.jpg`);
    writeFileSync(filePath, Buffer.from(`p${i + 1}`));
    return {
      filePath, mimeType: 'image/jpeg', pageNumber: i + 1, totalPages: n,
      sourceId: 'src-a', sourcePath: original(), ...over,
    };
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'docsnx-scan-'));
  writeFileSync(original(), Buffer.from('%PDF-1.4 original'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('scratchPagesForRecord', () => {
  it('stores the ORIGINAL PDF, once, when the record holds every page of it', () => {
    expect(scratchPagesForRecord(pagesOf(5))).toEqual([
      { filePath: original(), mimeType: 'application/pdf', pageNumber: 1, whole: true },
    ]);
  });

  it('also keeps a single-page PDF a PDF', () => {
    expect(scratchPagesForRecord(pagesOf(1))).toEqual([
      { filePath: original(), mimeType: 'application/pdf', pageNumber: 1, whole: true },
    ]);
  });

  it('falls back to the page images when pages are missing from the record', () => {
    // The reviewer took pages out: storing the whole original would put them back.
    const three = pagesOf(5).slice(0, 3);
    const out = scratchPagesForRecord(three);
    expect(out).toHaveLength(3);
    expect(out.every((p) => !p.whole)).toBe(true);
  });

  it('falls back when the same page is listed twice instead of every page once', () => {
    const pages = pagesOf(3);
    pages[2] = { ...pages[2], pageNumber: 2 };
    expect(scratchPagesForRecord(pages).every((p) => !p.whole)).toBe(true);
  });

  it('falls back when the record mixes a PDF with another file', () => {
    const mixed = [...pagesOf(2), { ...pagesOf(1)[0], sourcePath: undefined, sourceId: 'img', totalPages: 1 }];
    const out = scratchPagesForRecord(mixed);
    expect(out).toHaveLength(3);
    expect(out.every((p) => !p.whole)).toBe(true);
  });

  it('falls back when two different PDFs are in one record', () => {
    const second = join(dir, 'original_456_Other.pdf');
    writeFileSync(second, 'x');
    const out = scratchPagesForRecord([
      ...pagesOf(1),
      { ...pagesOf(1)[0], sourcePath: second, sourceId: 'src-b' },
    ]);
    expect(out.every((p) => !p.whole)).toBe(true);
  });

  it('falls back when the original is gone — never to nothing', () => {
    rmSync(original());
    const out = scratchPagesForRecord(pagesOf(5));
    expect(out).toHaveLength(5);
    expect(out.every((p) => !p.whole)).toBe(true);
  });

  it('refuses a source path that is not the scanner\'s original', () => {
    const notOriginal = join(dir, 'secret.pdf');
    writeFileSync(notOriginal, 'x');
    expect(scratchPagesForRecord(pagesOf(2, { sourcePath: notOriginal })).every((p) => !p.whole)).toBe(true);
    const notPdf = join(dir, 'original_1_x.txt');
    writeFileSync(notPdf, 'x');
    expect(scratchPagesForRecord(pagesOf(2, { sourcePath: notPdf })).every((p) => !p.whole)).toBe(true);
  });

  it('refuses a source path outside any scan directory', () => {
    // The paths arrive in a request body.
    expect(scratchPagesForRecord(pagesOf(2, { sourcePath: '/etc/original_passwd.pdf' }))
      .every((p) => !p.whole)).toBe(true);
  });

  it('refuses an original from a DIFFERENT scan directory than the pages', () => {
    const other = mkdtempSync(join(tmpdir(), 'docsnx-scan-'));
    try {
      const foreign = join(other, 'original_9_Other.pdf');
      writeFileSync(foreign, 'x');
      expect(scratchPagesForRecord(pagesOf(2, { sourcePath: foreign })).every((p) => !p.whole)).toBe(true);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('leaves images, and records with no PDF original, exactly as they were', () => {
    const image = [{ filePath: join(dir, 'a.jpg'), mimeType: 'image/jpeg', pageNumber: 1, totalPages: 1 }];
    expect(scratchPagesForRecord(image)).toEqual([
      { filePath: join(dir, 'a.jpg'), mimeType: 'image/jpeg', pageNumber: 1 },
    ]);
    expect(scratchPagesForRecord([])).toEqual([]);
  });
});
