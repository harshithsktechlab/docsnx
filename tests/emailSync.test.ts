import { describe, it, expect, vi } from 'vitest';
import { isLockedNote, LOCKED_NOTE, UNAVAILABLE_NOTE } from '../src/lib/emailSync/types';
import {
  cleanFilename, cleanSubject, isCandidateAttachment, parseSenderEmail, MIN_IMAGE_BYTES, MAX_ATTACHMENT_BYTES,
} from '../src/lib/emailSync/rules';
import { attachmentsFromMessage, GMAIL_LIST_FIELDS, GMAIL_MESSAGE_FIELDS } from '../src/lib/emailSync/gmail';
import { attachmentsFromGraph, GRAPH_ATTACHMENT_SELECT, GRAPH_MESSAGE_SELECT, listOutlook } from '../src/lib/emailSync/outlook';
import { digestCopy } from '../src/lib/emailSync/digest';

/**
 * The promise to the user is: subject, sender and attachment name only — the
 * email's own text is never read. These tests pin the CODE that keeps it.
 */
describe('privacy: the provider queries never ask for message content', () => {
  it('Gmail message mask excludes body text and snippet', () => {
    // `body(attachmentId,size)` — never `body(data...)` or a bare `body`.
    expect(GMAIL_MESSAGE_FIELDS).not.toMatch(/\bdata\b/);
    expect(GMAIL_MESSAGE_FIELDS).not.toMatch(/snippet/);
    expect(GMAIL_MESSAGE_FIELDS).not.toMatch(/raw/);
    expect(GMAIL_MESSAGE_FIELDS).not.toMatch(/body(?!\(attachmentId,size\))/);
    expect(GMAIL_LIST_FIELDS).toBe('messages(id),nextPageToken');
  });

  it('Graph selects name no body field and no attachment bytes', () => {
    expect(GRAPH_MESSAGE_SELECT).toBe('id,subject,from,receivedDateTime');
    expect(GRAPH_MESSAGE_SELECT).not.toMatch(/body/i);
    expect(GRAPH_ATTACHMENT_SELECT).toBe('id,name,contentType,size,isInline');
    expect(GRAPH_ATTACHMENT_SELECT).not.toMatch(/contentBytes/);
  });
});

describe('isCandidateAttachment', () => {
  it('keeps real documents', () => {
    expect(isCandidateAttachment({ filename: 'Policy.PDF', sizeBytes: 200_000 })).toBe(true);
    expect(isCandidateAttachment({ filename: 'scan.jpg', sizeBytes: MIN_IMAGE_BYTES + 1 })).toBe(true);
    expect(isCandidateAttachment({ filename: 'statement.xlsx', sizeBytes: 5_000 })).toBe(true);
  });
  it('drops signature logos, inline images, calendar invites and oversized files', () => {
    expect(isCandidateAttachment({ filename: 'logo.png', sizeBytes: 3_000 })).toBe(false);
    expect(isCandidateAttachment({ filename: 'photo.jpg', sizeBytes: 900_000, inline: true })).toBe(false);
    expect(isCandidateAttachment({ filename: 'invite.ics', sizeBytes: 900 })).toBe(false);
    expect(isCandidateAttachment({ filename: 'big.pdf', sizeBytes: MAX_ATTACHMENT_BYTES + 1 })).toBe(false);
    expect(isCandidateAttachment({ filename: '', sizeBytes: 10_000 })).toBe(false);
    expect(isCandidateAttachment({ filename: 'empty.pdf', sizeBytes: 0 })).toBe(false);
  });
  it('does not hide a PDF just because it carries a Content-ID', () => {
    expect(isCandidateAttachment({ filename: 'bill.pdf', sizeBytes: 50_000, inline: true })).toBe(true);
  });
});

describe('header cleaning', () => {
  it('extracts the sender address', () => {
    expect(parseSenderEmail('"HDFC Bank" <Alerts@HDFCBank.net>')).toBe('alerts@hdfcbank.net');
    expect(parseSenderEmail('plain@x.com')).toBe('plain@x.com');
    expect(parseSenderEmail(null)).toBeNull();
  });
  it('strips control characters and path parts', () => {
    expect(cleanSubject('Hi\r\nthere\t  all')).toBe('Hi there all');
    expect(cleanSubject('   ')).toBeNull();
    expect(cleanFilename('../../etc/passwd.pdf')).toBe('passwd.pdf');
    expect(cleanFilename('a\\b\\c.pdf')).toBe('c.pdf');
  });
});

