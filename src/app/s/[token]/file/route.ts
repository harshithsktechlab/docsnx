import { documentFiles, openShareLink } from '@/lib/shares/documentShares';

export const dynamic = 'force-dynamic';

const notFound = () => new Response('Not found', { status: 404 });

/** One file of a secure link, always as a download. */
export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  try {
    const { token } = await params;
    const opened = await openShareLink(token);
    if (!opened) return notFound();

    const query = new URL(req.url).searchParams;
    const doc = opened.docs[Number(query.get('doc'))];
    if (!doc) return notFound();
    const file = (await documentFiles(opened.user, doc))[Number(query.get('page')) - 1];
    if (!file) return notFound();

    const bytes = await file.open();
    const ascii = file.name.replace(/[^\x20-\x7e]|["\\]/g, '_');
    return new Response(new Uint8Array(bytes), {
      headers: {
        'Content-Type': file.mimeType,
        'Content-Length': String(bytes.length),
        'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        'Cache-Control': 'private, no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Robots-Tag': 'noindex, nofollow',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    console.error('Downloading from a shared link failed:', error);
    return new Response('Could not download this file.', { status: 500 });
  }
}
