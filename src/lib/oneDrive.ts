import { getAppBaseUrl } from '@/lib/appUrl';
import { decryptField, encryptField } from '@/lib/fieldCrypto';

/**
 * OneDrive (Microsoft Graph, delegated) as a storage drive.
 *
 * ── SCOPE ──────────────────────────────────────────────────────────────────
 * `Files.ReadWrite`, not `Files.ReadWrite.AppFolder`. The app-folder scope is
 * the closest thing to Google's `drive.file`, but its special folder exists only
 * on personal Microsoft accounts; a work or school OneDrive has no app folder.
 * So the vault lives in a `DocsNX_Data` folder at the drive root, exactly where
 * it lives on Google, and the consent screen asks for the wider scope. The
 * Settings screen says so up front.
 *
 * ── ERRORS ─────────────────────────────────────────────────────────────────
 * Everything throws `OneDriveError` carrying an HTTP `status`, which is the one
 * thing `toVaultError` already reads, so a OneDrive failure becomes the same
 * VaultError (not connected / quota / missing / unavailable) as a Google one
 * without the vault knowing which provider it was. A dead grant uses the
 * message `invalid_grant`, which the shared classifier matches.
 */

const AUTHORITY = 'https://login.microsoftonline.com/common/oauth2/v2.0';
export const GRAPH = 'https://graph.microsoft.com/v1.0';

export const ONEDRIVE_SCOPES = ['offline_access', 'User.Read', 'Files.ReadWrite'];
export const ONEDRIVE_FOLDER_NAME = 'DocsNX_Data';

/** Simple PUT is limited to 4 MB by Graph; anything larger needs a session. */
export const SIMPLE_UPLOAD_MAX = 4 * 1024 * 1024;
/** Must be a multiple of 320 KiB. 32 × 320 KiB = 10 MiB. */
export const UPLOAD_CHUNK = 32 * 320 * 1024;

export class OneDriveError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status: number, code = '') {
    super(message);
    this.name = 'OneDriveError';
    this.status = status;
    this.code = code;
  }
}

/** The grant is gone: revoked, expired, or the password changed. */
export class OneDriveReauthError extends OneDriveError {
  constructor(detail = 'OneDrive access was revoked or has expired') {
    // `invalid_grant` is what googleDrive.isRevokedGrantError matches on.
    super(`invalid_grant: ${detail}`, 401, 'invalid_grant');
    this.name = 'OneDriveReauthError';
  }
}

export function isOneDriveConfigured(): boolean {
  return Boolean(process.env.MICROSOFT_CLIENT_ID && process.env.MICROSOFT_CLIENT_SECRET);
}

export function oneDriveRedirectUri(req?: Request): string {
  return `${getAppBaseUrl(req)}/api/auth/microsoft/callback`;
}

export function oneDriveAuthUrl(req: Request, state: string): string {
  const p = new URLSearchParams({
    client_id: process.env.MICROSOFT_CLIENT_ID || '',
    redirect_uri: oneDriveRedirectUri(req),
    response_type: 'code',
    response_mode: 'query',
    scope: ONEDRIVE_SCOPES.join(' '),
    // A consent screen every time gets a refresh token on a reconnect, and an
    // explicit account choice stops the grant landing on whatever Microsoft
    // account happens to be signed in.
    prompt: 'select_account',
    state,
  });
  return `${AUTHORITY}/authorize?${p}`;
}

/**
 * The link an IT admin opens to approve DocsNX for their whole organization.
 *
 * Organizations that restrict user consent show their staff "Need admin
 * approval" instead of the consent screen. `/organizations` lets any work or
 * school admin sign in to their own directory, so one link serves every
 * customer. Public by nature: it carries only the app's client id.
 */
export const ADMIN_CONSENT_STATE = 'admin_consent';