describe('attachmentsFromMessage (Gmail)', () => {
  const msg = {
    id: 'm1',
    internalDate: '1780000000000',
    payload: {
      partId: '',
      headers: [
        { name: 'Subject', value: 'Your policy document' },
        { name: 'From', value: 'Insurer <no-reply@insurer.com>' },
        { name: 'X-Other', value: 'ignored' },
      ],
      parts: [
        { partId: '0', mimeType: 'text/plain', filename: '', body: { size: 100 } },
        {
          partId: '1', mimeType: 'multipart/related', filename: '',
          parts: [
            { partId: '1.0', mimeType: 'text/html', filename: '', body: { size: 900 } },
            {
              partId: '1.1', mimeType: 'image/png', filename: 'logo.png',
              headers: [{ name: 'Content-ID', value: '<logo>' }],
              body: { attachmentId: 'ATT_LOGO', size: 40_000 },
            },
          ],
        },
        { partId: '2', mimeType: 'application/pdf', filename: 'policy.pdf', body: { attachmentId: 'ATT_PDF', size: 120_000 } },
      ],
    },
  };

  it('lists only the PDF, with subject/sender/filename and the stable partId', () => {
    const out = attachmentsFromMessage(msg);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      providerMessageId: 'm1',
      providerAttachmentId: '2',
      senderEmail: 'no-reply@insurer.com',
      subject: 'Your policy document',
      filename: 'policy.pdf',
      sizeBytes: 120_000,
    });
  });
  it('returns nothing for a message with no attachment', () => {
    expect(attachmentsFromMessage({ id: 'm2', payload: { headers: [], parts: [] } })).toEqual([]);
  });
});

describe('attachmentsFromGraph (Outlook)', () => {
  it('keeps file attachments only, and drops inline images', () => {
    const out = attachmentsFromGraph(
      { id: 'g1', subject: 'Invoice', from: { emailAddress: { address: 'Billing@Vendor.com' } }, receivedDateTime: '2026-12-01T05:00:00Z' },
      [
        { '@odata.type': '#microsoft.graph.fileAttachment', id: 'a1', name: 'invoice.pdf', contentType: 'application/pdf', size: 90_000 },
        { '@odata.type': '#microsoft.graph.fileAttachment', id: 'a2', name: 'sig.png', contentType: 'image/png', size: 60_000, isInline: true },
        { '@odata.type': '#microsoft.graph.itemAttachment', id: 'a3', name: 'forwarded mail', size: 9_000 },
        { '@odata.type': '#microsoft.graph.referenceAttachment', id: 'a4', name: 'link.pdf', size: 100 },
      ],
    );
    expect(out.map((o) => o.filename)).toEqual(['invoice.pdf']);
    expect(out[0].senderEmail).toBe('billing@vendor.com');
    expect(out[0].providerAttachmentId).toBe('a1');
  });
});

describe('digestCopy', () => {
  it('pluralises', () => {
    expect(digestCopy(1).message).toContain('1 document to review');
    expect(digestCopy(4).message).toContain('4 documents to review');
  });
});

describe('providerFetch 403 handling', () => {
  it('does not call a disabled API a lost grant', async () => {
    const { providerFetch } = await import('../src/lib/emailSync/http');
    const { ReauthRequiredError } = await import('../src/lib/emailSync/types');
    const real = globalThis.fetch;
    try {
      globalThis.fetch = (async () => new Response(
        JSON.stringify({ error: { errors: [{ reason: 'accessNotConfigured' }], message: 'Gmail API has not been used in project 1 before or it is disabled.' } }),
        { status: 403 },
      )) as typeof fetch;
      const err = await providerFetch('https://x.test', { accessToken: 't' }).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(ReauthRequiredError);
      expect(String(err.message)).toMatch(/not enabled/i);

      globalThis.fetch = (async () => new Response(JSON.stringify({ error: { errors: [{ reason: 'insufficientPermissions' }] } }), { status: 403 })) as typeof fetch;
      const err2 = await providerFetch('https://x.test', { accessToken: 't' }).catch((e) => e);
      expect(err2).toBeInstanceOf(ReauthRequiredError);
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('listGmail with no new mail', () => {
  it('treats the 204 empty reply as an empty list', async () => {
    const { listGmail } = await import('../src/lib/emailSync/gmail');
    const real = globalThis.fetch;
    try {
      globalThis.fetch = (async (url: string) => String(url).includes('oauth2.')
        ? new Response(JSON.stringify({ access_token: 't' }), { status: 200 })
        : new Response(null, { status: 204 })) as typeof fetch;
      const out = await listGmail({ refreshToken: 'r' }, new Date());
      expect(out).toEqual({ found: [], newestSeen: null, truncated: false });
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('listOutlook query', () => {
  it('puts the sorted property first in the filter, as Graph requires', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ access_token: 'a', value: [] }), { status: 200 });
    });
    try {
      await listOutlook({ provider: 'outlook', refreshToken: 'r' }, new Date('2026-12-07T00:00:00Z'));
    } finally {
      vi.unstubAllGlobals();
    }
    const q = new URL(urls.find((u) => u.includes('/me/messages'))!).searchParams;
    expect(q.get('$orderby')).toBe('receivedDateTime asc');
    expect(q.get('$filter')).toMatch(/^receivedDateTime ge \S+ and hasAttachments eq true$/);
  });
});

describe('isLockedNote', () => {
  it('knows a locked PDF by the current note and by the one older rows carry', () => {
    expect(isLockedNote(LOCKED_NOTE)).toBe(true);
    expect(isLockedNote('Password-protected PDF — Power Scan cannot open it. Add it from the Document Manager, which asks for the password.')).toBe(true);
  });

  it('leaves other "add manually" rows alone', () => {
    expect(isLockedNote(UNAVAILABLE_NOTE)).toBe(false);
    expect(isLockedNote(null)).toBe(false);
  });
});
