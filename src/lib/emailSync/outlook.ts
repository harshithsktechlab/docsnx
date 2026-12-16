import { getAppBaseUrl } from '@/lib/appUrl';
import { providerFetch } from './http';
import { cleanFilename, cleanSubject, isCandidateAttachment, parseSenderEmail } from './rules';
import {
  AttachmentUnavailableError,
  ReauthRequiredError,
  type ConnectionAuth,
  type FoundAttachment,
  type ListResult,
} from './types';

/**
 * Outlook / Microsoft 365 adapter (Microsoft Graph, delegated).
 *
 * `Mail.Read` is the narrowest scope that can fetch an attachment
 * (`Mail.ReadBasic` cannot). As with Gmail, the promise "subject, sender and
 * attachment name only" is kept in code: the message query `$select`s only
 * id/subject/from/receivedDateTime — never `body`, `bodyPreview` — and the
 * attachment query `$select`s name/type/size/isInline — never `contentBytes`.
 */
const GRAPH = 'https://graph.microsoft.com/v1.0';
const AUTHORITY = 'https://login.microsoftonline.com/common/oauth2/v2.0';
export const OUTLOOK_SCOPES = ['offline_access', 'Mail.Read', 'User.Read'];

export const GRAPH_MESSAGE_SELECT = 'id,subject,from,receivedDateTime';
export const GRAPH_ATTACHMENT_SELECT = 'id,name,contentType,size,isInline';
export const MAX_MESSAGES_PER_RUN = 200;
export const CURSOR_OVERLAP_MS = 10 * 60 * 1000;

export function isOutlookConfigured(): boolean {
  return Boolean(process.env.MICROSOFT_CLIENT_ID && process.env.MICROSOFT_CLIENT_SECRET);
}

export function outlookRedirectUri(req?: Request): string {
  return `${getAppBaseUrl(req)}/api/email-sync/callback/outlook`;
}

export function outlookAuthUrl(req: Request, state: string): string {
  const p = new URLSearchParams({
    client_id: process.env.MICROSOFT_CLIENT_ID || '',
    redirect_uri: outlookRedirectUri(req),
    response_type: 'code',
    response_mode: 'query',
    scope: OUTLOOK_SCOPES.join(' '),
    prompt: 'select_account',
    state,
  });
  return `${AUTHORITY}/authorize?${p}`;
}

