import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * OneDrive over Microsoft Graph.
 *
 * `fetch` is stubbed, so what is asserted is the REQUEST each operation makes —
 * the path, the verb, where the bytes go — and how Graph's failures are folded
 * into the shapes the vault already classifies (status codes, `invalid_grant`).
 */

type Call = { url: string; method: string; headers: Record<string, string>; body: any };
let calls: Call[] = [];
let responder: (call: Call) => Response | Promise<Response>;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

beforeEach(() => {
  calls = [];
  process.env.MICROSOFT_CLIENT_ID = 'cid';
  process.env.MICROSOFT_CLIENT_SECRET = 'secret';
  vi.stubGlobal('fetch', vi.fn(async (url: any, init: any = {}) => {
    const call: Call = {
      url: String(url),
      method: init.method ?? 'GET',
      headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)])),
      body: init.body,
    };
    calls.push(call);
    return responder(call);
  }));
});
afterEach(() => vi.unstubAllGlobals());

const {
  createOneDriveSession, uploadOneDriveFile, downloadOneDriveFile, deleteOneDriveFile, moveOneDriveFile,
  ensureOneDriveFolderPath, findOneDriveChildByName, ensureOneDriveRoot, findOneDriveRoot, getOneDriveQuota, hasOneDriveFileScope,
  parseOneDriveTokens, serializeOneDriveTokens, OneDriveError, OneDriveReauthError, SIMPLE_UPLOAD_MAX, UPLOAD_CHUNK, oneDriveAuthUrl,
} = await import('@/lib/oneDrive');
const { isRevokedGrantError, isQuotaError } = await import('@/lib/googleDrive');

const fresh = () => ({ access_token: 'at', refresh_token: 'rt', expiry_date: Date.now() + 3_600_000, scope: 'Files.ReadWrite User.Read' });
const session = () => createOneDriveSession(fresh(), async () => {});

describe('tokens', () => {
  it('round-trips through the sealed form and never stores plaintext', () => {
    const sealed = serializeOneDriveTokens(fresh());
    expect(sealed).not.toContain('rt');
    expect(parseOneDriveTokens(sealed)?.refresh_token).toBe('rt');
  });

  it('judges consent by the granted scope, and trusts a grant that lists none', () => {
    expect(hasOneDriveFileScope({ scope: 'User.Read Files.ReadWrite offline_access' })).toBe(true);
    expect(hasOneDriveFileScope({ scope: 'User.Read' })).toBe(false);
    expect(hasOneDriveFileScope({ scope: '' })).toBe(true);
  });

  it('asks for file access and offline access, and only those plus sign-in', () => {
    const url = new URL(oneDriveAuthUrl(new Request('https://dev.docsnx.com/x'), 'STATE'));
    expect(url.searchParams.get('scope')!.split(' ').sort()).toEqual(['Files.ReadWrite', 'User.Read', 'offline_access']);
    expect(url.searchParams.get('state')).toBe('STATE');
    expect(url.searchParams.get('redirect_uri')).toMatch(/\/api\/auth\/microsoft\/callback$/);
  });
});

describe('session', () => {
  it('refreshes an expiring access token and persists the ROTATED refresh token', async () => {
    const persisted: any[] = [];
    const s = createOneDriveSession(
      { access_token: 'old', refresh_token: 'rt-1', expiry_date: Date.now() + 1000, scope: 'Files.ReadWrite' },
      async (t) => { persisted.push(t); },
    );
    responder = () => json({ access_token: 'new', refresh_token: 'rt-2', expires_in: 3600, scope: 'Files.ReadWrite' });

    expect(await s.accessToken()).toBe('new');
    expect(persisted[0].refresh_token).toBe('rt-2');
  });

  it('does ONE refresh for parallel callers — two would each rotate and one be left dead', async () => {
    const s = createOneDriveSession({ access_token: '', refresh_token: 'rt', expiry_date: 0, scope: '' }, async () => {});
    responder = () => json({ access_token: 'new', refresh_token: 'rt2', expires_in: 3600 });
    await Promise.all([s.accessToken(), s.accessToken(), s.accessToken()]);
    expect(calls.filter((c) => c.url.includes('/token'))).toHaveLength(1);
  });

  it('reports a dead grant as invalid_grant, which the shared classifier reads as a revocation', async () => {
    const s = createOneDriveSession({ access_token: '', refresh_token: 'rt', expiry_date: 0, scope: '' }, async () => {});
    responder = () => json({ error: 'invalid_grant' }, 400);
    const err = await s.accessToken().catch((e) => e);
    expect(err).toBeInstanceOf(OneDriveReauthError);
    expect(isRevokedGrantError(err)).toBe(true);
  });
});

