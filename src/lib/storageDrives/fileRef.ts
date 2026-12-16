/**
 * A reference to one object on one drive, as stored in Postgres and in the
 * encrypted record stores.
 *
 *   plain id              on the tenant's ORIGINAL Google grant (every object
 *                         written before more than one drive existed, and
 *                         everything a Google-only tenant ever writes)
 *   c:<connectionId>:<id> on a drive in `storage_connections`
 *
 * ── WHY THE DRIVE RIDES INSIDE THE ID ──────────────────────────────────────
 * A workspace can switch drives, and the objects already stored have to stay
 * reachable on the drive they were written to. Every place that remembers an
 * object — `documents.file_drive_id`, each page and attachment in the record
 * store, the store pointer rows, the purge lists — already stores "the id" as one
 * string. Putting the drive into that string means all of them carry it with no
 * new column to keep in step and no signature to thread a connection through.
 *
 * A plain id stays a plain id, so nothing written so far changes meaning.
 * Fits the 128-character columns: 2 + 36 + 1 + a Graph item id (≤ ~60).
 */

const PREFIX = 'c:';
const REF = /^c:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;

export function makeFileRef(connectionId: string | null | undefined, itemId: string): string {
  return connectionId ? `${PREFIX}${connectionId}:${itemId}` : itemId;
}

export function parseFileRef(ref: string): { connectionId: string | null; itemId: string } {
  const m = REF.exec(ref);
  return m ? { connectionId: m[1].toLowerCase(), itemId: m[2] } : { connectionId: null, itemId: ref };
}

/** True for an id on the tenant's original Google grant — the only kind the Google-only tools may touch. */
export function isLegacyGoogleRef(ref: string): boolean {
  return !REF.test(ref);
}

/** `starts_with` pattern for counting what lives on a connection. */
export function refPrefixFor(connectionId: string): string {
  return `${PREFIX}${connectionId}:`;
}
