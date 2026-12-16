/**
 * One uploaded PDF is one document: however the model grouped its pages, they
 * all end up in a single record. Different uploads may still share a record.
 */
import { describe, it, expect } from 'vitest';
import { keepEachPdfWhole } from '@/lib/records/scanGrouping';

const pdf = (name: string, n: number) =>
  Array.from({ length: n }, (_, i) => ({
    fileName: `${name} (Page ${i + 1}).jpg`, originalName: name, pageNumber: i + 1, totalPages: n,
  }));
const image = (name: string) => ({ fileName: name, originalName: name, pageNumber: 1, totalPages: 1 });
const rec = (fileIndices: number[], documentKey: string, extra: object = {}) =>
  ({ kind: 'record', fileIndices, holderName: 'Harshit', extractedData: { documentKey }, ...extra });

describe('keepEachPdfWhole', () => {
  it('merges same-category fragments of one PDF', () => {
    const out = keepEachPdfWhole(
      [rec([0, 1, 2], 'lab_reports'), rec([3, 4, 5, 6], 'lab_reports'), rec([7, 8, 9], 'lab_reports')],
      pdf('Health.pdf', 10),
    );
    expect(out).toHaveLength(1);
    expect(out[0].fileIndices).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('merges fragments of DIFFERENT categories too, keeping the record with most pages', () => {
    const out = keepEachPdfWhole(
      [rec([0], 'pan_card', { title: 'small' }), rec([1, 2, 3, 4], 'lab_reports', { title: 'big' })],
      pdf('Report.pdf', 5),
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ title: 'big', fileIndices: [0, 1, 2, 3, 4] });
  });

  it('keeps two different PDFs as separate records', () => {
    const pages = [...pdf('A.pdf', 2), ...pdf('B.pdf', 2)];
    const out = keepEachPdfWhole([rec([0, 1], 'x'), rec([2, 3], 'y')], pages);
    expect(out.map((r) => r.fileIndices)).toEqual([[0, 1], [2, 3]]);
  });

  it('leaves a PDF grouped with another upload grouped, and pulls its stray page in', () => {
    const pages = [...pdf('A.pdf', 3), image('b.jpg')];
    const out = keepEachPdfWhole([rec([0, 1, 3], 'x'), rec([2], 'x')], pages);
    expect(out).toHaveLength(1);
    expect(out[0].fileIndices).toEqual([0, 1, 2, 3]);
  });

  it('never touches single images', () => {
    const out = keepEachPdfWhole([rec([0], 'x'), rec([1], 'x')], [image('a.jpg'), image('b.jpg')]);
    expect(out.map((r) => r.fileIndices)).toEqual([[0], [1]]);
  });

  it('re-attaches a page the model dropped, and keeps records that had no pages', () => {
    const out = keepEachPdfWhole([rec([0, 1], 'x'), rec([], 'todo')], pdf('A.pdf', 3));
    expect(out).toHaveLength(2);
    expect(out[0].fileIndices).toEqual([0, 1, 2]);
  });
});
