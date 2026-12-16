/**
 * `processUpload` tells the review screen which pages are ONE document, and
 * where the original PDF is so the save can store it whole.
 *
 * Needs poppler (`pdftoppm`); skipped on a host without it, like the page
 * pipeline itself.
 */
import { describe, it, expect } from 'vitest';
import { existsSync } from 'fs';
import path from 'path';

import { processUpload, rasterisationTooling, scanScratchDirFor } from '@/lib/documentProcessor';

// A two-page PDF, written by hand. poppler repairs the xref table it lacks.
const TWO_PAGE_PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj
4 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj
trailer<</Root 1 0 R/Size 5>>
%%EOF
`;

const fileOf = (name: string, body: string | Buffer, type: string) => ({
  name, type, size: Buffer.byteLength(body),
  arrayBuffer: async () => {
    const b = Buffer.from(body);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  },
});

describe.skipIf(!rasterisationTooling().pdftoppm)('processUpload source tags', () => {
  it('marks every page of one PDF with the same sourceId and the original PDF', async () => {
    const pages = await processUpload(fileOf('Report.pdf', TWO_PAGE_PDF, 'application/pdf'));

    expect(pages).toHaveLength(2);
    expect(new Set(pages.map((p) => p.sourceId)).size).toBe(1);
    expect(pages[0].sourceId).toBeTruthy();

    const source = pages[0].sourcePath!;
    expect(source).toBeTruthy();
    expect(pages.every((p) => p.sourcePath === source)).toBe(true);
    expect(path.basename(source)).toMatch(/^original_.*\.pdf$/);
    expect(existsSync(source)).toBe(true);
    // Beside the pages, inside the same private scan directory.
    expect(scanScratchDirFor(source)).toBe(scanScratchDirFor(pages[0].filePath));
  });

  it('gives two uploads of the same name different sourceIds', async () => {
    const a = await processUpload(fileOf('scan.pdf', TWO_PAGE_PDF, 'application/pdf'));
    const b = await processUpload(fileOf('scan.pdf', TWO_PAGE_PDF, 'application/pdf'));
    expect(a[0].sourceId).not.toBe(b[0].sourceId);
  });

  it('tags an image with a sourceId but no PDF original', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const pages = await processUpload(fileOf('bill.png', png, 'image/png'));
    expect(pages[0].sourceId).toBeTruthy();
    expect(pages[0].sourcePath).toBeUndefined();
  });
});