export function oneDriveAdminConsentUrl(req?: Request): string {
  const p = new URLSearchParams({
    client_id: process.env.MICROSOFT_CLIENT_ID || '',
    redirect_uri: oneDriveRedirectUri(req),
    // The v2.0 endpoint refuses a request without `scope` (AADSTS900144).
    // `.default` approves exactly the permissions listed on the app registration.
    scope: 'https://graph.microsoft.com/.default',
    state: ADMIN_CONSENT_STATE,
  });
  return `https://login.microsoftonline.com/organizations/v2.0/adminconsent?${p}`;
}

/** True when Microsoft's error says an admin has to approve the app. */
export function isAdminApprovalError(error: string | null, description: string | null): boolean {
  if (error === 'consent_required') return true;
  return /AADSTS(90094|65001|65002|900941|90095)\b/.test(description || '');
}

/* ------------------------------------------------------------------ *
 * Tokens
 * ------------------------------------------------------------------ */

export interface OneDriveTokens {
  access_token: string;
  refresh_token: string;
  /** ms since epoch */
  expiry_date: number;
  scope: string;
}

export function serializeOneDriveTokens(tokens: OneDriveTokens): string {
  const sealed = encryptField(JSON.stringify(tokens));
  // Never store a grant in the clear: refuse rather than fall back.
  if (!sealed) throw new Error('Could not encrypt the OneDrive grant for storage.');
  return sealed;
}

export function parseOneDriveTokens(raw: unknown): OneDriveTokens | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(decryptField(raw) || raw);
    return parsed?.refresh_token ? (parsed as OneDriveTokens) : null;
  } catch {
    return null;
  }
}

/** Whether the grant actually carries file access (the consent can be partial). */
export function hasOneDriveFileScope(tokens: { scope?: string } | null | undefined): boolean {
  const scope = String(tokens?.scope ?? '').toLowerCase();
  // No scope recorded = nothing to judge; only an explicit list without it fails.
  if (!scope.trim()) return true;
  return scope.split(/\s+/).some((s) => s === 'files.readwrite' || s.endsWith('/files.readwrite'));
}

