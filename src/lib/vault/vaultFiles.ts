import crypto from 'crypto';
import type { TenantDriveRow } from '../googleDrive';
import { makeFileRef, parseFileRef } from '../storageDrives/fileRef';
import { resolveStorageForObject, resolveWriteStorage } from '../storageDrives/resolve';
import { type CategoryKey, categoryLabel } from '../documentCategories';
import { openBuffer, sealBuffer } from '../tenantCrypto';
import { toVaultError } from './vaultErrors';
import {
  buildDocumentFileName,
  documentAppProperties,
  documentFolderPath,
} from './vaultNaming';

/**
 * Encrypted document bytes on the tenant's Google Drive.
 *
 *   /DocsNX_Data/Personal/Documents/<module_key>/<document_key>/doc-…__uid-….enc
 *   /DocsNX_Data/Business/<companyId>/Documents/<module_key>/<document_key>/…
 *
 * Google stores ciphertext and an opaque filename: no title, no MIME type, no
 * hint of what the document is. The real mime type lives only in Postgres and
 * in the file's private appProperties.
 *
 * Deliberately separate from src/lib/upload.ts — `saveUploadedFile` is shared by
 * twelve other modules, and this slice is documents-only.
 */

export interface StoreDocumentFileInput {
  tenant: TenantDriveRow & { id: string };
  /**
   * REQUIRED, and `null` is the personal answer.
   *
   * Deliberately not optional. An omitted scope would default to personal and
   * silently write a company's bytes into the personal folder tree under a
   * personal AAD — a wrong answer that looks like a working upload until
   * someone tries to find the file. Making every caller state it turns that
   * into a compile error.
   */
  companyId: string | null;
  documentId: string;
  ownerId: string;
  categoryKey: CategoryKey;
  bytes: Buffer;
  /**
   * Which file OF this record — one page of a multi-page document.
   *
   * Omitted for a single-file record, which keeps the two-segment filename and
   * the record-id AAD that predate multi-page support.
   */
  fileId?: string | null;
  /** Overwrite this Drive file instead of creating a new one (replace flow). */
  existingFileId?: string | null;
}

export interface StoredDocumentFile {
  driveFileId: string;
  driveFolderId: string;
  /** sha256 of the PLAINTEXT — lets a re-upload be recognised as identical. */
  contentHash: string;
  /** Ciphertext byte count. The plaintext size is what quota bills against. */
  encryptedSize: number;
  keyVersion: number;
}

/**
 * AAD binds the ciphertext to exactly one FILE of one document, in one category
 * of one tenant.
 *
 * When a record has pages, `id` is the page's own `fileId` rather than the
 * record id. Binding every page to the record id instead would make the pages
 * interchangeable: page three would decrypt cleanly in page one's slot, so a
 * reordering — accidental or deliberate — would go undetected.
 *
 * A single-file record omits `fileId` and keeps the record-id form, so
 * ciphertext written before multi-page support still opens.
 */
function fileAad(
  tenantId: string,
  companyId: string | null | undefined,
  categoryKey: CategoryKey,
  documentId: string,
  fileId?: string | null,
) {
  return {
    tenantId,
    // Explicitly null for a personal record rather than omitted, so a personal
    // and a company ciphertext of the same document never share an AAD.
    companyId: companyId ?? null,
    module: 'documents',
    categoryModuleKey: categoryKey.moduleKey,
    categoryDocumentKey: categoryKey.documentKey,
    kind: 'file' as const,
    id: fileId || documentId,
  };
}

/**
 * Encrypts a document and files it under its category folder.
 *
 * Creates `Documents/<module_key>/<document_key>/` on first use for that
 * category — this is the call that makes the folder tree appear on a tenant's
 * Drive at all.
 */
export async function storeDocumentFile(
  input: StoreDocumentFileInput
): Promise<StoredDocumentFile> {
  const { tenant, documentId, ownerId, categoryKey, bytes, fileId } = input;

  // New bytes go to the drive this workspace writes to NOW. A replace overwrites
  // the existing file in place only when that file already lives there; a file
  // left on a previous drive is not overwritten (it may be mid-move to this one,
  // and a stale copy of the edit would be worse than a fresh file) — the caller
  // takes the returned id, so the record simply points at the new file.
  const { backend, rootFolderId, connectionId } = await resolveWriteStorage(tenant, input.companyId);
  const requested = input.existingFileId ? parseFileRef(input.existingFileId) : null;
  const existing = requested && requested.connectionId === connectionId ? requested : null;

  try {
    const folderId = await backend.ensureFolderPath(
      rootFolderId,
      documentFolderPath(categoryKey, { companyId: input.companyId })
    );

    const contentHash = crypto.createHash('sha256').update(bytes).digest('hex');
    const { framed, keyVersion } = await sealBuffer(tenant.id, bytes, {
      purpose: 'files',
      aad: fileAad(tenant.id, input.companyId, categoryKey, documentId, fileId),
    });

    const fileName = buildDocumentFileName({
      documentId,
      ownerId,
      ...(fileId ? { fileId } : {}),
    });

    // application/octet-stream, not the real type: Drive should not advertise
    // that this is a PDF when its contents are ciphertext.
    const { id: itemId } = await backend.upload({
      folderId,
      name: fileName,
      mimeType: 'application/octet-stream',
      body: framed,
      existingId: existing?.itemId ?? null,
    });

    // Ownership tagged twice: in the filename, and here where it survives the
    // user renaming the file in their own Drive and stays queryable. (A drive
    // with no such facility skips it; the database pointers are the authority.)
    await backend.setMarker(
      itemId,
      documentAppProperties({
        tenantId: tenant.id,
        documentId,
        ownerId,
        categoryKey,
        companyId: input.companyId,
      })
    );

    return {
      driveFileId: makeFileRef(connectionId, itemId),
      driveFolderId: folderId,
      contentHash,
      encryptedSize: framed.length,
      keyVersion,
    };
  } catch (error) {
    throw toVaultError(
      error,
      `store document ${documentId} (${categoryLabel(categoryKey)})`
    );
  }
}

