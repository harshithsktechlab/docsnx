/**
 * A scanned record's files, as the DOCUMENTS the member uploaded.
 *
 * `/api/ai/scan` returns one entry per PAGE image — a five-page PDF is five
 * entries — because that is what the model reads. The review screen used to list
 * those entries as they came, which showed one document as "(Page 1).jpg …
 * (Page 5).jpg" and let a page be moved away from, or dropped out of, the
 * document it belongs to.
 *
 * A UNIT is what the member actually handed over: all the pages of one uploaded
 * file, together. Moving or removing acts on a whole unit, so a page can never
 * be separated from its document.
 *
 * Pure, so it is testable without rendering the 2,600-line review page.
 */
export interface ScanFileEntry {
  fileName?: string;
  originalName?: string;
  /** The same on every page of one uploaded file. */
  sourceId?: string;
}

export interface ScanFileUnit {
  /** Stable React key: the first page's index. */
  key: number;
  /** Indices into `uploadedFiles`, in page order — act on all of them together. */
  indices: number[];
  /** The name the member recognises: the file they uploaded. */
  label: string;
  pageCount: number;
}

export function fileUnitsOf(
  fileIndices: readonly number[] | null | undefined,
  uploadedFiles: ReadonlyArray<ScanFileEntry | null | undefined>,
): ScanFileUnit[] {
  const units: ScanFileUnit[] = [];
  const bySource = new Map<string, ScanFileUnit>();

  for (const index of fileIndices ?? []) {
    const meta = uploadedFiles[index];
    if (!meta) continue;

    const sourceId = meta.sourceId;
    const existing = sourceId ? bySource.get(sourceId) : undefined;
    if (existing) {
      existing.indices.push(index);
      existing.pageCount += 1;
      continue;
    }

    const unit: ScanFileUnit = {
      key: index,
      indices: [index],
      label: meta.originalName || meta.fileName || 'Document',
      pageCount: 1,
    };
    units.push(unit);
    if (sourceId) bySource.set(sourceId, unit);
  }

  return units;
}

/**
 * The picked file a scanned page came from, so it can be looked at before save.
 *
 * Matched by NAME, not by position: the server skips a file it cannot read (a
 * locked PDF), so the nth result is not the nth file. Only where two files
 * share a name — two phone photos both called image.jpg — does their order
 * decide, through `sourceId`.
 */
export function sourceFileOf<F extends { name: string }>(
  index: number,
  uploadedFiles: ReadonlyArray<ScanFileEntry | null | undefined>,
  files: readonly F[],
): F | null {
  const meta = uploadedFiles[index];
  const name = meta?.originalName || meta?.fileName;
  if (!name) return null;

  const sameName = files.filter((f) => f.name === name);
  if (sameName.length <= 1) return sameName[0] ?? null;

  const sources = [...new Set(uploadedFiles
    .filter((entry) => (entry?.originalName || entry?.fileName) === name)
    .map((entry) => entry?.sourceId))];
  return sameName[sources.indexOf(meta?.sourceId)] ?? sameName[0];
}