describe('uploads', () => {
  it('PUTs a small new file by path, replacing a same-named one', async () => {
    responder = () => json({ id: 'ITEM1' }, 201);
    const out = await uploadOneDriveFile(session(), { folderId: 'F1', name: 'a b.enc', body: Buffer.from('x') });
    expect(out.id).toBe('ITEM1');
    expect(calls[0].method).toBe('PUT');
    expect(calls[0].url).toContain('/me/drive/items/F1:/a%20b.enc:/content');
    expect(calls[0].url).toContain('conflictBehavior=replace');
    expect(calls[0].headers.authorization).toBe('Bearer at');
  });

  it('overwrites IN PLACE by id when given an existing file, with no path and no conflict flag', async () => {
    responder = () => json({ id: 'EXISTING' });
    await uploadOneDriveFile(session(), { folderId: 'F1', name: 'n', body: 'json text', existingId: 'EXISTING' });
    expect(calls[0].url).toMatch(/\/me\/drive\/items\/EXISTING\/content$/);
  });

  it('opens an upload session above the simple-upload limit and sends contiguous chunks', async () => {
    const big = Buffer.alloc(SIMPLE_UPLOAD_MAX + 1, 1);
    expect(UPLOAD_CHUNK % (320 * 1024)).toBe(0); // Graph requires multiples of 320 KiB
    responder = (c) => (c.url.includes('createUploadSession')
      ? json({ uploadUrl: 'https://upload.example/session' })
      : json({ id: 'BIG' }, 201));

    const out = await uploadOneDriveFile(session(), { folderId: 'F1', name: 'big.enc', body: big });

    expect(out.id).toBe('BIG');
    expect(calls[0].url).toContain('/items/F1:/big.enc:/createUploadSession');
    const put = calls[1];
    expect(put.url).toBe('https://upload.example/session');
    expect(put.headers['content-range']).toBe(`bytes 0-${big.length - 1}/${big.length}`);
    // The pre-authorised upload URL must not be handed our bearer token.
    expect(put.headers.authorization).toBeUndefined();
  });

  it('splits a very large body into several ranges that cover it exactly once', async () => {
    const big = Buffer.alloc(UPLOAD_CHUNK * 2 + 5, 1);
    const ranges: string[] = [];
    responder = (c) => {
      if (c.url.includes('createUploadSession')) return json({ uploadUrl: 'https://upload.example/s' });
      ranges.push(c.headers['content-range']);
      return ranges.length < 3 ? json({}, 202) : json({ id: 'BIG' }, 201);
    };
    await uploadOneDriveFile(session(), { folderId: 'F1', name: 'x', body: big });
    expect(ranges).toEqual([
      `bytes 0-${UPLOAD_CHUNK - 1}/${big.length}`,
      `bytes ${UPLOAD_CHUNK}-${UPLOAD_CHUNK * 2 - 1}/${big.length}`,
      `bytes ${UPLOAD_CHUNK * 2}-${big.length - 1}/${big.length}`,
    ]);
  });
});

