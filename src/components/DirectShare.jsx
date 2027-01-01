'use client';

import { useEffect, useState } from 'react';
import { ArrowLeft, Copy, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { apiCall } from '@/lib/net/apiRequest';
import { DEFAULT_LINK_DAYS, LINK_DAY_OPTIONS } from '@/lib/shares/limits';

const FIELD = 'w-full rounded-lg border border-input bg-background px-3 py-2 text-sm';

async function call(url, options) {
  const { res, json } = await apiCall(url, options);
  if (!res.ok) throw new Error(json.error);
  return json;
}

// Sending an email decrypts and attaches the file, which can outlast the default.
const postJson = (url, data) => call(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(data),
  timeoutMs: 120000,
});

const day = (value) => new Date(value).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });

/** The "Send by email" and "Secure link" forms inside the share popup. */
export default function DirectShare({ view, documentIds, onBack, onDone, onClose }) {
  const [to, setTo] = useState('');
  const [note, setNote] = useState('');
  const [days, setDays] = useState(DEFAULT_LINK_DAYS);
  const [link, setLink] = useState(null);
  const [links, setLinks] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  // Existing links are listed for a single document, so they can be cancelled.
  const single = documentIds.length === 1 ? documentIds[0] : null;
  useEffect(() => {
    if (view !== 'link' || !single) return;
    call(`/api/shares?documentId=${single}`)
      .then((body) => setLinks(body.links || []))
      .catch(() => {});
  }, [view, single, link]);

  const run = async (work) => {
    setBusy(true);
    setError('');
    setStatus('');
    try {
      await work();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const copy = async (url) => {
    try {
      await navigator.clipboard.writeText(url);
      setStatus('Link copied.');
    } catch {
      setStatus('Select the link and copy it.');
    }
  };

  const send = (e) => {
    e.preventDefault();
    run(async () => {
      await postJson('/api/shares/email', { documentIds, to, note });
      setStatus(`Sent to ${to}.`);
    });
  };

  const create = () => run(async () => {
    const body = await postJson('/api/shares', { documentIds, days });
    setLink(body);
    await copy(body.url);
  });

  const revoke = (id) => run(async () => {
    await call(`/api/shares/${id}`, { method: 'DELETE' });
    setLinks((all) => all.filter((l) => l.id !== id));
    if (link?.id === id) setLink(null);
    setStatus('Link cancelled.');
  });

  const sent = view === 'email' && status.startsWith('Sent to');

  return (
    <div className="flex flex-col gap-3 px-6 pb-6">
      {view === 'email' && !sent && (
        <form onSubmit={send} className="flex flex-col gap-3">
          <input
            type="email" required autoFocus value={to} onChange={(e) => setTo(e.target.value)}
            placeholder="Recipient's email" aria-label="Recipient's email" className={FIELD}
          />
          <textarea
            value={note} onChange={(e) => setNote(e.target.value)} rows={3} maxLength={1000}
            placeholder="Message (optional)" aria-label="Message" className={FIELD}
          />
          <Button type="submit" disabled={busy}>
            {busy && <Loader2 className="mr-2 size-4 animate-spin" />}
            Send email
          </Button>
        </form>
      )}

      {view === 'link' && (
        <>
          {!link && (
            <div className="flex gap-2">
              <select
                value={days} onChange={(e) => setDays(Number(e.target.value))}
                aria-label="Link expires after" className={FIELD}
              >
                {LINK_DAY_OPTIONS.map((d) => (
                  <option key={d} value={d}>Expires in {d === 1 ? '1 day' : `${d} days`}</option>
                ))}
              </select>
              <Button onClick={create} disabled={busy}>
                {busy && <Loader2 className="mr-2 size-4 animate-spin" />}
                Create link
              </Button>
            </div>
          )}
          {link && (
            <div className="flex gap-2">
              <input readOnly value={link.url} aria-label="Secure link" onFocus={(e) => e.target.select()} className={FIELD} />
              <Button onClick={() => copy(link.url)}>
                <Copy className="mr-2 size-4" />
                Copy
              </Button>
            </div>
          )}
          {links.length > 0 && (
            <ul className="max-h-40 overflow-y-auto text-sm">
              {links.map((l) => (
                <li key={l.id} className="flex items-center justify-between gap-2 py-1">
                  <span className="text-muted-foreground">
                    Made {day(l.createdAt)}, ends {day(l.expiresAt)}, opened {l.openCount}×
                  </span>
                  <Button variant="outline" size="sm" onClick={() => revoke(l.id)} disabled={busy}>Cancel link</Button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {status && <p role="status" className="text-sm">{status}</p>}

      <div className="flex justify-between">
        <Button variant="ghost" onClick={onBack} disabled={busy}>
          <ArrowLeft className="mr-2 size-4" />
          Back
        </Button>
        {sent && <Button onClick={() => onDone('email')}>Done</Button>}
        {link && <Button onClick={() => onDone('link')}>Done</Button>}
        {!sent && !link && <Button variant="ghost" onClick={onClose} disabled={busy}>Close</Button>}
      </div>
    </div>
  );
}
