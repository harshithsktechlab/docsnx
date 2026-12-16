import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authorizeEmailSync } from '@/lib/emailSync/routeAuth';
import { settleCandidates } from '@/lib/emailSync/settle';
import { serverError } from '@/lib/routeError';

export const dynamic = 'force-dynamic';

const schema = z.object({ ids: z.array(z.string().uuid()).min(1).max(500) });

/** Marks the caller's own listed attachments as dismissed. */
export async function POST(req: Request) {
  const a = await authorizeEmailSync(req);
  if ('res' in a) return a.res;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  try {
    const updated = await settleCandidates(a.user, parsed.data.ids, 'dismissed');
    return NextResponse.json({ updated });
  } catch (e) {
    return serverError(e, 'updating mail attachments');
  }
}