describe('folders', () => {
  it('reuses an existing folder and creates a missing one, never colliding', async () => {
    responder = (c) => {
      if (c.method === 'GET' && c.url.includes(':/Personal')) return json({ id: 'P', folder: {} });
      if (c.method === 'GET' && c.url.includes(':/Documents')) return json({ error: { code: 'itemNotFound' } }, 404);
      if (c.method === 'POST') return json({ id: 'D' }, 201);
      return json({}, 500);
    };
    expect(await ensureOneDriveFolderPath(session(), 'ROOT', ['Personal', 'Documents'])).toBe('D');
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url).toContain('/me/drive/items/P/children');
    expect(JSON.parse(post.body)['@microsoft.graph.conflictBehavior']).toBe('fail');
  });

  it('survives losing a creation race by reading back the winner', async () => {
    let gets = 0;
    responder = (c) => {
      if (c.method === 'GET') return ++gets === 1 ? json({}, 404) : json({ id: 'WON' });
      return json({ error: { code: 'nameAlreadyExists' } }, 409);
    };
    expect(await ensureOneDriveFolderPath(session(), 'ROOT', ['X'])).toBe('WON');
  });

  it('refuses a FILE sitting where a folder is needed rather than writing into nothing', async () => {
    responder = () => json({ id: 'F' }); // exists, but has no `folder` facet
    await expect(ensureOneDriveFolderPath(session(), 'ROOT', ['X'])).rejects.toMatchObject({ status: 409 });
  });

  it('trusts a cached root only after checking it still exists, and recreates a deleted one', async () => {
    responder = (c) => {
      if (c.url.includes('/items/CACHED')) return json({}, 404);
      if (c.method === 'GET') return json({}, 404);
      return json({ id: 'NEWROOT' }, 201);
    };
    expect(await ensureOneDriveRoot(session(), 'CACHED')).toBe('NEWROOT');
  });

  it('findOneDriveRoot never creates anything (erasure must not make a folder to delete)', async () => {
    responder = () => json({}, 404);
    expect(await findOneDriveRoot(session(), null)).toBeNull();
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });
});

describe('download, move, delete', () => {
  it('downloads the content as bytes', async () => {
    responder = () => new Response(Buffer.from('DNXF-sealed'));
    expect((await downloadOneDriveFile(session(), 'I1')).toString()).toBe('DNXF-sealed');
    expect(calls[0].url).toMatch(/\/items\/I1\/content$/);
  });

  it('a missing file is a 404 the vault reads as VAULT_FILE_MISSING', async () => {
    responder = () => json({ error: { code: 'itemNotFound' } }, 404);
    await expect(downloadOneDriveFile(session(), 'GONE')).rejects.toMatchObject({ status: 404 });
  });

  it('moves by re-parenting, and does nothing when it is already there', async () => {
    responder = () => json({});
    await moveOneDriveFile(session(), 'I1', 'A', 'B');
    expect(calls[0].method).toBe('PATCH');
    expect(JSON.parse(calls[0].body)).toEqual({ parentReference: { id: 'B' } });
    calls = [];
    await moveOneDriveFile(session(), 'I1', 'A', 'A');
    expect(calls).toHaveLength(0);
  });

  it('trash is an ordinary delete; already-gone counts as success', async () => {
    responder = () => json({ error: { code: 'itemNotFound' } }, 404);
    await expect(deleteOneDriveFile(session(), 'I1')).resolves.toBeUndefined();
    expect(calls[0].method).toBe('DELETE');
  });

  it('permanent delete uses permanentDelete, and falls back where the account refuses it', async () => {
    responder = (c) => (c.url.endsWith('/permanentDelete') ? json({ error: {} }, 405) : new Response(null, { status: 204 }));
    await deleteOneDriveFile(session(), 'I1', { permanent: true });
    expect(calls.map((c) => `${c.method} ${c.url.split('/items/I1')[1]}`)).toEqual(['POST /permanentDelete', 'DELETE ']);
  });
});

