'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { AlertCircle, ArrowRight, FileText, Loader2, Lock, Mail, Settings2 } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Skeleton } from '@/components/ui/skeleton';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import PageContainer from '@/app/components/PageContainer';
import { MAX_SCAN_BYTES, MAX_SCAN_FILES } from '@/lib/records/uploadTypes';
import { stashEmailImport } from '@/lib/emailImportHandoff';
import { stashPendingFiles } from '@/lib/pendingUpload';
import { isLockedNote } from '@/lib/emailSync/types';
import { utilityNavPath } from '@/lib/moduleRegistry';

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
 * The attachment's bytes, fetched from the mailbox on demand. `file` is null when
 * it could not be had; `reconnect` says the mailbox needs signing in again.
 */
async function downloadCandidate(r) {
  try {
    const res = await fetch(`/api/email-sync/candidates/${r.id}/file`, { credentials: 'same-origin', cache: 'no-store' });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      return { file: null, reconnect: j.code === 'REAUTH' }; // the server has already noted why
    }
    const blob = await res.blob();
    return { file: new File([blob], filenameFrom(res, r.filename), { type: blob.type || r.mime || undefined }), reconnect: false };
  } catch {
    return { file: null, reconnect: false }; // network blip: the row stays and can be retried
  }
}

const RECONNECT_MESSAGE = 'Your mailbox connection expired. Reconnect it in Settings → Sync my email.';

/** Where the person said each document goes; outlives the trip to Power Scan. */
const CHOICE_KEY = 'docsnx_email_destinations';

function storedChoices() {
  try {
    return JSON.parse(window.sessionStorage.getItem(CHOICE_KEY) || '{}');
  } catch {
    return {};
  }
}

