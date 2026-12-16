/**
 * ╔══════════════════════════════════════════════════════════════════════════╗
 * ║   A SCANNED PDF IS SAVED AS ONE COMPLETE PDF                             ║
 * ╚══════════════════════════════════════════════════════════════════════════╝
 *
 * The scanner cuts every PDF into one JPEG per page because the model reads
 * images. That is a READING detail. It must not become a STORAGE detail: the
 * Document Manager keeps an uploaded PDF as a PDF, and a bulk scan used to save
 * the same file as N page JPEGs under a `.pdf` name.
 *
 * `scratchPagesForRecord` decides what a scanned record actually stores:
 *
 *   · the record holds EVERY page of one PDF, and that PDF's original is still
 *     in the scan's scratch directory → the original, as the single page.
 *   · anything else (images, TIFF, office scans, a record that mixes files, an
 *     original that is gone) → the page images, all of them, exactly as before.
 *
 * It never returns fewer pages than the record was given: the fallback is
 * always "the pages", never "nothing".
 *
 * Every path arrives from a request body, so each one is confined to a scan
 * scratch directory (`scanScratchDirFor`) before it is trusted — the same guard
 * every other read of these paths goes through.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { scanScratchDirFor } from '@/lib/documentProcessor';

/** One page as the save pipeline reads it back from the scratch directory. */
export interface ScratchPageDescriptor {
  filePath: string;
  mimeType?: string;
  pageNumber?: number;
  /**
   * This "page" is a whole source file, not one page of it. Its identity for the
   * duplicate check is the file's own bytes — see `sourceHashFor`.
   */
  whole?: boolean;
}

/** What `/api/ai/scan` returned for one page, as the browser handed it back. */
export interface ScannedFileRef {
  filePath: string;
  mimeType?: string;
  pageNumber?: number;
  totalPages?: number;
  sourceId?: string;
  sourcePath?: string;
}

/** The original PDF a record is made of, if the record holds all of it. */
function wholePdfFor(files: readonly ScannedFileRef[]): ScratchPageDescriptor | null {
  const first = files[0];
  const sourcePath = typeof first?.sourcePath === 'string' ? first.sourcePath : '';
  if (!sourcePath) return null;

  // The original must be what the scanner wrote: a PDF named `original_*`, in a
  // scan scratch directory — not any readable path a caller names.
  if (path.extname(sourcePath).toLowerCase() !== '.pdf') return null;
  if (!path.basename(sourcePath).startsWith('original_')) return null;
  const dir = scanScratchDirFor(sourcePath);
  if (!dir) return null;

  // Every file of the record is a page of THAT PDF, in its directory.
  for (const f of files) {
    if (f?.sourcePath !== sourcePath) return null;
    if (scanScratchDirFor(f.filePath) !== dir) return null;
  }

  // ALL of its pages, each once. A record holding three of five pages is not
  // "the PDF", and storing the whole original for it would silently add pages
  // the reviewer took out.
  const total = Number(first.totalPages);
  if (!Number.isInteger(total) || total < 1 || files.length !== total) return null;
  const numbers = new Set(files.map((f) => Number(f.pageNumber)));
  if (numbers.size !== total) return null;
  for (let n = 1; n <= total; n += 1) if (!numbers.has(n)) return null;

  if (!existsSync(path.resolve(sourcePath))) return null;

  return { filePath: sourcePath, mimeType: 'application/pdf', pageNumber: 1, whole: true };
}

export function scratchPagesForRecord(
  files: readonly ScannedFileRef[],
): ScratchPageDescriptor[] {
  if (files.length === 0) return [];
  const whole = wholePdfFor(files);
  if (whole) return [whole];
  return files.map((f) => ({
    filePath: f.filePath, mimeType: f.mimeType, pageNumber: f.pageNumber,
  }));
}
