import { Readable } from 'stream';
import {
  type Drive,
  deleteDriveFile,
  downloadDriveFileBuffer,
  ensureFolderPath,
  escapeDriveQueryValue,
  moveDriveFile,
  setDriveAppProperties,
  uploadFileToDriveFolder,
  withDriveRetry,
} from '../googleDrive';
import type { StorageBackend } from './types';

/**
 * Google Drive behind the storage interface.
 *
 * Deliberately a thin wrapper and nothing more: every call is the helper the
 * vault used to call directly, with the same retry wrapping, so moving the vault
 * onto this interface changes no behaviour for a Google tenant.
 */
export function googleBackend(drive: Drive): StorageBackend {
  return {
    provider: 'google_drive',

    ensureFolderPath: (rootId, segments) => ensureFolderPath(drive, rootId, segments),

    async upload({ folderId, name, mimeType, body, existingId }) {
      // googleapis calls `body.pipe()` on anything that is not a string, so a
      // Buffer has to be a stream — and a stream is consumed by one attempt, so
      // it is rebuilt inside the retry rather than reused.
      const { id } = await withDriveRetry(() =>
        uploadFileToDriveFolder(
          drive,
          folderId,
          name,
          mimeType,
          typeof body === 'string' ? body : Readable.from(body),
          existingId ?? undefined,
        ),
      );
      return { id };
    },

    download: (id) => downloadDriveFileBuffer(drive, id),

    async findByName(folderId, name) {
      const { data } = await withDriveRetry(() =>
        drive.files.list({
          q: `'${escapeDriveQueryValue(folderId)}' in parents and name='${escapeDriveQueryValue(name)}' `
            + `and trashed=false`,
          fields: 'files(id)',
          spaces: 'drive',
          pageSize: 10,
        }),
      );
      return (data?.files ?? []).filter((f: any) => f?.id).map((f: any) => ({ id: String(f.id) }));
    },

    remove: (id, opts) => deleteDriveFile(drive, id, opts),

    move: (id, from, to) => moveDriveFile(drive, id, from, to),

    setMarker: (id, props) => setDriveAppProperties(drive, id, props),
  };
}
