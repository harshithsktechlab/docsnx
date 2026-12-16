'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { AlertCircle, Loader2, Mail, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import ConnectDialog, { fetchConnectOptions } from '@/app/components/ConnectDialog';
import { IntegrationSection, ProviderCard, ProviderGrid } from '@/app/components/IntegrationSection';
import MailConsentNotes from '@/app/components/MailConsentNotes';
import { offerFor } from '@/lib/connect/offer';
import { RETURN_MESSAGES } from '@/lib/emailSync/returnMessages';

const PROVIDERS = [
  { key: 'gmail', label: 'Gmail' },
  { key: 'outlook', label: 'Outlook' },
];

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
  // Set when this click can connect the drive in the same approval.
  const [dialog, setDialog] = useState(null);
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

  // A new mailbox: offer the drive too when the workspace has none yet.
  const startConnect = async (provider) => {
    const vendor = provider === 'gmail' ? 'google' : 'microsoft';
    const options = await fetchConnectOptions(here);
    if (offerFor('mail', options?.[vendor]).storage) {
      setDialog({ vendor, adminConsentUrl: options.adminConsentUrl });
    } else {
      setConsentFor(provider);
    }
  };

  const copyAdminLink = async () => {
    try {
      await navigator.clipboard.writeText(data.microsoftAdminConsentUrl);
      toast.success('Approval link copied.');
    } catch {
      toast.error('Could not copy the link.');
    }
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

  // One card per mailbox in view, plus one "connect" card per provider that is free here.
  // Ordered Gmail then Outlook so the two providers always line up the same way.
  const order = (key) => PROVIDERS.findIndex((p) => p.key === key);
  const cards = [
    ...shown.map((c) => ({ provider: c.provider, conn: c })),
    ...connectable.map((p) => ({ provider: p.key, conn: null })),
  ].sort((a, b) => order(a.provider) - order(b.provider));
  const labelOf = (key) => PROVIDERS.find((p) => p.key === key)?.label || key;

  return (
    <>
      <IntegrationSection
        id="email-sync"
        icon={<Mail size={20} />}
        title="Email sync"
        badge={<Badge variant="outline" className="normal-case">{nameOf(place)}</Badge>}
        description="Find documents that arrive as email attachments, so you can review and save them in one place."
        action={pendingCount > 0 ? (
          <Button size="sm" onClick={() => router.push(place ? `/email-sync?company=${place}` : '/email-sync')}>
            Review {pendingCount} document{pendingCount === 1 ? '' : 's'}
          </Button>
        ) : null}
      >
        {cards.length > 0 && (
          <ProviderGrid>
            {cards.map(({ provider, conn: c }) => {
              if (!c) {
                return (
                  <ProviderCard
                    key={`connect-${provider}`}
                    icon={<Mail size={16} />}
                    name={labelOf(provider)}
                    status={<Badge variant="outline">Not connected</Badge>}
                    footer={(
                      <Button size="sm" onClick={() => startConnect(provider)} className="font-bold text-xs">
                        Connect {labelOf(provider)}
                      </Button>
                    )}
                  >
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {canMatchPersonal
                        ? `Connect a different ${labelOf(provider)} mailbox for ${nameOf(place)}.`
                        : `Find attachments in your ${labelOf(provider)} mail.`}
                    </p>
                  </ProviderCard>
                );
              }
              const status = c.needsReconnect
                ? <Badge variant="destructive">Needs reconnecting</Badge>
                : c.lastError
                  ? <Badge variant="warning">Check failed</Badge>
                  : <Badge variant="success">Connected</Badge>;
              return (
                <ProviderCard
                  key={c.id}
                  icon={<Mail size={16} />}
                  name={labelOf(c.provider)}
                  status={status}
                  account={c.accountEmail}
                  accountHint={place && c.destinations.includes(null) ? 'Same as Personal' : null}
                  footer={(
                    <>
                      {c.needsReconnect && (
                        <Button size="sm" variant="outline" onClick={() => setConsentFor(c.provider)} className="font-bold text-xs">Reconnect</Button>
                      )}
                      {place && c.destinations.includes(place) && c.destinations.length > 1 ? (
                        <Button size="sm" variant="ghost" className="ml-auto font-bold text-xs" disabled={busyId === c.id} onClick={() => patch(c.id, { unshare: place })}>
                          {busyId === c.id ? <Loader2 className="size-4 animate-spin" /> : 'Stop using here'}
                        </Button>
                      ) : (
                        <Button size="sm" variant="ghost" className="ml-auto font-bold text-xs text-danger-action hover:bg-destructive/10" disabled={busyId === c.id} onClick={() => disconnect(c)}>
                          {busyId === c.id ? <Loader2 className="size-4 animate-spin" /> : 'Disconnect'}
                        </Button>
                      )}
                    </>
                  )}
                >
                  <div className="flex flex-col gap-3 text-xs">
                    {c.needsReconnect ? (
                      <p className="flex items-start gap-2 text-sm text-destructive">
                        <AlertCircle className="mt-0.5 size-4 shrink-0" /> Access was removed or expired. Reconnect to keep syncing.
                      </p>
                    ) : c.lastError ? (
                      <p className="flex items-start gap-2 text-sm text-destructive">
                        <AlertCircle className="mt-0.5 size-4 shrink-0" /> The last check failed: {c.lastError}
                      </p>
                    ) : (
                      <p className="text-muted-foreground">
                        {c.lastSyncAt ? `Last checked ${new Date(c.lastSyncAt).toLocaleString()}` : 'Not checked yet'} · checked hourly and when you open the app
                      </p>
                    )}
                    <p className="text-muted-foreground">
                      {!c.destinations.some(reachable)
                        ? 'You no longer have access to the workspace it saved into.'
                        : <>Saves into: <span className="font-semibold text-foreground">{c.destinations.filter(reachable).map(nameOf).join(', ')}</span>{c.destinations.filter(reachable).length > 1 ? ' — you choose for each document' : ''}</>}
                    </p>
                    <label className="flex items-center justify-between gap-3 rounded-lg border border-border p-3 text-xs">
                      <span>Daily push when documents are waiting and I have not opened the app</span>
                      <Switch
                        checked={c.dailyDigestEnabled}
                        disabled={busyId === c.id}
                        onCheckedChange={(v) => patch(c.id, { dailyDigestEnabled: v })}
                      />
                    </label>
                  </div>
                </ProviderCard>
              );
            })}
          </ProviderGrid>
        )}

        {canMatchPersonal && !consentFor && (shareable.length > 0 || (personal.length === 0 && inPlace.length === 0)) && (
          <div className="space-y-2 rounded-xl border border-border p-4">
            <h3 className="text-sm font-bold">Same as Personal</h3>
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

        {consentFor && (
          <div className="space-y-3 rounded-xl border border-primary/40 bg-primary/5 p-4 text-sm">
            <div className="flex items-center gap-2 font-medium"><ShieldCheck className="size-4" /> Before you connect</div>
            <MailConsentNotes provider={consentFor} />
            {consentFor === 'outlook' && data.microsoftAdminConsentUrl && (
              <p className="text-xs text-muted-foreground">
                Work or school account asking for admin approval? Send your IT admin this{' '}
                <button type="button" className="font-semibold underline" onClick={copyAdminLink}>approval link</button>.
              </p>
            )}
            <div className="flex gap-2">
              <Button size="sm" onClick={() => connect(consentFor)}>I agree — connect {consentFor === 'gmail' ? 'Gmail' : 'Outlook'}</Button>
              <Button size="sm" variant="ghost" onClick={() => setConsentFor(null)}>Cancel</Button>
            </div>
          </div>
        )}

        {!consentFor && offered.length === 0 && shown.length === 0 && (
          <p className="text-sm text-muted-foreground">Email sync is not available on this server yet.</p>
        )}
      </IntegrationSection>
      {dialog && (
        <ConnectDialog
          {...dialog}
          companyId={here}
          returnTo={here ? `/settings?company=${here}` : '/settings'}
          onClose={() => setDialog(null)}
        />
      )}
    </>
  );
}
