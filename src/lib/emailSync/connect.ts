import { withTenant } from '@/lib/db';
import { writeAudit, ACTIONS, auditSentence } from '@/lib/audit';
import { gmailAccountEmail } from './gmail';
import { outlookAccountEmail } from './outlook';
import { sealRefreshToken } from './connections';
import { saveConnectedMailbox } from './shares';
import { syncConnection } from './sync';
import type { EmailProvider } from './types';

/** First sync reads this far back, so the first list is not empty. */
const FIRST_SYNC_LOOKBACK_DAYS = 7;

/**
 * Stores a mailbox that has just been consented to and reads it once. Shared by
 * the mail-only and the one-approval callbacks.
 */
export async function connectMailbox(args: {
  req: Request;
  user: { id: string; tenantId: string };
  provider: EmailProvider;
  companyId: string | null;
  refreshToken: string;
  accessToken: string;
}): Promise<'connected' | 'shared' | 'error'> {
  const { req, user, provider, companyId } = args;
  const accountEmail = provider === 'gmail'
    ? await gmailAccountEmail(args.accessToken)
    : await outlookAccountEmail(args.accessToken);
  if (!accountEmail) return 'error';

  const sealed = sealRefreshToken(args.refreshToken);
  const { row: conn, addedHere } = await withTenant(user.tenantId, async (tx) => {
    const saved = await saveConnectedMailbox(tx, {
      tenantId: user.tenantId,
      userId: user.id,
      provider,
      accountEmail,
      refreshToken: sealed,
      cursorAt: new Date(Date.now() - FIRST_SYNC_LOOKBACK_DAYS * 86_400_000),
    }, companyId);

    await writeAudit({
      tenantId: user.tenantId,
      userId: user.id,
      action: ACTIONS.email_sync.connect,
      // The address names the mailbox; never log a token.
      details: auditSentence('connect', { kind: 'Email sync', name: `${accountEmail} (${provider})` }),
      req,
      entityType: 'email_connections',
      entityId: saved.row.id,
    }, tx);
    return saved;
  });

  // First look right away, so the person lands on a list rather than a promise.
  // Best-effort: the hourly job is the safety net.
  await syncConnection(conn).catch(() => undefined);
  return addedHere ? 'shared' : 'connected';
}
