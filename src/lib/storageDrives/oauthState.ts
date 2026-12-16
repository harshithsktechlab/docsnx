import jwt from 'jsonwebtoken';
import { isAllowedAppOrigin } from '../appUrl';
import { sanitizeReturnTo } from '../googleDrive';
import { type StorageProvider, isStorageProvider } from './types';

/**
 * The signed `state` for connecting an EXTRA storage drive: OneDrive, or any
 * drive for one company.
 *
 * The original Personal-Google flow keeps its own state (`signOAuthState` in
 * googleDrive.ts) untouched. This one carries what that cannot — which provider,
 * which workspace, and whether the new drive should become the one new files go
 * to — and has its own `typ`, so a state minted for one flow can never be
 * redeemed at the other's callback, and neither can a 7-day session cookie
 * (signed with the same secret) pass for one.
 */
const TYP = 'storage_oauth_state';

export interface StorageOAuthState {
  tenantId: string;
  userId: string;
  returnTo: string;
  /** Where the admin started, so the callback can send them back to that host. */
  origin?: string;
  provider: StorageProvider;
  /** null = the Personal workspace. */
  companyId: string | null;
  /**
   * Make this drive the one the workspace writes to. False for "reconnect the
   * drive my older files are on", which must not silently redirect new files.
   */
  activate: boolean;
  /**
   * "Switch account": the new sign-in REPLACES the workspace's current account
   * for this provider, and its files are moved across. Without it a connect over
   * an existing one only refreshes that sign-in.
   */
  replace: boolean;
}

export function signStorageOAuthState(state: StorageOAuthState): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET environment variable is missing.');
  return jwt.sign({ ...state, typ: TYP }, secret, { expiresIn: '10m' });
}

export function verifyStorageOAuthState(raw: string | null | undefined): StorageOAuthState | null {
  if (!raw) return null;
  const secret = process.env.JWT_SECRET;
  if (!secret) return null;
  try {
    const d = jwt.verify(raw, secret) as Partial<StorageOAuthState> & { typ?: string };
    if (d?.typ !== TYP) return null;
    if (typeof d.tenantId !== 'string' || typeof d.userId !== 'string') return null;
    if (!isStorageProvider(d.provider)) return null;
    return {
      tenantId: d.tenantId,
      userId: d.userId,
      returnTo: sanitizeReturnTo(d.returnTo),
      // Re-checked on the way out: our signature does not make a header-derived
      // origin trustworthy.
      origin: isAllowedAppOrigin(d.origin) ? d.origin : undefined,
      provider: d.provider,
      companyId: typeof d.companyId === 'string' ? d.companyId : null,
      activate: d.activate !== false,
      replace: d.replace === true,
    };
  } catch {
    return null;
  }
}
