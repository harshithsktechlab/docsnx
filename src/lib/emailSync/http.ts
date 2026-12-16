import { AttachmentUnavailableError, ReauthRequiredError } from './types';

/**
 * fetch with the two behaviours every mail-provider call needs: a bounded retry
 * on 429/5xx (honouring Retry-After), and a mapping of "the grant is dead" and
 * "that thing is gone" onto typed errors the sync can act on.
 */
export async function providerFetch(
  url: string,
  init: RequestInit & { accessToken: string; gone?: 'attachment' },
): Promise<Response> {
  const { accessToken, gone, ...rest } = init;
  let lastStatus = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, {
      ...rest,
      headers: { ...(rest.headers || {}), Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(30_000),
    });
    lastStatus = res.status;
    if (res.ok) return res;
    if (res.status === 401) throw new ReauthRequiredError();
    if (res.status === 403) {
      const text = await res.clone().text().catch(() => '');
      // The API itself is switched off for the project: nothing the person can
      // fix by reconnecting, so it must not be reported as "needs reconnecting"
      // (which would send them round the consent flow forever). Surface it as a
      // plain failure so `last_error` says what is actually wrong.
      if (/accessNotConfigured|has not been used in project|is disabled|SERVICE_DISABLED/i.test(text)) {
        throw new Error('The mail API is not enabled for this app. An administrator must enable the Gmail API in the Google Cloud project.');
      }
      // Plain rate limiting is retried below; anything else 403 is a lost or
      // insufficient grant.
      if (!/rateLimit|quota/i.test(text)) throw new ReauthRequiredError();
    }
    if (res.status === 404 || res.status === 410) {
      if (gone === 'attachment') throw new AttachmentUnavailableError();
    }
    if (res.status === 429 || res.status >= 500 || res.status === 403) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter, 30) * 1000
        : 500 * 2 ** attempt;
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    break;
  }
  throw new Error(`Mail provider request failed (${lastStatus})`);
}
