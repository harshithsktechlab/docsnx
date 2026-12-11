/**
 * Where a record in an encrypted store remembers its files.
 *
 * A record names its Drive objects in three shapes: the primary `driveFileId`
 * (the same object as `pages[0]` for a scan, the only one for an older record),
 * one entry per page, and the photo attachments with their thumbnails. Anything
 * that moves files between drives has to find all of them and rewrite all of
 * them — missing one leaves a file that opens from the old drive until it is
 * disconnected, and then not at all.
 *
 * Kept in one place so "which refs does a record own" has a single answer; the
 * delete path (`removeRecordFromStore`) reads the same fields.
 */

export interface RecordRef {
  ref: string;
  /** The `fileId` the object was sealed under, when it has one (pages, photos, thumbnails). */
  fileId?: string;
}

/** Every distinct Drive reference a record owns, with the id it was sealed under. */
export function listRecordRefs(record: unknown): RecordRef[] {
  const r = (record ?? {}) as any;
  const out = new Map<string, RecordRef>();
  const add = (ref: unknown, fileId?: unknown) => {
    if (typeof ref !== 'string' || !ref) return;
    const existing = out.get(ref);
    if (existing) {
      // The primary and pages[0] name the same object; keep the one that knows its fileId.
      if (!existing.fileId && typeof fileId === 'string') existing.fileId = fileId;
      return;
    }
    out.set(ref, { ref, ...(typeof fileId === 'string' ? { fileId } : {}) });
  };

  if (Array.isArray(r.pages)) for (const p of r.pages) add(p?.driveFileId, p?.fileId);
  add(r.driveFileId);
  if (Array.isArray(r.attachments)) {
    for (const a of r.attachments) {
      add(a?.driveFileId, a?.id);
      add(a?.thumb?.driveFileId, a?.thumb?.fileId);
    }
  }
  return [...out.values()];
}

/**
 * Replaces refs per `mapping` (old → new), in place. A ref is only replaced when
 * it still equals the old value, so a record changed since the mapping was made
 * keeps whatever it now points at. Returns the old refs it replaced.
 */
export function rewriteRecordRefs(record: unknown, mapping: ReadonlyMap<string, string>): string[] {
  const r = (record ?? {}) as any;
  const replaced: string[] = [];
  const swap = (holder: any, key: string) => {
    const current = holder?.[key];
    if (typeof current !== 'string') return;
    const next = mapping.get(current);
    if (next && next !== current) {
      holder[key] = next;
      replaced.push(current);
    }
  };

  if (Array.isArray(r.pages)) for (const p of r.pages) swap(p, 'driveFileId');
  swap(r, 'driveFileId');
  if (Array.isArray(r.attachments)) {
    for (const a of r.attachments) {
      swap(a, 'driveFileId');
      if (a?.thumb) swap(a.thumb, 'driveFileId');
    }
  }
  return replaced;
}
