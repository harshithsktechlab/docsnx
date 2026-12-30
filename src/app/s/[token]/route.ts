import { eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { documentShares } from '@/db/schema';
import { documentFiles, openShareLink } from '@/lib/shares/documentShares';
import { APP_NAME } from '@/lib/brand';

export const dynamic = 'force-dynamic';

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(body: string, status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<title>${esc(APP_NAME)} shared document</title><style>`
    + `body{font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:24px}`
    + `main{max-width:480px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:24px}`
    + `h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:20px 0 8px}p{color:#475569;font-size:14px}`
    + `a{display:block;margin:8px 0;padding:12px 16px;border:1px solid #cbd5e1;border-radius:999px;`
    + `color:#6d28d9;font-weight:600;text-decoration:none;word-break:break-all}`
    + `</style></head><body><main>${body}</main></body></html>`,
    {
      status,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Robots-Tag': 'noindex, nofollow',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      },
    },
  );
}

/** The public page behind a secure link. No sign-in: the token is the key. */
export async function GET(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  try {
    const opened = await openShareLink(token);
    if (!opened) {
      return page('<h1>This link is not available</h1><p>It may have expired or been cancelled. Ask the sender for a new one.</p>', 404);
    }
    const { share, user, docs } = opened;

    let list = '';
    for (const [d, doc] of docs.entries()) {
      const files = await documentFiles(user, doc);
      list += `<h2>${esc(doc.title)}</h2>`
        + files.map((f, i) => `<a href="/s/${token}/file?doc=${d}&amp;page=${i + 1}">Download ${esc(f.name)}</a>`).join('');
    }

    await db.update(documentShares)
      .set({ openCount: sql`${documentShares.openCount} + 1`, lastOpenedAt: new Date() })
      .where(eq(documentShares.id, share.id));

    const until = share.expiresAt!.toLocaleDateString('en-IN', {
      day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata',
    });
    return page(
      `<h1>Shared with you</h1><p>${esc((user as any).name || 'A DocsNX member')} shared this. `
      + `The link works until ${until}.</p>${list}`,
    );
  } catch (error) {
    console.error('Opening a shared link failed:', error);
    return page('<h1>Could not open this link</h1><p>Please try again in a few minutes.</p>', 500);
  }
}
