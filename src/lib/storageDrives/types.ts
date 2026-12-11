/**
 * The seam between the vault and a cloud drive.
 *
 * The vault only ever needs seven things from a drive, so that is all a backend
 * has to do. Encryption, naming, AAD and pointer rows all live ABOVE this
 * interface and never learn which provider is underneath — the drive holds
 * ciphertext and an opaque filename either way.
 */

export const STORAGE_PROVIDERS = ['google_drive', 'onedrive'] as const;
export type StorageProvider = (typeof STORAGE_PROVIDERS)[number];

export function isStorageProvider(value: unknown): value is StorageProvider {
  return typeof value === 'string' && (STORAGE_PROVIDERS as readonly string[]).includes(value);
}

export const STORAGE_PROVIDER_LABEL: Record<StorageProvider, string> = {
  google_drive: 'Google Drive',
  onedrive: 'OneDrive',
};

export interface UploadArgs {
  folderId: string;
  name: string;
  mimeType: string;
  /** A string is sent as-is (JSON stores); a Buffer is binary (sealed files). */
  body: Buffer | string;
  /** Overwrite this file in place instead of creating another. */
  existingId?: string | null;
}

export interface StorageBackend {
  readonly provider: StorageProvider;
  /** Walks, creating as needed, a chain of folders under `rootId`. */
  ensureFolderPath(rootId: string, segments: string[]): Promise<string>;
  upload(args: UploadArgs): Promise<{ id: string }>;
  download(id: string): Promise<Buffer>;
  /**
   * Files in `folderId` with exactly this name (live ones, never the bin). Used
   * to recognise a copy left behind by an earlier move so it can be reused
   * instead of uploaded again. Optional: without it every copy is uploaded.
   */
  findByName?(folderId: string, name: string): Promise<Array<{ id: string }>>;
  /**
   * Trashes by default; `permanent` removes outright. Already-gone is success.
   */
  remove(id: string, opts?: { permanent?: boolean }): Promise<void>;
  /** Re-parents a file, and takes it out of the bin if it was there. */
  move(id: string, fromFolderId: string, toFolderId: string): Promise<void>;
  /**
   * Ownership tags that survive a rename. Best-effort: a provider with no such
   * facility does nothing, and nothing depends on it (the database pointers are
   * the source of truth).
   */
  setMarker(id: string, props: Record<string, string>): Promise<void>;
}

/** A resolved drive for one workspace, ready to use. */
export interface StorageContext {
  backend: StorageBackend;
  /** The `DocsNX_Data` folder on that drive. */
  rootFolderId: string;
  /**
   * `storage_connections.id`, or null for the tenant's own Google grant. This is
   * what gets stamped on every object written through the context.
   */
  connectionId: string | null;
  provider: StorageProvider;
}