async function tokenCall(params: Record<string, string>): Promise<OneDriveTokens> {
  const res = await fetch(`${AUTHORITY}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.MICROSOFT_CLIENT_ID || '',
      client_secret: process.env.MICROSOFT_CLIENT_SECRET || '',
      scope: ONEDRIVE_SCOPES.join(' '),
      ...params,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 400 || res.status === 401) {
    const j = await res.json().catch(() => ({}));
    if (/invalid_grant|interaction_required|consent_required/i.test(String(j?.error))) {
      throw new OneDriveReauthError();
    }
    throw new OneDriveError(`Microsoft token call failed (${j?.error ?? res.status})`, res.status);
  }
  if (!res.ok) throw new OneDriveError(`Microsoft token call failed (${res.status})`, res.status);
  const j = (await res.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
  };
  return {
    access_token: j.access_token,
    refresh_token: j.refresh_token ?? params.refresh_token ?? '',
    expiry_date: Date.now() + (Number(j.expires_in) || 3600) * 1000,
    scope: j.scope ?? '',
  };
}

export async function oneDriveExchangeCode(req: Request, code: string): Promise<OneDriveTokens> {
  return tokenCall({
    code,
    redirect_uri: oneDriveRedirectUri(req),
    grant_type: 'authorization_code',
  });
}

/* ------------------------------------------------------------------ *
 * Session: a stored grant that keeps itself fresh
 * ------------------------------------------------------------------ */

export interface OneDriveSession {
  /** A valid access token, refreshing (and persisting the rotation) if needed. */
  accessToken(force?: boolean): Promise<string>;
}

/**
 * Microsoft ROTATES refresh tokens: every refresh may return a new one and the
 * old one stops working. `persist` therefore has to run on every refresh — the
 * same reason googleDrive's `tokens` handler merges and writes back.
 */
export function createOneDriveSession(
  initial: OneDriveTokens,
  persist: (tokens: OneDriveTokens) => Promise<void>,
): OneDriveSession {
  let tokens = initial;
  let inflight: Promise<OneDriveTokens> | null = null;

  async function refresh(): Promise<OneDriveTokens> {
    // One refresh at a time: two parallel calls would each rotate the token and
    // the loser would be left holding a dead one.
    inflight ??= (async () => {
      const fresh = await tokenCall({ refresh_token: tokens.refresh_token, grant_type: 'refresh_token' });
      tokens = { ...tokens, ...fresh, scope: fresh.scope || tokens.scope };
      try {
        await persist(tokens);
      } catch (error) {
        // Never fail the user's request over caching a token; the in-memory
        // session has it. Worst case the next request refreshes again.
        console.error('Failed to persist refreshed OneDrive tokens:', error);
      }
      return tokens;
    })().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  return {
    async accessToken(force = false) {
      if (!force && tokens.access_token && tokens.expiry_date - Date.now() > 60_000) {
        return tokens.access_token;
      }
      return (await refresh()).access_token;
    },
  };
}

/* ------------------------------------------------------------------ *
 * Graph requests
 * ------------------------------------------------------------------ */

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);

/**
 * fetch against Graph with a bounded retry on 429/5xx (honouring Retry-After)
 * and one forced token refresh on a 401.
 *
 * Returns the Response for any status the caller said it will handle itself
 * (`allow`); everything else non-2xx becomes a `OneDriveError`.
 */
export async function graphFetch(
  session: OneDriveSession,
  pathOrUrl: string,
  init: RequestInit & { allow?: number[] } = {},
): Promise<Response> {
  const { allow = [], ...rest } = init;
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${GRAPH}${pathOrUrl}`;
  let forceRefresh = false;
  let refreshedOnce = false;
  let last: Response | null = null;

  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, {
      ...rest,
      headers: { ...(rest.headers || {}), Authorization: `Bearer ${await session.accessToken(forceRefresh)}` },
      signal: AbortSignal.timeout(60_000),
    });
    forceRefresh = false;
    last = res;

    if (res.ok || allow.includes(res.status)) return res;

    if (res.status === 401) {
      // One forced refresh: the access token may have been revoked early.
      if (refreshedOnce) throw new OneDriveReauthError('Microsoft rejected the stored access');
      refreshedOnce = true;
      forceRefresh = true;
      continue;
    }

    if (RETRY_STATUS.has(res.status) && attempt < 3) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter, 30) * 1000
        : 400 * 2 ** attempt;
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    break;
  }

  const body = await last!.json().catch(() => ({}));
  const code = String(body?.error?.code ?? '');
  // Graph reports a full drive as 507 / insufficientStorage; quotaLimitReached
  // is the same thing on some tenants. 507 is the status isQuotaError reads.
  const status = /insufficientStorage|quotaLimitReached/i.test(code) ? 507 : last!.status;
  throw new OneDriveError(`OneDrive request failed (${status}${code ? `: ${code}` : ''})`, status, code);
}

/** `GET /me` — which Microsoft account the grant landed on. */
export async function fetchOneDriveAccountEmail(session: OneDriveSession): Promise<string | null> {
  try {
    const res = await graphFetch(session, '/me?$select=mail,userPrincipalName');
    const j = await res.json();
    return ((j.mail || j.userPrincipalName) as string | undefined)?.toLowerCase() ?? null;
  } catch {
    // Best-effort, like Google's: a failure here must not void a working grant.
    return null;
  }
}

export interface OneDriveQuota {
  usageBytes: number;
  limitBytes: number;
}