export interface OpenDocumentFileInput {
  tenant: TenantDriveRow & { id: string };
  /**
   * REQUIRED, `null` meaning personal. MUST match what the file was sealed
   * with — it is part of the AAD, so a personal record opened as a company's
   * (or the reverse) fails to decrypt rather than returning the wrong bytes.
   * Read it straight off `documents.company_id`.
   */
  companyId: string | null;
  documentId: string;
  categoryKey: CategoryKey;
  driveFileId: string;
  /**
   * Which page of the record this is. MUST match the `fileId` the page was
   * sealed with — it is part of the AAD, so passing the wrong one (or omitting
   * it for a page that had one) fails to decrypt rather than returning the
   * wrong bytes. Omit only for single-file records written before pages.
   */
  fileId?: string | null;
}

/** Fetches and decrypts one file of a document. */
export async function openDocumentFile(input: OpenDocumentFileInput): Promise<Buffer> {
  const { tenant, documentId, categoryKey, driveFileId, fileId } = input;
  const ref = parseFileRef(driveFileId);
  const { backend } = await resolveStorageForObject(tenant, ref.connectionId);

  let framed: Buffer;
  try {
    framed = await backend.download(ref.itemId);
  } catch (error) {
    const vaultError = toVaultError(error, `download ${driveFileId}`);
    // A pointer to a file the user trashed is missing, not a transport failure.
    if (vaultError.code === 'VAULT_FILE_MISSING') throw vaultError;
    throw vaultError;
  }

  return await openBuffer(tenant.id, framed, {
    purpose: 'files',
    aad: fileAad(tenant.id, input.companyId, categoryKey, documentId, fileId),
  });
}

/**
 * Trashes a document's Drive file.
 *
 * Trash, not permanent delete — once Drive is the source of truth its 30-day
 * trash is the only undo that exists, since Postgres no longer holds a copy.
 */
export async function trashDocumentFile(
  tenant: TenantDriveRow & { id: string },
  driveFileId: string
): Promise<void> {
  const ref = parseFileRef(driveFileId);
  const { backend } = await resolveStorageForObject(tenant, ref.connectionId);
  try {
    await backend.remove(ref.itemId);
  } catch (error) {
    throw toVaultError(error, `trash ${driveFileId}`);
  }
}

/**
 * Permanently removes every Drive object a deleted record owned.
 *
 * ── WHY PERMANENT, WHERE `trashDocumentFile` IS NOT ────────────────────────
 * Trash is the right answer for a FAILED upload (`discardVaultFile`), where the
 * user never asked for anything to go away and an orphan is our mistake. This
 * is the opposite case: the user deleted the document, and the product rule is
 * that it leaves the tenant's Drive. Trash would keep the ciphertext listed in
 * their own Drive for thirty days and keep billing their Google quota for it.
 *
 * ── ONE RECORD IS N OBJECTS ────────────────────────────────────────────────
 * A scanned PDF is one Drive object PER PAGE, each sealed under its own
 * `fileId` — `documents.file_drive_id` names only the first. Deleting that one
 * would leave every other page behind. The ids come from the record's own
 * `pages` array in the JSON store; see `purgeDeletedDocument`.
 *
 * Sequential, not parallel: Drive rate-limits hard, and `deleteDriveFile`
 * already retries and treats 404/410 — the outcome we wanted — as success. One
 * id failing does not stop the rest; the caller is told which ones survived so
 * it can log them rather than silently leaving orphans nobody knows about.
 */
export async function purgeDocumentFiles(
  tenant: TenantDriveRow & { id: string },
  driveFileIds: ReadonlyArray<string>
): Promise<{ purged: string[]; failed: Array<{ driveFileId: string; error: unknown }> }> {
  const ids = [...new Set(driveFileIds.filter(Boolean))];
  const purged: string[] = [];
  const failed: Array<{ driveFileId: string; error: unknown }> = [];
  if (ids.length === 0) return { purged, failed };

  // One record can own objects on more than one drive (pages written before a
  // switch, an attachment added after it), so each id is resolved to its own
  // drive. A drive that cannot be reached fails ITS ids and leaves the rest.
  const contexts = new Map<string, Awaited<ReturnType<typeof resolveStorageForObject>> | Error>();
  for (const driveFileId of ids) {
    const ref = parseFileRef(driveFileId);
    const key = ref.connectionId ?? '';
    if (!contexts.has(key)) {
      try {
        contexts.set(key, await resolveStorageForObject(tenant, ref.connectionId));
      } catch (error) {
        contexts.set(key, error as Error);
      }
    }
    const ctx = contexts.get(key)!;
    if (ctx instanceof Error) {
      failed.push({ driveFileId, error: toVaultError(ctx, `purge ${driveFileId}`) });
      continue;
    }
    try {
      await ctx.backend.remove(ref.itemId, { permanent: true });
      purged.push(driveFileId);
    } catch (error) {
      failed.push({ driveFileId, error: toVaultError(error, `purge ${driveFileId}`) });
    }
  }
  return { purged, failed };
}
