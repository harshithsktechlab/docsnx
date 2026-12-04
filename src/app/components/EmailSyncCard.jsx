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
 * Per-person opt-in to the email attachment sync (Profile).
 *
 * The consent text is the contract: it says exactly what is read and what is
 * not, and it sits between the click and the redirect so the grant is never the
 * first the person hears of it. `workspaceId` is where documents the person
 * approves will be filed — the workspace this page is open in.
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

  const connect = (provider) => {
    const q = workspaceId ? `?companyId=${encodeURIComponent(workspaceId)}` : '';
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
    if (!window.confirm(`Disconnect ${c.accountEmail}? Documents already listed from it will be removed from the review list. Saved documents are not affected.`)) return;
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

  const connectedKeys = new Set(data.connections.map((c) => c.provider));
  const offered = PROVIDERS.filter((p) => data.providers?.[p.key]);

  return (
    <Card>
      <CardContent className="space-y-4 p-5">
        <div className="flex items-start gap-3">
          <Mail className="mt-0.5 size-5 text-muted-foreground" />
          <div className="flex-1">
            <h3 className="font-semibold">Sync my email</h3>
            <p className="text-sm text-muted-foreground">
              Find documents that arrive as email attachments, so you can review and save them in one place.
            </p>
          </div>
          {pendingCount > 0 && (
            <Button size="sm" onClick={() => router.push('/email-sync')}>
              Review {pendingCount} document{pendingCount === 1 ? '' : 's'}
            </Button>
          )}
        </div>

        {data.connections.map((c) => (
          <div key={c.id} className="space-y-3 rounded-md border p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="break-all font-medium">{c.accountEmail}</span>
              <Badge variant="secondary">{c.provider === 'gmail' ? 'Gmail' : 'Outlook'}</Badge>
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
                Saves into: {c.companyId ? 'a business workspace' : 'Personal'}
                {(c.companyId || null) !== (workspaceId || null) && (
                  <Button size="sm" variant="link" className="px-1" disabled={busyId === c.id}
                    onClick={() => patch(c.id, { companyId: workspaceId || null })}>
                    Use {workspaceId ? 'this workspace' : 'Personal'}
                  </Button>
                )}
              </span>
              <Button size="sm" variant="ghost" className="text-destructive" disabled={busyId === c.id} onClick={() => disconnect(c)}>
                {busyId === c.id ? <Loader2 className="size-4 animate-spin" /> : 'Disconnect'}
              </Button>
            </div>
          </div>
        ))}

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
        ) : offered.length === 0 && data.connections.length === 0 ? (
          <p className="text-sm text-muted-foreground">Email sync is not available on this server yet.</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {offered.filter((p) => !connectedKeys.has(p.key)).map((p) => (
              <Button key={p.key} variant="outline" size="sm" onClick={() => setConsentFor(p.key)}>
                Connect {p.label}
              </Button>
            ))}
            {offered.length > 0 && offered.every((p) => connectedKeys.has(p.key)) && (
              <span className="text-xs text-muted-foreground">Both mailbox types are connected.</span>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