/** `GET /me/drive` quota. `total` is the whole drive; `used` counts everything in it. */
export async function getOneDriveQuota(session: OneDriveSession): Promise<OneDriveQuota | null> {
  try {
    const res = await graphFetch(session, '/me/drive?$select=quota');
    const q = (await res.json())?.quota;
    if (!q || !Number.isFinite(Number(q.total))) return null;
    return { usageBytes: Number(q.used) || 0, limitBytes: Number(q.total) };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * Folders and files
 * ------------------------------------------------------------------ */

/** A name as a Graph path segment. */
function seg(name: string): string {
  return encodeURIComponent(name);
}

const FAIL_ON_CONFLICT = { '@microsoft.graph.conflictBehavior': 'fail' };

async function childFolder(session: OneDriveSession, parentPath: string, parentChildren: string, name: string): Promise<string> {
  const found = await graphFetch(session, `${parentPath}:/${seg(name)}?$select=id,folder`, { allow: [404] });
  if (found.status !== 404) {
    const j = await found.json();
    if (j?.folder) return j.id as string;
    // A FILE with a folder's name: refuse rather than write into nothing.
    throw new OneDriveError(`'${name}' exists in OneDrive and is not a folder`, 409, 'nameAlreadyExists');
  }

  const created = await graphFetch(session, parentChildren, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, folder: {}, ...FAIL_ON_CONFLICT }),
    allow: [409],
  });
  if (created.status === 409) {
    // Someone (a parallel request) created it between our GET and POST.
    const again = await graphFetch(session, `${parentPath}:/${seg(name)}?$select=id`);
    return (await again.json()).id as string;
  }
  return (await created.json()).id as string;
}

/**
 * Resolves the `DocsNX_Data` folder, trusting a cached id only after checking
 * it still exists. Returns the id to cache.
 */
export async function ensureOneDriveRoot(session: OneDriveSession, cachedId?: string | null): Promise<string> {
  if (cachedId) {
    const res = await graphFetch(session, `/me/drive/items/${seg(cachedId)}?$select=id,folder,deleted`, { allow: [404] });
    if (res.status !== 404) {
      const j = await res.json();
      if (j?.id && j.folder && !j.deleted) return j.id as string;
    }
  }
  return childFolder(session, '/me/drive/root', '/me/drive/root/children', ONEDRIVE_FOLDER_NAME);
}

export async function ensureOneDriveFolderPath(
  session: OneDriveSession,
  rootId: string,
  segments: string[],
): Promise<string> {
  let parentId = rootId;
  for (const name of segments) {
    parentId = await childFolder(
      session,
      `/me/drive/items/${seg(parentId)}`,
      `/me/drive/items/${seg(parentId)}/children`,
      name,
    );
  }
  return parentId;
}

async function putChunks(session: OneDriveSession, uploadUrl: string, body: Buffer): Promise<string> {
  const total = body.length;
  for (let start = 0; start < total; start += UPLOAD_CHUNK) {
    const end = Math.min(start + UPLOAD_CHUNK, total) - 1;
    // The upload URL is pre-authorised: sending our bearer token to it is
    // rejected, so this call deliberately bypasses graphFetch.
    const res = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${total}`,
      },
      body: new Uint8Array(body.subarray(start, end + 1)),
      signal: AbortSignal.timeout(120_000),
    });
    if (res.status === 202) continue;
    if (res.ok) return (await res.json()).id as string;
    throw new OneDriveError(`OneDrive upload failed (${res.status})`, res.status);
  }
  throw new OneDriveError('OneDrive upload ended without a file id', 500);
}

export async function uploadOneDriveFile(
  session: OneDriveSession,
  args: { folderId: string; name: string; body: Buffer | string; existingId?: string | null },
): Promise<{ id: string }> {
  const body = typeof args.body === 'string' ? Buffer.from(args.body, 'utf8') : args.body;
  const target = args.existingId
    ? `/me/drive/items/${seg(args.existingId)}`
    : `/me/drive/items/${seg(args.folderId)}:/${seg(args.name)}:`;

  if (body.length <= SIMPLE_UPLOAD_MAX) {
    // Path-addressed create replaces a same-named file, where Google would add a
    // duplicate. Object names carry their own ids, so that only ever hits the
    // category JSON store — where replacing is the intent.
    const query = args.existingId ? '' : '?@microsoft.graph.conflictBehavior=replace';
    const res = await graphFetch(session, `${target}/content${query}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(body),
    });
    return { id: (await res.json()).id as string };
  }

  const sessionRes = await graphFetch(session, `${target}/createUploadSession`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }),
  });
  const { uploadUrl } = await sessionRes.json();
  if (!uploadUrl) throw new OneDriveError('OneDrive did not open an upload session', 502);
  return { id: await putChunks(session, uploadUrl, body) };
}