describe('failures', () => {
  it('retries a throttled request, honouring Retry-After', async () => {
    let n = 0;
    responder = () => (++n === 1 ? json({}, 429, { 'retry-after': '0' }) : json({ id: 'OK' }));
    const t0 = Date.now();
    await uploadOneDriveFile(session(), { folderId: 'F', name: 'n', body: 'x' });
    expect(n).toBe(2);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('maps a full drive to 507, which the vault classifies as a quota error', async () => {
    responder = () => json({ error: { code: 'quotaLimitReached' } }, 400);
    const err = await uploadOneDriveFile(session(), { folderId: 'F', name: 'n', body: 'x' }).catch((e) => e);
    expect(err).toBeInstanceOf(OneDriveError);
    expect(err.status).toBe(507);
    expect(isQuotaError(err)).toBe(true);
  });

  it('forces ONE token refresh on a 401, then reports a revocation if it persists', async () => {
    responder = (c) => (c.url.includes('/token')
      ? json({ access_token: 'new', refresh_token: 'rt', expires_in: 3600 })
      : json({}, 401));
    const err = await downloadOneDriveFile(session(), 'I').catch((e) => e);
    expect(err).toBeInstanceOf(OneDriveReauthError);
    expect(calls.filter((c) => c.url.includes('/token'))).toHaveLength(1);
  });
});

describe('quota', () => {
  it('reads total and used from the drive', async () => {
    responder = () => json({ quota: { total: 1000, used: 250 } });
    expect(await getOneDriveQuota(session())).toEqual({ usageBytes: 250, limitBytes: 1000 });
  });

  it('returns null, not zero, when it cannot read — a missing metric is not a full disk', async () => {
    responder = () => json({}, 500);
    expect(await getOneDriveQuota(session())).toBeNull();
  });
});

describe('admin approval', () => {
  it('builds a link an organization admin can open, carrying only the client id', async () => {
    const { oneDriveAdminConsentUrl, ADMIN_CONSENT_STATE } = await import('@/lib/oneDrive');
    const url = new URL(oneDriveAdminConsentUrl());
    expect(url.pathname).toBe('/organizations/v2.0/adminconsent');
    expect(url.searchParams.get('redirect_uri')).toMatch(/\/api\/auth\/microsoft\/callback$/);
    expect(url.searchParams.get('scope')).toBe('https://graph.microsoft.com/.default');
    expect(url.searchParams.get('state')).toBe(ADMIN_CONSENT_STATE);
    expect(url.searchParams.has('client_secret')).toBe(false);
  });

  it('recognises the errors that mean an admin must approve', async () => {
    const { isAdminApprovalError } = await import('@/lib/oneDrive');
    expect(isAdminApprovalError('consent_required', null)).toBe(true);
    expect(isAdminApprovalError('access_denied', 'AADSTS90094: The grant requires admin permission.')).toBe(true);
    expect(isAdminApprovalError('access_denied', 'AADSTS65004: User declined to consent')).toBe(false);
    expect(isAdminApprovalError(null, null)).toBe(false);
  });
});

describe('finding a file by name', () => {
  it('addresses it by path inside the folder and returns its id', async () => {
    responder = () => json({ id: 'f1', file: {} });
    const found = await findOneDriveChildByName(session(), 'folder1', 'doc-1__f-x.enc');
    expect(found).toEqual([{ id: 'f1' }]);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url).toContain('/me/drive/items/folder1:/doc-1__f-x.enc');
  });

  it('says nothing found for a 404, and ignores a folder of that name', async () => {
    responder = () => json({ error: { code: 'itemNotFound' } }, 404);
    expect(await findOneDriveChildByName(session(), 'folder1', 'nope')).toEqual([]);
    responder = () => json({ id: 'd1', folder: {} });
    expect(await findOneDriveChildByName(session(), 'folder1', 'a-folder')).toEqual([]);
  });
});
