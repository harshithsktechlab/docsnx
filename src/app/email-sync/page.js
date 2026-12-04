'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { AlertCircle, ArrowRight, FileText, Loader2, Mail, Settings2 } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Skeleton } from '@/components/ui/skeleton';
import PageContainer from '@/app/components/PageContainer';
import { MAX_SCAN_BYTES, MAX_SCAN_FILES } from '@/lib/records/uploadTypes';
import { stashEmailImport } from '@/lib/emailImportHandoff';

function formatSize(bytes) {
  if (!bytes && bytes !== 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatWhen(iso) {
  try {
    return new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function filenameFrom(res, fallback) {
  const cd = res.headers.get('content-disposition') || '';
  const m = /filename\*=UTF-8''([^;]+)/i.exec(cd);
  if (m) {
    try { return decodeURIComponent(m[1]); } catch { /* fall through */ }
  }
  return fallback;
}

/**
 * Documents found in the person's connected mailbox, for them to approve.
 *
 * Shows only what the sync stored: sender, subject, attachment name, size, date.
 * Nothing is downloaded until Continue — then each ticked file is fetched and
 * handed to Power Scan, so categorising and saving are exactly the usual flow.
 */
export default function EmailSyncReviewPage() {
  const router = useRouter();
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const [checked, setChecked] = useState(() => new Set());
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/email-sync/candidates', { credentials: 'same-origin', cache: 'no-store' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Could not load your mail documents.');
      setRows(json.candidates);
      setError('');
      // Everything pending starts ticked; the person unticks what to skip.
      setChecked(new Set(json.candidates.filter((c) => c.status === 'pending').map((c) => c.id)));
    } catch (e) {
      setError(e.message || 'Could not load your mail documents.');
      setRows([]);
    }
  }, []);

  useEffect(() => {
    // Catch up first, so a person arriving from the push sees the latest.
    fetch('/api/email-sync/run', { method: 'POST', credentials: 'same-origin' })
      .catch(() => {})
      .finally(load);
  }, [load]);

  const pending = useMemo(() => (rows || []).filter((r) => r.status === 'pending'), [rows]);
  const failed = useMemo(() => (rows || []).filter((r) => r.status === 'failed'), [rows]);
  const selected = pending.filter((r) => checked.has(r.id));

  const toggle = (id) => setChecked((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const allTicked = pending.length > 0 && selected.length === pending.length;

  const post = (url, ids) => fetch(url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  });

  const onContinue = async () => {
    if (busy) return;
    if (selected.length === 0) {
      // Nothing ticked: Continue means "I want none of these".
      if (pending.length === 0) return;
      setBusy(true);
      await post('/api/email-sync/dismiss', pending.map((r) => r.id)).catch(() => {});
      toast.success('Skipped. They will not be offered again.');
      setBusy(false);
      load();
      return;
    }

    // One workspace per scan: Power Scan files into the workspace it was opened
    // from. Take the first mailbox's workspace now; the rest stay on the list.
    const target = selected[0].companyId || null;
    const inWorkspace = selected.filter((r) => (r.companyId || null) === target);
    const batch = [];
    let bytes = 0;
    for (const r of inWorkspace) {
      if (batch.length >= MAX_SCAN_FILES) break;
      if (batch.length > 0 && bytes + (r.sizeBytes || 0) > MAX_SCAN_BYTES) break;
      batch.push(r);
      bytes += r.sizeBytes || 0;
    }
    const left = selected.length - batch.length;

    setBusy(true);
    const items = [];
    const toastId = toast.loading(`Fetching ${batch.length} document${batch.length === 1 ? '' : 's'}…`);
    let reconnect = false;
    for (const r of batch) {
      try {
        const res = await fetch(`/api/email-sync/candidates/${r.id}/file`, { credentials: 'same-origin', cache: 'no-store' });
        if (!res.ok) {
          const j = await res.json().catch(() => ({}));
          if (j.code === 'REAUTH') reconnect = true;
          continue; // the server has already noted why (e.g. "add it manually")
        }
        const blob = await res.blob();
        items.push({ id: r.id, file: new File([blob], filenameFrom(res, r.filename), { type: blob.type || r.mime || undefined }) });
      } catch {
        /* network blip: the row stays pending and can be retried */
      }
    }
    toast.dismiss(toastId);

    if (reconnect) toast.error('Your mailbox connection expired. Reconnect it in Profile → Sync my email.');
    if (items.length === 0) {
      setBusy(false);
      toast.error('Could not download those documents. Any that are gone are marked "add manually".');
      load();
      return;
    }

    // Unticked ones are the person's "no" — settle them. Ticked ones beyond this
    // batch (other workspace / over the scan limit) are NOT unticked, so they
    // stay pending for the next round.
    const unticked = pending.filter((r) => !checked.has(r.id)).map((r) => r.id);
    if (unticked.length) await post('/api/email-sync/dismiss', unticked).catch(() => {});

    if (left > 0) {
      toast.message(`${left} more ticked document${left === 1 ? '' : 's'} will stay here for the next round.`);
    }
    stashEmailImport(items);
    router.push(target ? `/business/${target}/documents/bulk-scan` : '/documents/bulk-scan');
  };

  return (
    <PageContainer width="default" className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold"><Mail className="size-6" /> Documents from your email</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Untick anything you do not want saved, then Continue. DocsNX only looked at the sender, subject and
            attachment name — never the message itself.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => router.push('/profile')}>
          <Settings2 className="mr-1 size-4" /> Settings
        </Button>
      </div>

      {rows === null && (
        <div className="space-y-2">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-16 w-full" />)}</div>
      )}

      {error && (
        <Card className="flex items-center gap-2 p-4 text-sm text-destructive"><AlertCircle className="size-4" /> {error}</Card>
      )}

      {rows !== null && !error && pending.length === 0 && failed.length === 0 && (
        <Card className="p-8 text-center text-sm text-muted-foreground">
          Nothing to review. New attachments are checked every hour and when you open the app.
          <div className="mt-3">
            <Button variant="outline" size="sm" onClick={() => router.push('/profile')}>Manage email sync</Button>
          </div>
        </Card>
      )}

      {pending.length > 0 && (
        <>
          <div className="flex items-center justify-between">
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <Checkbox
                checked={allTicked}
                onCheckedChange={(v) => setChecked(v ? new Set(pending.map((r) => r.id)) : new Set())}
                aria-label="Select all"
              />
              {selected.length} of {pending.length} selected
            </label>
          </div>

          <div className="space-y-2">
            {pending.map((r) => (
              <Card key={r.id} className="p-3">
                <label className="flex cursor-pointer items-start gap-3">
                  <Checkbox checked={checked.has(r.id)} onCheckedChange={() => toggle(r.id)} className="mt-1" aria-label={`Save ${r.filename}`} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 break-all font-medium">
                      <FileText className="size-4 shrink-0 text-muted-foreground" /> {r.filename}
                    </div>
                    <div className="break-words text-sm text-muted-foreground">{r.subject || '(no subject)'}</div>
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <span>{r.senderEmail || 'Unknown sender'}</span>
                      <span>{formatWhen(r.receivedAt)}</span>
                      {r.sizeBytes ? <span>{formatSize(r.sizeBytes)}</span> : null}
                      {r.companyId ? <Badge variant="secondary">Business</Badge> : null}
                    </div>
                  </div>
                </label>
              </Card>
            ))}
          </div>
        </>
      )}

      {failed.length > 0 && (
        <div className="space-y-2">
          <h2 className="text-sm font-medium text-muted-foreground">Needs adding manually</h2>
          {failed.map((r) => (
            <Card key={r.id} className="flex items-start gap-3 p-3">
              <AlertCircle className="mt-1 size-4 shrink-0 text-amber-500" />
              <div className="min-w-0 flex-1">
                <div className="break-all font-medium">{r.filename}</div>
                <div className="break-words text-sm text-muted-foreground">{r.subject || '(no subject)'} · {r.senderEmail || 'Unknown sender'}</div>
                <div className="mt-1 text-sm text-amber-600">{r.note || 'Unable to download this document — add it manually.'}</div>
              </div>
              <Button size="sm" variant="ghost" onClick={async () => { await post('/api/email-sync/dismiss', [r.id]).catch(() => {}); load(); }}>
                Dismiss
              </Button>
            </Card>
          ))}
        </div>
      )}

      {pending.length > 0 && (
        <div className="sticky bottom-3 flex justify-end">
          <Button onClick={onContinue} disabled={busy} className="shadow-lg">
            {busy ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
            {selected.length === 0 ? 'Skip all' : `Continue with ${Math.min(selected.length, MAX_SCAN_FILES)}`}
            {!busy && <ArrowRight className="ml-2 size-4" />}
          </Button>
        </div>
      )}
    </PageContainer>
  );
}
