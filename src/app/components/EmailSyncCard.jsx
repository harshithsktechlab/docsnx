'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { AlertCircle, Loader2, Mail, ShieldCheck } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';

const PROVIDERS = [
  { key: 'gmail', label: 'Gmail' },
  { key: 'outlook', label: 'Outlook' },
];

const RETURN_MESSAGES = {
  connected: ['success', 'Mailbox connected. We are checking for documents now.'],
  shared: ['success', 'That mailbox was already connected, so it is now used here as well.'],
  cancelled: ['error', 'Connection cancelled. Nothing was linked.'],
  missing_scope: ['error', 'Permission to read attachments was not granted, so nothing was linked. Try again and keep that box ticked.'],
  no_refresh_token: ['error', 'The provider did not allow ongoing access. Remove DocsNX from your account\'s connected apps, then try again.'],
  not_configured: ['error', 'This provider is not set up on this server yet.'],
  forbidden: ['error', 'You cannot connect a mailbox here.'],
  invalid_state: ['error', 'That connection attempt expired. Please try again.'],
  missing_code: ['error', 'The provider did not return a result. Please try again.'],
  api_not_enabled: ['error', 'The Gmail API is not switched on for this app yet. Enable the Gmail API in the Google Cloud project, wait a minute, then try again.'],
  access_refused: ['error', 'The provider refused access to the mailbox. Make sure the account is a listed test user and the mail permission box was ticked, then try again.'],
  error: ['error', 'Could not connect the mailbox. Please try again.'],
};

/**
 * Per-person opt-in to the email attachment sync (Settings).
 *
 * The consent text is the contract: it says exactly what is read and what is
 * not, and it sits between the click and the redirect so the grant is never the
 * first the person hears of it. `workspaceId` is the workspace this page is open
 * in, and the card shows the mailboxes that save into it. A business offers two
 * ways to get one: the same mailbox as Personal, or a different one.
 *
 * @param {{ workspaceId?: string | null }} props
 */
