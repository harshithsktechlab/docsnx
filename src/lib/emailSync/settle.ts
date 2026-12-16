import { and, eq, inArray } from 'drizzle-orm';
import { withTenant } from '@/lib/db';
import { emailCandidates } from '@/db/schema';

/**
 * Moves a person's own candidates to a settled status. Scoped by user AND
 * tenant from the session, and `pending|failed` only, so a replayed request
 * cannot resurrect or rewrite a row that is already settled.
 */
export async function settleCandidates(
  user: { id: string; tenantId: string },
  ids: string[],
  status: 'dismissed' | 'imported' | 'failed',
  note?: string,
): Promise<number> {
  if (!ids.length) return 0;
  const rows = await withTenant(user.tenantId, (tx) =>
    tx.update(emailCandidates)
      .set({ status, ...(note ? { note } : {}), updatedAt: new Date() })
      .where(and(
        inArray(emailCandidates.id, ids),
        eq(emailCandidates.userId, user.id),
        eq(emailCandidates.tenantId, user.tenantId),
        inArray(emailCandidates.status, ['pending', 'failed']),
      ))
      .returning({ id: emailCandidates.id }));
  return rows.length;
}
