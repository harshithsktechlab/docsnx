import { describe, it, expect } from 'vitest';
import { fileUnitsOf, sourceFileOf } from '@/lib/records/scanFileUnits';

const pdf = (n: number, id = 'a', name = 'Report.pdf') =>
  Array.from({ length: n }, (_, i) => ({
    fileName: `Report (Page ${i + 1}).jpg`, originalName: name, sourceId: id,
  }));

describe('fileUnitsOf', () => {
  it('shows a five-page PDF as ONE document with five pages', () => {
    const files = pdf(5);
    expect(fileUnitsOf([0, 1, 2, 3, 4], files)).toEqual([
      { key: 0, indices: [0, 1, 2, 3, 4], label: 'Report.pdf', pageCount: 5 },
    ]);
  });

  it('keeps separate uploads separate, even with the same file name', () => {
    const files = [...pdf(2, 'a'), ...pdf(2, 'b')];
    const units = fileUnitsOf([0, 1, 2, 3], files);
    expect(units.map((u) => u.indices)).toEqual([[0, 1], [2, 3]]);
  });

  it('lists a single image as its own one-page document, by the name it was uploaded with', () => {
    const files = [{ fileName: 'bill.jpg', originalName: 'bill.png', sourceId: 'img' }];
    expect(fileUnitsOf([0], files)).toEqual([{ key: 0, indices: [0], label: 'bill.png', pageCount: 1 }]);
  });

  it('treats entries without a sourceId as one document each', () => {
    const files = [{ fileName: 'x.jpg' }, { fileName: 'y.jpg' }];
    expect(fileUnitsOf([0, 1], files).map((u) => u.label)).toEqual(['x.jpg', 'y.jpg']);
  });

  it('follows the record\'s own order and skips indices that point at nothing', () => {
    const files = [...pdf(2, 'a'), { fileName: 'z.jpg', originalName: 'z.png', sourceId: 'z' }];
    expect(fileUnitsOf([2, 0, 1, 9], files).map((u) => u.label)).toEqual(['z.png', 'Report.pdf']);
    expect(fileUnitsOf(undefined, files)).toEqual([]);
  });
});

describe('sourceFileOf', () => {
  const picked = (name: string, tag = name) => ({ name, tag });

  it('gives every page of a split PDF the one file that was picked', () => {
    const files = [picked('Report.pdf')];
    expect(sourceFileOf(3, pdf(5), files)).toBe(files[0]);
  });

  it('matches by name, so a file the server skipped does not shift the rest', () => {
    const files = [picked('locked.pdf'), picked('Report.pdf')];
    expect(sourceFileOf(0, pdf(2), files)).toBe(files[1]);
  });

  it('tells two files with the same name apart by upload order', () => {
    const uploaded = [...pdf(2, 'a'), ...pdf(2, 'b')];
    const files = [picked('Report.pdf', 'first'), picked('Report.pdf', 'second')];
    expect(sourceFileOf(1, uploaded, files)).toBe(files[0]);
    expect(sourceFileOf(2, uploaded, files)).toBe(files[1]);
  });

  it('gives nothing when the file is no longer held', () => {
    expect(sourceFileOf(0, pdf(1), [])).toBeNull();
    expect(sourceFileOf(9, pdf(1), [picked('Report.pdf')])).toBeNull();
  });
});