export default function EmailSyncCard({ workspaceId = null }) {
  const router = useRouter();
  const [data, setData] = useState(null);
  const [consentFor, setConsentFor] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [pendingCount, setPendingCount] = useState(0);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/email-sync/connections', { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) { setData({ connections: [], providers: {}, unavailable: true }); return; }
      const json = await res.json();
      setData(json);
      if (json.connections?.length) {
        const c = await fetch('/api/email-sync/candidates', { credentials: 'same-origin', cache: 'no-store' });
        if (c.ok) setPendingCount((await c.json()).pendingCount || 0);
      }
    } catch {
      setData({ connections: [], providers: {}, unavailable: true });
    }
  }, []);

  useEffect(() => {
    load();
    const status = new URLSearchParams(window.location.search).get('email_sync');
    if (status) {
      const [kind, text] = RETURN_MESSAGES[status] || RETURN_MESSAGES.error;
      toast[kind](text);
      const url = new URL(window.location.href);
      url.searchParams.delete('email_sync');
      window.history.replaceState(null, '', url.pathname + url.search);
    }
  }, [load]);

  const here = workspaceId || (data?.personalAccess === false ? data.companies?.[0]?.id : null);

  const connect = (provider) => {
    const q = here ? `?companyId=${encodeURIComponent(here)}` : '';
    window.location.href = `/api/email-sync/connect/${provider}${q}`;
  };

  const patch = async (id, body) => {
    setBusyId(id);
    try {
      const res = await fetch('/api/email-sync/connections', {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ...body }),
      });
      if (!res.ok) throw new Error();
      await load();
    } catch {
      toast.error('Could not save that change.');
    } finally {
      setBusyId(null);
    }
  };

  const disconnect = async (c) => {
    const businesses = c.destinations.filter(Boolean).length;
    const alsoUsed = c.destinations.includes(null) && businesses
      ? ` It is also used by ${businesses} business workspace${businesses === 1 ? '' : 's'}, which will stop too.`
      : '';
    if (!window.confirm(`Disconnect ${c.accountEmail}?${alsoUsed} Documents already listed from it will be removed from the review list. Saved documents are not affected.`)) return;
    setBusyId(c.id);
    try {
      const res = await fetch(`/api/email-sync/connections?id=${encodeURIComponent(c.id)}`, { method: 'DELETE', credentials: 'same-origin' });
      if (!res.ok) throw new Error();
      toast.success('Mailbox disconnected.');
      setPendingCount(0);
      await load();
    } catch {
      toast.error('Could not disconnect. Please try again.');
    } finally {
      setBusyId(null);
    }
  };

  if (!data) return null;
  if (data.unavailable) return null; // plan lapsed or signed out: the rest of the page says so

  const { companies = [], personalAccess = true } = data;
  // Someone with no personal side is always in a business, whatever the URL says.
  const place = here || null;
  const nameOf = (id) => (id ? companies.find((c) => c.id === id)?.name || 'a business workspace' : 'Personal');
  const reachable = (id) => (id ? companies.some((c) => c.id === id) : personalAccess);

  const inPlace = data.connections.filter((c) => c.destinations.includes(place));
  // A mailbox saving only into workspaces this person has lost is still theirs to
  // disconnect, so it is listed wherever they are.
  const stranded = data.connections.filter((c) => !c.destinations.some(reachable));
  const shown = [...inPlace, ...stranded.filter((c) => !inPlace.includes(c))];
  const usedHere = new Set(inPlace.map((c) => c.provider));
  const offered = PROVIDERS.filter((p) => data.providers?.[p.key]);
  const connectable = offered.filter((p) => !usedHere.has(p.key));

  const canMatchPersonal = Boolean(place) && personalAccess;
  const personal = canMatchPersonal ? data.connections.filter((c) => c.destinations.includes(null)) : [];
  const shareable = personal.filter((c) => !c.destinations.includes(place) && !usedHere.has(c.provider));

  return (
    <Card>
      <CardContent className="space-y-4 p-5">
        <div className="flex items-start gap-3">
          <Mail className="mt-0.5 size-5 text-muted-foreground" />
          <div className="flex-1">
            <h3 className="font-semibold">Sync my email{place ? ` — ${nameOf(place)}` : ''}</h3>
            <p className="text-sm text-muted-foreground">
              Find documents that arrive as email attachments, so you can review and save them in one place.
            </p>
          </div>
          {pendingCount > 0 && (
            <Button size="sm" onClick={() => router.push(place ? `/email-sync?company=${place}` : '/email-sync')}>
              Review {pendingCount} document{pendingCount === 1 ? '' : 's'}
            </Button>
          )}
        </div>

        {shown.map((c) => (
          <div key={c.id} className="space-y-3 rounded-md border p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="break-all font-medium">{c.accountEmail}</span>
              <Badge variant="secondary">{c.provider === 'gmail' ? 'Gmail' : 'Outlook'}</Badge>
              {place && c.destinations.includes(null) && <Badge variant="outline">Same as Personal</Badge>}
              {c.needsReconnect && <Badge variant="destructive">Needs reconnecting</Badge>}
            </div>
            {c.needsReconnect ? (
              <div className="flex items-center gap-2 text-sm text-destructive">
                <AlertCircle className="size-4" /> Access was removed or expired. Reconnect to keep syncing.
                <Button size="sm" variant="outline" onClick={() => setConsentFor(c.provider)}>Reconnect</Button>
              </div>
            ) : c.lastError ? (
              <p className="flex items-start gap-2 text-sm text-destructive">
                <AlertCircle className="mt-0.5 size-4 shrink-0" /> The last check failed: {c.lastError}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                {c.lastSyncAt ? `Last checked ${new Date(c.lastSyncAt).toLocaleString()}` : 'Not checked yet'} · checked hourly and when you open the app
              </p>
            )}
            <label className="flex items-center justify-between gap-3 text-sm">
              <span>Daily push when documents are waiting and I have not opened the app</span>
              <Switch
                checked={c.dailyDigestEnabled}
                disabled={busyId === c.id}
                onCheckedChange={(v) => patch(c.id, { dailyDigestEnabled: v })}
              />
            </label>
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="text-muted-foreground">
                {!c.destinations.some(reachable)
                  ? 'You no longer have access to the workspace it saved into.'
                  : `Saves into: ${c.destinations.filter(reachable).map(nameOf).join(', ')}${c.destinations.filter(reachable).length > 1 ? ' — you choose for each document' : ''}`}
              </span>
              {place && c.destinations.includes(place) && c.destinations.length > 1 ? (
                <Button size="sm" variant="ghost" disabled={busyId === c.id} onClick={() => patch(c.id, { unshare: place })}>
                  {busyId === c.id ? <Loader2 className="size-4 animate-spin" /> : 'Stop using here'}
                </Button>
              ) : (
                <Button size="sm" variant="ghost" className="text-destructive" disabled={busyId === c.id} onClick={() => disconnect(c)}>
                  {busyId === c.id ? <Loader2 className="size-4 animate-spin" /> : 'Disconnect'}
                </Button>
              )}
            </div>
          </div>
        ))}

        {canMatchPersonal && !consentFor && (shareable.length > 0 || (personal.length === 0 && inPlace.length === 0)) && (
          <div className="space-y-2">
            <h4 className="text-sm font-medium">Same as Personal</h4>
            {shareable.length === 0 ? (
              <p className="text-xs text-muted-foreground">No mailbox is connected in Personal yet.</p>
            ) : (
              <>
                {shareable.map((c) => (
                  <div key={c.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3">
                    <span className="break-all text-sm">{c.accountEmail}</span>
                    <Button size="sm" disabled={busyId === c.id} onClick={() => patch(c.id, { shareWith: place })}>
                      {busyId === c.id ? <Loader2 className="size-4 animate-spin" /> : `Use for ${nameOf(place)}`}
                    </Button>
                  </div>
                ))}
                <p className="text-xs text-muted-foreground">
                  Only you see the list of found documents. Nothing reaches {nameOf(place)} until you save it there.
                </p>
              </>
            )}
          </div>
        )}

        {consentFor ? (
          <div className="space-y-3 rounded-md border border-primary/40 bg-primary/5 p-4 text-sm">
            <div className="flex items-center gap-2 font-medium"><ShieldCheck className="size-4" /> Before you connect</div>
            <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
              <li>DocsNX reads only the <b>subject</b>, the <b>sender&apos;s address</b> and the <b>attachment name</b> of your mail. It does not read the message text.</li>
              <li>An attachment is downloaded only after you tick it and press Continue. It then goes through the usual upload and categorising step.</li>
              <li>You can untick anything you do not want, and disconnect at any time.</li>
              <li>{consentFor === 'gmail'
                ? 'Google will ask you to allow "read" access to Gmail — that is the narrowest permission Google offers that lets attachments be downloaded. DocsNX uses it only as described here.'
                : 'Microsoft will ask you to allow "Read your mail" — the narrowest permission Microsoft offers that lets attachments be downloaded. DocsNX uses it only as described here.'}</li>
            </ul>
            <div className="flex gap-2">
              <Button size="sm" onClick={() => connect(consentFor)}>I agree — connect {consentFor === 'gmail' ? 'Gmail' : 'Outlook'}</Button>
              <Button size="sm" variant="ghost" onClick={() => setConsentFor(null)}>Cancel</Button>
            </div>
          </div>
        ) : offered.length === 0 && shown.length === 0 ? (
          <p className="text-sm text-muted-foreground">Email sync is not available on this server yet.</p>
        ) : (
          <div className="space-y-2">
            {canMatchPersonal && connectable.length > 0 && (
              <h4 className="text-sm font-medium">Connect a different email</h4>
            )}
            <div className="flex flex-wrap gap-2">
              {connectable.map((p) => (
                <Button key={p.key} variant="outline" size="sm" onClick={() => setConsentFor(p.key)}>
                  Connect {p.label}
                </Button>
              ))}
              {offered.length > 0 && connectable.length === 0 && (
                <span className="text-xs text-muted-foreground">Both mailbox types are connected.</span>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
