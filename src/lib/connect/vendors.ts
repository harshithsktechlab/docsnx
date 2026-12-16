/**
 * The two companies a single approval can cover: one file drive and one mailbox
 * each. Client-safe: no server imports.
 */
export type ConnectVendor = 'google' | 'microsoft';

export const VENDORS = {
  google: {
    name: 'Google',
    drive: 'google_drive',
    driveLabel: 'Google Drive',
    mail: 'gmail',
    mailLabel: 'Gmail',
    /** Where the storage flow alone starts. */
    drivePath: '/api/auth/google',
    /** The query parameter the storage result comes back in. */
    driveParam: 'google',
  },
  microsoft: {
    name: 'Microsoft',
    drive: 'onedrive',
    driveLabel: 'OneDrive',
    mail: 'outlook',
    mailLabel: 'Outlook',
    drivePath: '/api/auth/microsoft',
    driveParam: 'onedrive',
  },
} as const;

export function isConnectVendor(v: unknown): v is ConnectVendor {
  return v === 'google' || v === 'microsoft';
}
