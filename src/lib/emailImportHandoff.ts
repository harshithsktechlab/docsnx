/**
 * ── ATTACHMENTS CHOSEN IN THE EMAIL REVIEW LIST, OPENED IN POWER SCAN ───────
 *
 * Same trick as ./pendingUpload: a `File` cannot ride in a URL, but App Router
 * navigations are client-side and keep module memory, so the review page leaves
 * the downloaded files here and Power Scan takes them on mount.
 *
 * Separate from `pendingUpload` on purpose. That one hands a SINGLE file to the
 * Document Manager's form and only sends two or more to Power Scan; an email
 * import must always land in Power Scan (it is the AI categorising step the
 * person has been promised), whatever the count — and it must also carry the
 * candidate ids, so the scan page can mark them imported once they are saved.
 *
 * Read-and-clear: a hand-over must not reappear on a later visit.
 */
export interface EmailImportItem {
  /** `email_candidates.id` — what gets marked imported after the save. */
  id: string;
  file: File;
}

let pending: EmailImportItem[] | null = null;

export function stashEmailImport(items: EmailImportItem[]): void {
  pending = items.length ? items : null;
}

export function takeEmailImport(): EmailImportItem[] | null {
  const items = pending;
  pending = null;
  return items;
}

/** "scan 1.PDF" and "scan 1.pdf" and a re-encoded "scan 1.jpg" are one document. */
export function importStem(name: string): string {
  const base = (name || '').toLowerCase().trim();
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}