/** The workspace picker for a shared mailbox's document, else a plain label. */
function Destination({ row, value, nameOf, showSingle, onChange }) {
  if (row.destinations.length === 0) {
    return <span className="text-amber-600">You no longer have access to the workspace this would be saved into.</span>;
  }
  if (row.destinations.length === 1) {
    return showSingle ? <Badge variant="secondary">{nameOf(row.destinations[0])}</Badge> : null;
  }
  return (
    <span className="flex items-center gap-2">
      Save to
      <Select value={value || 'personal'} onValueChange={(v) => onChange(v === 'personal' ? null : v)}>
        <SelectTrigger className="h-8 w-auto min-w-36 gap-2 text-xs" aria-label={`Where to save ${row.filename}`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {row.destinations.map((id) => (
            <SelectItem key={id || 'personal'} value={id || 'personal'}>{nameOf(id)}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </span>
  );
}

/**
 * Documents found in the person's connected mailbox, for them to approve.
 *
 * Shows only what the sync stored: sender, subject, attachment name, size, date.
 * Nothing is downloaded until Continue — then each ticked file is fetched and
 * handed to Power Scan, so categorising and saving are exactly the usual flow.
 * A locked PDF, which Power Scan cannot open, is asked about one at a time: Yes
 * hands it to the Document Manager's upload form, which asks for the password.
 *
 * A mailbox shared between workspaces asks, per document, where it goes; the
 * starting answer is the workspace this page was opened from (`?company=`).
 */
export default function EmailSyncReviewPage() {
  const router = useRouter();
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const [checked, setChecked] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const [companies, setCompanies] = useState([]);
  const [here, setHere] = useState(null);
  const [choices, setChoices] = useState({});

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/email-sync/candidates', { credentials: 'same-origin', cache: 'no-store' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Could not load your mail documents.');
      setHere(new URLSearchParams(window.location.search).get('company'));
      setChoices(storedChoices());
      setCompanies(json.companies || []);
      setRows(json.candidates);
      setError('');
      window.dispatchEvent(new Event('docsnx:email-sync-changed'));
      // Everything pending starts ticked; the person unticks what to skip.
      setChecked(new Set(json.candidates.filter((c) => c.status === 'pending' && c.destinations.length).map((c) => c.id)));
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
  const locked = failed.filter((r) => isLockedNote(r.note));
  const manual = failed.filter((r) => !isLockedNote(r.note));
  // Rows with nowhere to go can only be dismissed: no tick, and Continue leaves them.
  const savable = pending.filter((r) => r.destinations.length > 0);
  const selected = savable.filter((r) => checked.has(r.id));

  const nameOf = (id) => (id ? companies.find((c) => c.id === id)?.name || 'Business' : 'Personal');
  const destinationOf = (r) => {
    if (r.id in choices && r.destinations.includes(choices[r.id])) return choices[r.id];
    return r.destinations.includes(here) ? here : r.destinations[0] ?? null;
  };
  const choose = (id, workspace) => setChoices((prev) => {
    const next = { ...prev, [id]: workspace };
    window.sessionStorage.setItem(CHOICE_KEY, JSON.stringify(next));
    return next;
  });
  const destinationField = (r) => (
    <Destination
      row={r}
      value={destinationOf(r)}
      nameOf={nameOf}
      showSingle={companies.length > 0}
      onChange={(workspace) => choose(r.id, workspace)}
    />
  );
  const settingsPath = here ? `/settings?company=${here}` : '/settings';

  // One workspace per scan: Power Scan files into the workspace it was opened
  // from. The first ticked document picks it; the rest stay on the list.
  const target = selected.length ? destinationOf(selected[0]) : null;
  const inWorkspace = selected.filter((r) => destinationOf(r) === target);

  const toggle = (id) => setChecked((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const allTicked = savable.length > 0 && selected.length === savable.length;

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
      if (savable.length === 0) return;
      setBusy(true);
      await post('/api/email-sync/dismiss', savable.map((r) => r.id)).catch(() => {});
      toast.success('Skipped. They will not be offered again.');
      setBusy(false);
      load();
      return;
    }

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
      const got = await downloadCandidate(r);
      if (got.reconnect) reconnect = true;
      if (got.file) items.push({ id: r.id, file: got.file });
    }
    toast.dismiss(toastId);

    if (reconnect) toast.error(RECONNECT_MESSAGE);
    if (items.length === 0) {
      setBusy(false);
      toast.error('Could not download those documents. Any that are gone are marked "add manually".');
      load();
      return;
    }

    // Unticked ones are the person's "no" — settle them. Ticked ones beyond this
    // batch (other workspace / over the scan limit) are NOT unticked, so they
    // stay pending for the next round.
    const unticked = savable.filter((r) => !checked.has(r.id)).map((r) => r.id);
    if (unticked.length) await post('/api/email-sync/dismiss', unticked).catch(() => {});
    window.dispatchEvent(new Event('docsnx:email-sync-changed'));

    if (left > 0) {
      toast.message(`${left} more ticked document${left === 1 ? '' : 's'} will stay here for the next round.`);
    }
    stashEmailImport(items);
    router.push(target ? `/business/${target}/documents/bulk-scan` : '/documents/bulk-scan');
  };

  const onDismiss = async (id) => {
    await post('/api/email-sync/dismiss', [id]).catch(() => {});
    load();
  };

  /** Yes to a locked PDF: the usual upload — password, AI scan, review, save. */
  const onSaveLocked = async (r) => {
    if (busy) return;
    setBusy(true);
    const toastId = toast.loading('Fetching the document…');
    const { file, reconnect } = await downloadCandidate(r);
    toast.dismiss(toastId);
    if (!file) {
      setBusy(false);
      toast.error(reconnect ? RECONNECT_MESSAGE : 'Could not download that document.');
      load();
      return;
    }
    stashPendingFiles([file], { emailCandidateId: r.id });
    router.push(utilityNavPath('/documents', destinationOf(r)));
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
        <Button variant="outline" size="sm" onClick={() => router.push(settingsPath)}>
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
            <Button variant="outline" size="sm" onClick={() => router.push(settingsPath)}>Manage email sync</Button>
          </div>
        </Card>
      )}

      {pending.length > 0 && (
        <>
          <div className="flex items-center justify-between">
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <Checkbox
                checked={allTicked}
                onCheckedChange={(v) => setChecked(v ? new Set(savable.map((r) => r.id)) : new Set())}
                aria-label="Select all"
              />
              {selected.length} of {savable.length} selected
            </label>
          </div>

          <div className="space-y-2">
            {pending.map((r) => (
              <Card key={r.id} className="p-3">
                <label className="flex cursor-pointer items-start gap-3">
                  <Checkbox checked={checked.has(r.id)} disabled={!r.destinations.length} onCheckedChange={() => toggle(r.id)} className="mt-1" aria-label={`Save ${r.filename}`} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 break-all font-medium">
                      <FileText className="size-4 shrink-0 text-muted-foreground" /> {r.filename}
                    </div>
                    <div className="break-words text-sm text-muted-foreground">{r.subject || '(no subject)'}</div>
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <span>{r.senderEmail || 'Unknown sender'}</span>
                      <span>{formatWhen(r.receivedAt)}</span>
                      {r.sizeBytes ? <span>{formatSize(r.sizeBytes)}</span> : null}
                    </div>
                  </div>
                </label>
                {/* Outside the label, so using the picker does not toggle the tick. */}
                <div className="mt-2 flex items-center justify-between gap-2 pl-7 text-xs text-muted-foreground">
                  {destinationField(r)}
                  {!r.destinations.length && (
                    <Button size="sm" variant="ghost" onClick={() => onDismiss(r.id)}>Dismiss</Button>
                  )}
                </div>
              </Card>
            ))}
          </div>
        </>
      )}

      {locked.length > 0 && (
        <div className="space-y-2">
          <h2 className="text-sm font-medium text-muted-foreground">Password-protected documents</h2>
          {locked.map((r) => (
            <Card key={r.id} className="flex flex-col gap-3 p-3 sm:flex-row sm:items-center">
              <div className="flex min-w-0 flex-1 items-start gap-3">
                <Lock className="mt-1 size-4 shrink-0 text-amber-500" />
                <div className="min-w-0 flex-1">
                  <div className="break-all font-medium">{r.filename}</div>
                  <div className="break-words text-sm text-muted-foreground">{r.subject || '(no subject)'} · {r.senderEmail || 'Unknown sender'}</div>
                  <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <span>{formatWhen(r.receivedAt)}</span>
                    {destinationField(r)}
                  </div>
                  <div className="mt-1 text-sm text-amber-600">Do you want to save it? You will be asked for its password.</div>
                </div>
              </div>
              <div className="flex shrink-0 justify-end gap-2">
                <Button size="sm" disabled={busy || !r.destinations.length} onClick={() => onSaveLocked(r)} aria-label={`Yes, save ${r.filename}`}>
                  Yes
                </Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => onDismiss(r.id)} aria-label={`No, dismiss ${r.filename}`}>
                  No
                </Button>
              </div>
            </Card>
          ))}
        </div>
      )}

      {manual.length > 0 && (
        <div className="space-y-2">
          <h2 className="text-sm font-medium text-muted-foreground">Needs adding manually</h2>
          {manual.map((r) => (
            <Card key={r.id} className="flex items-start gap-3 p-3">
              <AlertCircle className="mt-1 size-4 shrink-0 text-amber-500" />
              <div className="min-w-0 flex-1">
                <div className="break-all font-medium">{r.filename}</div>
                <div className="break-words text-sm text-muted-foreground">{r.subject || '(no subject)'} · {r.senderEmail || 'Unknown sender'}</div>
                <div className="mt-1 text-sm text-amber-600">{r.note || 'Unable to download this document — add it manually.'}</div>
              </div>
              <Button size="sm" variant="ghost" onClick={() => onDismiss(r.id)}>
                Dismiss
              </Button>
            </Card>
          ))}
        </div>
      )}

      {savable.length > 0 && (
        <div className="sticky bottom-3 flex justify-end">
          <Button onClick={onContinue} disabled={busy} className="shadow-lg">
            {busy ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
            {selected.length === 0
              ? 'Skip all'
              : `Continue with ${Math.min(inWorkspace.length, MAX_SCAN_FILES)}${companies.length ? ` to ${nameOf(target)}` : ''}`}
            {!busy && <ArrowRight className="ml-2 size-4" />}
          </Button>
        </div>
      )}
    </PageContainer>
  );
}
