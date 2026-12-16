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
 * Gmail adapter.
 *
 * `gmail.readonly` is the narrowest scope that can download an attachment —
 * `gmail.metadata` cannot. The scope is therefore wider than what we do, and the
 * promise "subject, sender and attachment name only" is kept in CODE: every
 * message read goes through GMAIL_MESSAGE_FIELDS, a partial-response mask that
 * makes Google omit `body.data` (the text) from the reply altogether. We never
 * receive the body, so there is nothing to leak. tests/emailSyncGmailFields
 * pins this mask.
 */
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
export const GMAIL_SCOPES = ['https://www.googleapis.com/auth/gmail.readonly'];

/** Most messages examined in one run; the rest continue on the next. */
export const MAX_MESSAGES_PER_RUN = 200;
const MAX_LIST_IDS = 600;
/** Re-read this far back so a message that landed mid-run is never missed. */
export const CURSOR_OVERLAP_MS = 10 * 60 * 1000;

export function isGmailConfigured(): boolean {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

export function gmailRedirectUri(req?: Request): string {
  return `${getAppBaseUrl(req)}/api/email-sync/callback/gmail`;
}

export function gmailAuthUrl(req: Request, state: string): string {
  const p = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID || '',
    redirect_uri: gmailRedirectUri(req),
    response_type: 'code',
    scope: GMAIL_SCOPES.join(' '),
    access_type: 'offline',
    // `consent` is what returns a refresh token on a reconnect.
    prompt: 'consent select_account',
    state,
    // Deliberately no include_granted_scopes — see the Drive flow for why.
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}

export async function gmailExchangeCode(
  req: Request,
  code: string,
): Promise<{ refreshToken: string | null; accessToken: string; scope: string }> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID || '',
      client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
      redirect_uri: gmailRedirectUri(req),
      grant_type: 'authorization_code',
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Google token exchange failed (${res.status})`);
  const j = await res.json();
  return { refreshToken: j.refresh_token ?? null, accessToken: j.access_token, scope: String(j.scope || '') };
}

export function gmailHasReadScope(scope: string): boolean {
  return scope.split(/\s+/).includes(GMAIL_SCOPES[0]);
}

async function accessTokenFor(refreshToken: string): Promise<string> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: refreshToken,
      client_id: process.env.GOOGLE_CLIENT_ID || '',
      client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
      grant_type: 'refresh_token',
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 400 || res.status === 401) throw new ReauthRequiredError();
  if (!res.ok) throw new Error(`Google token refresh failed (${res.status})`);
  return (await res.json()).access_token as string;
}

/** Which mailbox consented — shown to the user so a wrong account is visible. */
export async function gmailAccountEmail(accessToken: string): Promise<string | null> {
  const res = await providerFetch(`${API}/profile?fields=emailAddress`, { accessToken });
  return ((await res.json()).emailAddress as string | undefined)?.toLowerCase() ?? null;
}

/**
 * The partial-response mask for one message. Headers (for Subject/From) and the
 * attachment-bearing parts' name/type/size/ids — and NO `body.data`, no
 * `snippet`. Built to five levels of multipart nesting, which covers
 * mixed → related → alternative → attachment with room to spare.
 */
function partMask(depth: number): string {
  const leaf = 'partId,filename,mimeType,headers,body(attachmentId,size)';
  return depth <= 0 ? leaf : `${leaf},parts(${partMask(depth - 1)})`;
}
export const GMAIL_MESSAGE_FIELDS = `id,internalDate,payload(${partMask(5)})`;
export const GMAIL_LIST_FIELDS = 'messages(id),nextPageToken';

interface GmailPart {
  partId?: string;
  filename?: string;
  mimeType?: string;
  headers?: { name: string; value: string }[];
  body?: { attachmentId?: string; size?: number };
  parts?: GmailPart[];
}

function header(headers: GmailPart['headers'], name: string): string | null {
  const h = headers?.find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h?.value ?? null;
}

function* walk(part: GmailPart | undefined): Generator<GmailPart> {
  if (!part) return;
  yield part;
  for (const p of part.parts ?? []) yield* walk(p);
}

/** Pure: turn one fetched message into the attachments worth listing. */
export function attachmentsFromMessage(msg: {
  id: string;
  internalDate?: string;
  payload?: GmailPart;
}): FoundAttachment[] {
  const root = msg.payload;
  if (!root) return [];
  const subject = cleanSubject(header(root.headers, 'Subject'));
  const sender = parseSenderEmail(header(root.headers, 'From'));
  const receivedAt = new Date(Number(msg.internalDate) || Date.now());
  const out: FoundAttachment[] = [];
  for (const part of walk(root)) {
    const filename = cleanFilename(part.filename || '');
    if (!filename || !part.body?.attachmentId || !part.partId && part !== root) continue;
    const disposition = header(part.headers, 'Content-Disposition') || '';
    const inline = /^\s*inline/i.test(disposition) || Boolean(header(part.headers, 'Content-ID'));
    if (!isCandidateAttachment({ filename, mime: part.mimeType, sizeBytes: part.body.size ?? null, inline })) continue;
    out.push({
      providerMessageId: msg.id,
      providerAttachmentId: part.partId || '0',
      senderEmail: sender,
      subject,
      filename,
      mime: part.mimeType ?? null,
      sizeBytes: part.body.size ?? null,
      receivedAt,
    });
  }
  return out;
}

async function getMessage(accessToken: string, id: string) {
  const res = await providerFetch(
    `${API}/messages/${encodeURIComponent(id)}?format=full&fields=${encodeURIComponent(GMAIL_MESSAGE_FIELDS)}`,
    { accessToken, gone: 'attachment' },
  );
  return res.json();
}

export async function listGmail(auth: ConnectionAuth, since: Date): Promise<ListResult> {
  const accessToken = await accessTokenFor(auth.refreshToken);
  const afterSec = Math.floor((since.getTime() - CURSOR_OVERLAP_MS) / 1000);
  const q = `has:attachment after:${afterSec}`;

  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const url = `${API}/messages?q=${encodeURIComponent(q)}&maxResults=100&fields=${encodeURIComponent(GMAIL_LIST_FIELDS)}${pageToken ? `&pageToken=${pageToken}` : ''}`;
    const res = await providerFetch(url, { accessToken });
    // With a `fields` mask, "no matching mail" is a 204 with an empty body.
    const j = res.status === 204 ? {} as { messages?: { id: string }[]; nextPageToken?: string } : await res.json();
    for (const m of j.messages ?? []) ids.push(m.id);
    pageToken = j.nextPageToken;
  } while (pageToken && ids.length < MAX_LIST_IDS);

  // The list is newest-first; work oldest-first so a capped run advances the
  // cursor over a contiguous prefix instead of skipping the middle.
  ids.reverse();
  const batch = ids.slice(0, MAX_MESSAGES_PER_RUN);
  const truncated = ids.length > batch.length || Boolean(pageToken);

  const found: FoundAttachment[] = [];
  let newestSeen = null as Date | null;
  for (let i = 0; i < batch.length; i += 5) {
    const msgs = await Promise.all(
      batch.slice(i, i + 5).map((id) => getMessage(accessToken, id).catch((e) => {
        if (e instanceof AttachmentUnavailableError) return null; // deleted mid-run
        throw e;
      })),
    );
    for (const m of msgs) {
      if (!m) continue;
      const at = new Date(Number(m.internalDate) || 0);
      if (!newestSeen || at > newestSeen) newestSeen = at;
      found.push(...attachmentsFromMessage(m));
    }
  }
  return { found, newestSeen, truncated };
}

/** Fetches the bytes — called only after the user approved this attachment. */
export async function downloadGmail(
  auth: ConnectionAuth,
  messageId: string,
  partId: string,
): Promise<Buffer> {
  const accessToken = await accessTokenFor(auth.refreshToken);
  // Re-read the structure for a FRESH attachmentId: Gmail does not promise the
  // one seen at sync time is still valid. `partId` is the stable handle.
  const msg = await getMessage(accessToken, messageId);
  let attachmentId: string | undefined;
  for (const p of walk(msg.payload)) {
    if ((p.partId || '0') === partId && p.body?.attachmentId) attachmentId = p.body.attachmentId;
  }
  if (!attachmentId) throw new AttachmentUnavailableError();
  const res = await providerFetch(
    `${API}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}?fields=data`,
    { accessToken, gone: 'attachment' },
  );
  const { data } = await res.json();
  if (!data) throw new AttachmentUnavailableError();
  return Buffer.from(String(data).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}
