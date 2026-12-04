import { decryptField, encryptField } from '@/lib/fieldCrypto';
import type { ConnectionAuth, EmailProvider } from './types';

/** Refresh tokens live in the database as ciphertext only. */
export function sealRefreshToken(token: string): string {
  const sealed = encryptField(token);
  if (!sealed) throw new Error('Refusing to store an empty refresh token.');
  return sealed;
}

export function authFor(conn: { provider: string; refreshToken: string }): ConnectionAuth {
  const token = decryptField(conn.refreshToken);
  if (!token) throw new Error('Stored refresh token could not be read.');
  return { provider: conn.provider as EmailProvider, refreshToken: token };
}

/** What the browser may know about a connection — never the token. */
export function publicConnection(c: {
  id: string;
  provider: string;
  accountEmail: string;
  status: string;
  companyId: string | null;
  lastSyncAt: Date | null;
  lastError: string | null;
  dailyDigestEnabled: boolean;
  createdAt: Date;
}) {
  return {
    id: c.id,
    provider: c.provider,
    accountEmail: c.accountEmail,
    status: c.status,
    companyId: c.companyId,
    lastSyncAt: c.lastSyncAt,
    needsReconnect: c.status === 'needs_reauth',
    // Why the last check failed, in words safe to show (set by syncConnection).
    lastError: c.status === 'needs_reauth' ? null : c.lastError,
    dailyDigestEnabled: c.dailyDigestEnabled,
    createdAt: c.createdAt,
  };
}