async function tokenCall(params: Record<string, string>) {
  const res = await fetch(`${AUTHORITY}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.MICROSOFT_CLIENT_ID || '',
      client_secret: process.env.MICROSOFT_CLIENT_SECRET || '',
      scope: OUTLOOK_SCOPES.join(' '),
      ...params,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 400 || res.status === 401) {
    const j = await res.json().catch(() => ({}));
    // invalid_grant / interaction_required: the grant is gone.
    if (/invalid_grant|interaction_required|consent_required/i.test(String(j?.error))) {
      throw new ReauthRequiredError();
    }
    throw new Error(`Microsoft token call failed (${res.status}: ${j?.error ?? 'unknown'})`);
  }
  if (!res.ok) throw new Error(`Microsoft token call failed (${res.status})`);
  return res.json() as Promise<{ access_token: string; refresh_token?: string; scope?: string }>;
}

export async function outlookExchangeCode(req: Request, code: string) {
  const j = await tokenCall({
    code,
    redirect_uri: outlookRedirectUri(req),
    grant_type: 'authorization_code',
  });
  return { refreshToken: j.refresh_token ?? null, accessToken: j.access_token, scope: j.scope ?? '' };
}

export function outlookHasReadScope(scope: string): boolean {
  return scope.toLowerCase().split(/\s+/).some((s) => s === 'mail.read' || s.endsWith('/mail.read'));
}

/** Microsoft rotates refresh tokens: the new one must replace the stored one. */
async function refresh(refreshToken: string) {
  const j = await tokenCall({ refresh_token: refreshToken, grant_type: 'refresh_token' });
  return { accessToken: j.access_token, rotated: j.refresh_token && j.refresh_token !== refreshToken ? j.refresh_token : undefined };
}

export async function outlookAccountEmail(accessToken: string): Promise<string | null> {
  const res = await providerFetch(`${GRAPH}/me?$select=mail,userPrincipalName`, { accessToken });
  const j = await res.json();
  return ((j.mail || j.userPrincipalName) as string | undefined)?.toLowerCase() ?? null;
}

interface GraphMessage {
  id: string;
  subject?: string | null;
  from?: { emailAddress?: { address?: string } };
  receivedDateTime: string;
}
interface GraphAttachment {
  '@odata.type'?: string;
  id: string;
  name?: string;
  contentType?: string;
  size?: number;
  isInline?: boolean;
}

/** Pure: the attachments of one message worth listing. */
export function attachmentsFromGraph(msg: GraphMessage, atts: GraphAttachment[]): FoundAttachment[] {
  const subject = cleanSubject(msg.subject);
  const sender = parseSenderEmail(msg.from?.emailAddress?.address);
  const receivedAt = new Date(msg.receivedDateTime);
  const out: FoundAttachment[] = [];
  for (const a of atts) {
    // Only real files. itemAttachment (an attached email) and referenceAttachment
    // (a cloud link) have no bytes to download here.
    if (a['@odata.type'] && a['@odata.type'] !== '#microsoft.graph.fileAttachment') continue;
    const filename = cleanFilename(a.name || '');
    if (!filename) continue;
    if (!isCandidateAttachment({ filename, mime: a.contentType, sizeBytes: a.size ?? null, inline: a.isInline })) continue;
    out.push({
      providerMessageId: msg.id,
      providerAttachmentId: a.id,
      senderEmail: sender,
      subject,
      filename,
      mime: a.contentType ?? null,
      sizeBytes: a.size ?? null,
      receivedAt,
    });
  }
  return out;
}

export async function listOutlook(auth: ConnectionAuth, since: Date): Promise<ListResult> {
  const { accessToken, rotated } = await refresh(auth.refreshToken);
  const from = new Date(since.getTime() - CURSOR_OVERLAP_MS).toISOString();
  // Graph rejects the query (400 InefficientFilter) unless the $orderby property
  // comes first in $filter.
  const filter = `receivedDateTime ge ${from} and hasAttachments eq true`;
  let url: string | undefined =
    `${GRAPH}/me/messages?$filter=${encodeURIComponent(filter)}` +
    `&$orderby=${encodeURIComponent('receivedDateTime asc')}` +
    `&$select=${GRAPH_MESSAGE_SELECT}&$top=50`;

  const messages: GraphMessage[] = [];
  let truncated = false;
  while (url) {
    const j: { value: GraphMessage[]; '@odata.nextLink'?: string } = await (await providerFetch(url, { accessToken })).json();
    messages.push(...j.value);
    if (messages.length >= MAX_MESSAGES_PER_RUN) {
      truncated = Boolean(j['@odata.nextLink']) || messages.length > MAX_MESSAGES_PER_RUN;
      messages.length = Math.min(messages.length, MAX_MESSAGES_PER_RUN);
      break;
    }
    url = j['@odata.nextLink'];
  }

  const found: FoundAttachment[] = [];
  let newestSeen = null as Date | null;
  for (let i = 0; i < messages.length; i += 5) {
    await Promise.all(messages.slice(i, i + 5).map(async (m) => {
      const res = await providerFetch(
        `${GRAPH}/me/messages/${encodeURIComponent(m.id)}/attachments?$select=${GRAPH_ATTACHMENT_SELECT}`,
        { accessToken, gone: 'attachment' },
      ).catch((e) => {
        if (e instanceof AttachmentUnavailableError) return null; // deleted mid-run
        throw e;
      });
      const at = new Date(m.receivedDateTime);
      if (!newestSeen || at > newestSeen) newestSeen = at;
      if (!res) return;
      found.push(...attachmentsFromGraph(m, (await res.json()).value ?? []));
    }));
  }
  return { found, newestSeen, truncated, rotatedRefreshToken: rotated };
}

export async function downloadOutlook(
  auth: ConnectionAuth,
  messageId: string,
  attachmentId: string,
): Promise<{ bytes: Buffer; rotatedRefreshToken?: string }> {
  const { accessToken, rotated } = await refresh(auth.refreshToken);
  const res = await providerFetch(
    `${GRAPH}/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}/$value`,
    { accessToken, gone: 'attachment' },
  );
  return { bytes: Buffer.from(await res.arrayBuffer()), rotatedRefreshToken: rotated };
}
