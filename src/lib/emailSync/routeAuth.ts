import { NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import { requireActivePlan } from '@/lib/planGate';

/**
 * Shared door for the /api/email-sync routes: signed in, not a platform
 * operator (who never touches tenant data), and on a live plan.
 *
 * Authorization is "your own mailbox": every query that follows also filters on
 * `userId` AND `tenantId` taken from this session — never from the request.
 */
export async function authorizeEmailSync(
  req: Request,
): Promise<{ user: NonNullable<Awaited<ReturnType<typeof getUserFromRequest>>> } | { res: Response }> {
  const user = await getUserFromRequest(req);
  if (!user) return { res: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  if (user.role === 'SUPER_ADMIN') return { res: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) };
  const gate = requireActivePlan(user);
  if (gate) return { res: gate };
  return { user };
}