export async function downloadOneDriveFile(session: OneDriveSession, id: string): Promise<Buffer> {
  // `/content` answers 302 to a short-lived pre-authorised URL; fetch follows it
  // and drops the Authorization header on the cross-origin hop.
  const res = await graphFetch(session, `/me/drive/items/${seg(id)}/content`);
  return Buffer.from(await res.arrayBuffer());
}

export async function deleteOneDriveFile(
  session: OneDriveSession,
  id: string,
  opts: { permanent?: boolean } = {},
): Promise<void> {
  try {
    if (opts.permanent) {
      // permanentDelete skips the recycle bin but is not offered on every
      // account type; where it is refused, fall back to the ordinary delete.
      const res = await graphFetch(session, `/me/drive/items/${seg(id)}/permanentDelete`, {
        method: 'POST',
        allow: [400, 404, 405, 501],
      });
      if (res.ok || res.status === 404) return;
    }
    await graphFetch(session, `/me/drive/items/${seg(id)}`, { method: 'DELETE' });
  } catch (error) {
    // Already gone is the outcome we wanted.
    if (error instanceof OneDriveError && (error.status === 404 || error.status === 410)) return;
    throw error;
  }
}

export async function moveOneDriveFile(
  session: OneDriveSession,
  id: string,
  fromFolderId: string,
  toFolderId: string,
): Promise<void> {
  if (fromFolderId === toFolderId) return;
  await graphFetch(session, `/me/drive/items/${seg(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parentReference: { id: toFolderId } }),
  });
}

/* ------------------------------------------------------------------ *
 * Lookups that never create (erasure)
 *
 * `ensureOneDriveRoot` / `ensureOneDriveFolderPath` create what is missing, which
 * is exactly wrong while erasing: they would make an empty folder in the drive
 * of someone who just asked us to delete, then delete that and report success.
 * ------------------------------------------------------------------ */

/** The `DocsNX_Data` folder, or null if it is not there (or the grant is dead). */
export async function findOneDriveRoot(session: OneDriveSession, cachedId?: string | null): Promise<string | null> {
  try {
    if (cachedId) {
      const res = await graphFetch(session, `/me/drive/items/${seg(cachedId)}?$select=id,folder,deleted`, { allow: [404] });
      if (res.status !== 404) {
        const j = await res.json();
        if (j?.id && j.folder && !j.deleted) return j.id as string;
      }
    }
    const res = await graphFetch(session, `/me/drive/root:/${seg(ONEDRIVE_FOLDER_NAME)}?$select=id,folder`, { allow: [404] });
    if (res.status === 404) return null;
    const j = await res.json();
    return j?.folder ? (j.id as string) : null;
  } catch {
    return null;
  }
}

/**
 * A file directly inside a folder, by name. Graph names are case-insensitive and
 * unique within a folder, so there is at most one; none gives an empty list.
 */
export async function findOneDriveChildByName(
  session: OneDriveSession,
  folderId: string,
  name: string,
): Promise<Array<{ id: string }>> {
  const res = await graphFetch(session, `/me/drive/items/${seg(folderId)}:/${seg(name)}?$select=id,file`, { allow: [404] });
  if (res.status === 404) return [];
  const j = await res.json();
  return j?.id && j?.file ? [{ id: String(j.id) }] : [];
}

export async function findOneDriveFolderPath(
  session: OneDriveSession,
  rootId: string,
  segments: readonly string[],
): Promise<string | null> {
  let parentId = rootId;
  try {
    for (const name of segments) {
      const res = await graphFetch(session, `/me/drive/items/${seg(parentId)}:/${seg(name)}?$select=id,folder`, { allow: [404] });
      if (res.status === 404) return null;
      const j = await res.json();
      if (!j?.folder) return null;
      parentId = j.id as string;
    }
  } catch {
    return null;
  }
  return parentId;
}
