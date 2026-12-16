import jwt from 'jsonwebtoken';
import { isAllowedAppOrigin } from '@/lib/appUrl';
import { sanitizeReturnTo } from '@/lib/googleDrive';
import { isEmailProvider, type EmailProvider } from './types';

/**
 * Signed `state` for the mailbox connect flow.
 *
 * Its own token type, NOT the Drive flow's: a Drive state replayed into this
 * callback (or the reverse) must fail verification. The session cookie is
 * SameSite=Strict and is withheld on the cross-site redirect back from
 * Google/Microsoft, so identity travels in this short-lived JWT.
 */
const TYP = 'email_sync_oauth_state';

export interface EmailOAuthState {
  tenantId: string;
  userId: string;
  provider: EmailProvider;
  /** Workspace the approved files should upload into; null = personal. */
  companyId: string | null;
  origin?: string;
  /** Page to come back to when it was not Settings (onboarding, billing). */
  returnTo?: string;
}

export function signEmailOAuthState(state: EmailOAuthState): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET environment variable is missing.');
  return jwt.sign({ ...state, typ: TYP }, secret, { expiresIn: '10m' });
}

export function verifyEmailOAuthState(raw: string | null | undefined): EmailOAuthState | null {
  if (!raw) return null;
  const secret = process.env.JWT_SECRET;
  if (!secret) return null;
  try {
    const d = jwt.verify(raw, secret) as Partial<EmailOAuthState> & { typ?: string };
    if (d?.typ !== TYP) return null;
    if (typeof d.tenantId !== 'string' || typeof d.userId !== 'string') return null;
    if (!isEmailProvider(d.provider)) return null;
    return {
      tenantId: d.tenantId,
      userId: d.userId,
      provider: d.provider,
      companyId: typeof d.companyId === 'string' ? d.companyId : null,
      origin: isAllowedAppOrigin(d.origin) ? d.origin : undefined,
      returnTo: typeof d.returnTo === 'string' ? sanitizeReturnTo(d.returnTo) : undefined,
    };
  } catch {
    return null;
  }
}
