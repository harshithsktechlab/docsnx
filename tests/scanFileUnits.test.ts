import { describe, it, expect } from 'vitest';
import { fileUnitsOf } from '@/lib/records/scanFileUnits';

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
