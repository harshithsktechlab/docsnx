/**
 * POST /api/documents/preview — show a picked file BEFORE it is saved.
 *
 * Only for what the browser cannot draw by itself: Word, Excel, HEIC, TIFF,
 * and a PDF on a phone. It runs the same converter a saved record's preview
 * uses (`renderForPreview`) and returns the result.
 *
 * It WRITES NOTHING: no record, no Drive upload, no audit row. The converter's
 * scratch files are removed before the response is sent.
 *
 * Multipart body: `file`, optional `page` (1-based) and `asImage=1` for a
 * client with no PDF viewer.
 */
import { NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import { requireActivePlan } from '@/lib/planGate';
import { filePreviewRateLimiter } from '@/lib/rateLimit';
import { renderForPreview, type PreviewFailure } from '@/lib/records/previewRender';
import { refreshUploadLimit } from '@/lib/records/uploadLimitLoader';
import { MAX_UPLOAD_BYTES } from '@/lib/records/uploadTypes';
import { serverError } from '@/lib/routeError';

export const dynamic = 'force-dynamic';

/**
 * Not `previewFailureMessage`: that one says "Download it to open it", and a
 * file that has not been saved is already on the member's own device.
 */
const FAILURE_MESSAGES: Record<PreviewFailure, string> = {
  too_large: 'This file is too large to preview. You can still save it.',
  tooling: 'This file type cannot be previewed here. You can still save it.',
  failed: 'This file could not be previewed. It may be password-protected or damaged.',
  unsupported: 'Preview is not available for this file type. You can still save it.',
};

export async function POST(req: Request) {
  try {
    const user = await getUserFromRequest(req);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    // Tenant data: the platform role does not read inside tenants.
    if (user.role === 'SUPER_ADMIN') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const gate = requireActivePlan(user);
    if (gate) return gate;

    // A conversion is a subprocess the whole server waits on.
    if (!filePreviewRateLimiter.check(user.id).success) {
      return NextResponse.json(
        { error: 'Too many previews. Wait a minute and try again.' },
        { status: 429 },
      );
    }

    const form = await req.formData().catch(() => null);
    const file = form?.get('file');
    if (!form || !(file instanceof File)) {
      return NextResponse.json({ error: 'No file was sent.' }, { status: 400 });
    }

    await refreshUploadLimit();
    if (file.size > MAX_UPLOAD_BYTES) {
      return NextResponse.json({ error: FAILURE_MESSAGES.too_large }, { status: 413 });
    }

    const result = renderForPreview(
      Buffer.from(await file.arrayBuffer()),
      file.type,
      file.name,
      { asImage: form.get('asImage') === '1', page: Number(form.get('page') || '1') },
    );
    if (!result.ok) {
      return NextResponse.json({ error: FAILURE_MESSAGES[result.reason] }, { status: 415 });
    }

    const headers: Record<string, string> = {
      'Content-Type': result.mimeType,
      'Content-Length': String(result.bytes.length),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    };
    if (result.pageCount) headers['X-Preview-Page-Count'] = String(result.pageCount);
    return new NextResponse(new Uint8Array(result.bytes), { headers });
  } catch (err) {
    return serverError(err, 'previewing this file');
  }
}
