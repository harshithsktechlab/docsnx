import {
  type OneDriveSession,
  deleteOneDriveFile,
  downloadOneDriveFile,
  ensureOneDriveFolderPath,
  findOneDriveChildByName,
  moveOneDriveFile,
  uploadOneDriveFile,
} from '../oneDrive';
import type { StorageBackend } from './types';

/**
 * OneDrive behind the storage interface.
 *
 * No `setMarker`: Graph has no private per-file properties. The marker only ever
 * served a sweep for orphaned objects that nothing in the codebase runs, and the
 * database pointers remain the source of truth, so it is a no-op here.
 */
export function oneDriveBackend(session: OneDriveSession): StorageBackend {
  return {
    provider: 'onedrive',
    ensureFolderPath: (rootId, segments) => ensureOneDriveFolderPath(session, rootId, segments),
    upload: ({ folderId, name, body, existingId }) =>
      uploadOneDriveFile(session, { folderId, name, body, existingId }),
    download: (id) => downloadOneDriveFile(session, id),
    findByName: (folderId, name) => findOneDriveChildByName(session, folderId, name),
    remove: (id, opts) => deleteOneDriveFile(session, id, opts),
    move: (id, from, to) => moveOneDriveFile(session, id, from, to),
    async setMarker() {
      /* see above */
    },
  };
}
