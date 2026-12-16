import jwt from 'jsonwebtoken';
import { isAllowedAppOrigin } from '@/lib/appUrl';
import { sanitizeReturnTo } from '@/lib/googleDrive';
import { isConnectVendor, type ConnectVendor } from './vendors';

/**
 * Signed `state` for the one-approval flow (drive and mailbox together).
 *
 * Its own token type, so a state from the drive-only or mail-only flow can never
 * be redeemed for both, and the reverse.
 */
const TYP = 'combined_connect_state';

export interface CombinedState {
  tenantId: string;
  userId: string;
  vendor: ConnectVendor;
  /** null = the Personal workspace. */
  companyId: string | null;
  returnTo: string;
  origin?: string;
}

export function signCombinedState(state: CombinedState): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET environment variable is missing.');
  return jwt.sign({ ...state, typ: TYP }, secret, { expiresIn: '10m' });
}

export function verifyCombinedState(raw: string | null | undefined): CombinedState | null {
  if (!raw) return null;
  const secret = process.env.JWT_SECRET;
  if (!secret) return null;
  try {
    const d = jwt.verify(raw, secret) as Partial<CombinedState> & { typ?: string };
    if (d?.typ !== TYP) return null;
    if (typeof d.tenantId !== 'string' || typeof d.userId !== 'string') return null;
    if (!isConnectVendor(d.vendor)) return null;
    return {
      tenantId: d.tenantId,
      userId: d.userId,
      vendor: d.vendor,
      companyId: typeof d.companyId === 'string' ? d.companyId : null,
      returnTo: sanitizeReturnTo(d.returnTo),
      origin: isAllowedAppOrigin(d.origin) ? d.origin : undefined,
    };
  } catch {
    return null;
  }
}
