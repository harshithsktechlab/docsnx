'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { AlertTriangle, ArrowRightLeft, Cloud, HardDrive, Loader2, ShieldCheck, Trash2, Unplug, X } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Progress } from '@/components/ui/progress';
import ConnectDialog, { fetchConnectOptions } from '@/app/components/ConnectDialog';
import MigrationLimitNotice from '@/app/components/MigrationLimitNotice';
import { IntegrationSection, ProviderCard, ProviderGrid, CardDetails } from '@/app/components/IntegrationSection';
import { offerFor } from '@/lib/connect/offer';
import { onedriveResult, DRIVE_CHECKBOX_LABEL } from '@/lib/googleConnectResults';
import { storagePressure } from '@/lib/storagePressure';
import { apiCall } from '@/lib/net/apiRequest';

const GB = 1024 * 1024 * 1024;
const formatGB = (bytes) => (Number.isFinite(bytes) ? `${(bytes / GB).toFixed(2)} GB` : 'unlimited');

const LABEL = { google_drive: 'Google Drive', onedrive: 'OneDrive' };
const CONNECT_PATH = { google_drive: '/api/auth/google', onedrive: '/api/auth/microsoft' };

function holdsText(holds) {
  const n = (holds?.documents || 0) + (holds?.stores || 0);
  if (!n) return null;
  return `${holds.documents} document${holds.documents === 1 ? '' : 's'} and ${holds.stores} record file${holds.stores === 1 ? '' : 's'}`;
}

function statusBadge(d) {
  if (!d.configured) return <Badge variant="muted">Not configured</Badge>;
  if (!d.connected) return <Badge variant="outline">Not connected</Badge>;
  if (!d.scopeOk) return <Badge variant="warning">Permission missing</Badge>;
  if (d.active && d.enabled) return <Badge variant="success">In use for new files</Badge>;
  if (d.active) return <Badge variant="warning">In use &mdash; paused</Badge>;
  return <Badge variant="secondary">Standby</Badge>;
}

/**
 * Where this workspace keeps its files: Google Drive or OneDrive.
 *
 * Personal picks one. A business company either follows Personal ("same as
 * Personal") or has its own. Files already stored stay on the drive they were
 * saved to and keep opening while that drive stays connected; only new files go
 * to the drive chosen here. `workspaceId` is the company this page is open in,
 * null for Personal.
 *
 * @param {{ workspaceId?: string | null, workspaceName?: string, googleQuota?: { currentBytes: number, limitBytes: number } | null, onChanged?: () => void }} props
 */
export default function StorageCard({ workspaceId = null, workspaceName = '', googleQuota = null, onChanged }) {
  const [status, setStatus] = useState(null);
  const [adminUrl, setAdminUrl] = useState(null);
  const [migration, setMigration] = useState(null);
  const [allowance, setAllowance] = useState(null);
  const [leftBehind, setLeftBehind] = useState(null);
  // Files a move left on an old drive: waiting for a decision, being deleted, or deleted.
  const [oldData, setOldData] = useState([]);
  const lastMigration = useRef(null);
  const lastOldData = useRef([]);
  const [busy, setBusy] = useState(null);
  // Set when this click can connect the mailbox in the same approval.
  const [dialog, setDialog] = useState(null);
  // Microsoft refused drive and mail together: offer the drive by itself.
  const [refused, setRefused] = useState(false);
  // A company that picked "different drive" but has none connected yet.
  const [wantsOwn, setWantsOwn] = useState(false);

  const q = workspaceId ? `?companyId=${encodeURIComponent(workspaceId)}` : '';

  const load = useCallback(async () => {
    try {
      const { json } = await apiCall(`/api/storage/connections${q}`);
      if (json?.success) { setStatus(json.storage); setAdminUrl(json.oneDriveAdminConsentUrl || null); setMigration(json.migration || null); setAllowance(json.allowance || null); setLeftBehind(json.leftBehind || null); setOldData(json.oldData || []); }
      else toast.error(json?.error || 'Could not load storage status.');
    } catch (err) {
      console.error('[storage] load threw', err);
      toast.error('Something went wrong while loading storage status.');
    }
  }, [q]);

  useEffect(() => { setStatus(null); setWantsOwn(false); load(); }, [load]);

  const moving = migration && (migration.status === 'running' || migration.status === 'queued');
  const deletingOld = oldData.some((c) => c.status === 'deleting');

  // While files are being moved the card follows along, and the status call also
  // restarts a move whose runner died with a server restart.
  useEffect(() => {
    if (!moving) return undefined;
    const timer = setInterval(load, 2000);
    return () => clearInterval(timer);
  }, [moving, load]);

  // Deleting the old copy is a background job too: follow it, and say how it ended.
  useEffect(() => {
    if (!deletingOld) return undefined;
    const timer = setInterval(load, 2000);
    return () => clearInterval(timer);
  }, [deletingOld, load]);

  useEffect(() => {
    const before = lastOldData.current;
    lastOldData.current = oldData;
    for (const c of oldData) {
      const was = before.find((b) => b.id === c.id);
      if (was?.status !== 'deleting') continue;
      if (c.status === 'deleted') { toast.success(`Old ${c.label} data was moved to its trash.`); onChanged?.(); }
      else if (c.status === 'ready' && c.error) toast.error(c.error);
      else if (c.status === 'unavailable') toast.error(c.error || 'The old data could not be deleted.');
    }
  }, [oldData, onChanged]);

  // Say how a move ended, once, when it was seen running.
  useEffect(() => {
    const previous = lastMigration.current;
    lastMigration.current = migration;
    if (!previous || !migration || previous.id !== migration.id) return;
    const wasMoving = previous.status === 'running' || previous.status === 'queued';
    if (!wasMoving) return;
    if (migration.status === 'done') {
      // With files left behind, the notice says what happened instead.
      if (!migration.deferredFiles) {
        toast.success(migration.movedFiles > 0
          ? 'All your files were moved. The originals are still in the previous drive: delete them under Old data when you are ready.'
          : 'Done. Nothing needed moving.');
      }
      onChanged?.();
    } else if (migration.status === 'partial' || migration.status === 'failed') {
      onChanged?.();
    }
  }, [migration, onChanged]);

  // The Microsoft callback returns here with ?onedrive=<status>.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const result = onedriveResult(params.get('onedrive'));
    if (!result) return;
    if (result.ok) toast.success(result.message);
    else toast.error(result.message);
    if (params.get('combined') === 'failed') setRefused(true);
    params.delete('combined');
    params.delete('onedrive');
    const rest = params.toString();
    window.history.replaceState(null, '', window.location.pathname + (rest ? `?${rest}` : ''));
  }, []);

  const changed = async () => { await load(); onChanged?.(); };

  const call = async (key, method, body, okText) => {
    setBusy(key);
    try {
      const { json } = await apiCall('/api/storage/connections', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ companyId: workspaceId, ...body }),
      });
      if (!json?.success) {
        if (json?.status === 'HAS_FILES') return json;
        toast.error(json?.message || json?.error || 'That change was not made.');
        return json;
      }
      if (okText) toast.success(okText);
      await changed();
      return json;
    } catch (err) {
      console.error('[storage] call threw', err);
      toast.error('Something went wrong. Nothing was changed.');
      return null;
    } finally {
      setBusy(null);
    }
  };

  if (!status) {
    return (
      <Card className="border-border/50 bg-card">
        <CardContent className="flex items-center justify-center p-8">
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        </CardContent>
      </Card>
    );
  }


  const isCompany = Boolean(workspaceId);
  const follows = isCompany && status.source === 'personal' && !wantsOwn;
  const activeDrive = status.drives.find((d) => d.active);
  const where = isCompany ? workspaceName || 'this company' : 'Personal';

  /** What a switch does to the files already stored, said before it happens. */
  const switchWarning = (toProvider) => {
    const old = status.drives.find((d) => d.provider !== toProvider && d.connected && holdsText(d.holds));
    if (!old) return null;
    return `${holdsText(old.holds)} on ${LABEL[old.provider]} will be moved to ${LABEL[toProvider]} automatically. `
      + `You can keep working while this happens. ${LABEL[old.provider]} stays connected afterwards so you can delete the old copy. `
      + (allowance ? `This switch can move up to ${formatGB(allowance.remainingBytes)}; anything over that stays in ${LABEL[old.provider]}. ` : '')
      + 'Your originals are left in that drive. Continue?';
  };

  const connect = async (provider) => {
    // Refreshing the sign-in of a drive on standby must not make it the active
    // drive again (that would also start a move). Only a drive that is not
    // connected at all is connected AS the new active drive.
    const standby = status.drives.some((d) => d.provider === provider && d.connected && !d.active);
    const warning = standby || !activeDrive || activeDrive.provider === provider ? null : switchWarning(provider);
    if (warning && !window.confirm(warning)) return;
    const params = new URLSearchParams({ returnTo: window.location.pathname + window.location.search });
    if (workspaceId) params.set('companyId', workspaceId);
    if (standby) params.set('activate', '0');
    const go = () => { window.location.href = `${CONNECT_PATH[provider]}?${params.toString()}`; };
    // Reconnecting a drive is only about the drive.
    if (status.drives.some((d) => d.provider === provider && d.connected)) { go(); return; }
    const vendor = provider === 'google_drive' ? 'google' : 'microsoft';
    const options = await fetchConnectOptions(workspaceId);
    if (!offerFor('storage', options?.[vendor]).mail) { go(); return; }
    setDialog({ vendor, adminConsentUrl: options.adminConsentUrl, returnTo: params.get('returnTo') });
  };

  /**
   * Switch to ANOTHER account of the same drive provider. The next sign-in
   * replaces this workspace's account and DocsNX copies the files across; the
   * old account stays connected so its files keep opening and can be deleted
   * afterwards. Personal Google Drive's original grant is parked the same way by
   * the server (legacyGoogleSwitch.ts).
   */
  const switchAccount = (d) => {
    if (moving) { toast.info('Your files are being moved. Switch account once that finishes.'); return; }
    const warning = `Switch ${d.label} to a different account?\n\n`
      + `Next you sign in with the new account. DocsNX then copies your files from ${d.accountEmail || 'the current account'} `
      + 'to it automatically. You can keep working, and the originals stay in the current account until you delete them under Old data.'
      + (allowance ? `\n\nThis switch can move up to ${formatGB(allowance.remainingBytes)}; anything over that stays in the current account.` : '')
      + '\n\nContinue?';
    if (!window.confirm(warning)) return;
    const params = new URLSearchParams({ returnTo: window.location.pathname + window.location.search, replace: '1' });
    if (workspaceId) params.set('companyId', workspaceId);
    window.location.href = `${CONNECT_PATH[d.provider]}?${params.toString()}`;
  };

  const connectOneDriveOnly = () => {
    const params = new URLSearchParams({ returnTo: window.location.pathname + window.location.search });
    if (workspaceId) params.set('companyId', workspaceId);
    window.location.href = `${CONNECT_PATH.onedrive}?${params.toString()}`;
  };

  const switchDrive = async (provider) => {
    const warning = switchWarning(provider);
    if (warning && !window.confirm(warning)) return;
    await call(`use:${provider}`, 'PUT', { action: 'use', provider }, `New files will go to ${LABEL[provider]}.`);
  };

  const retryMove = () => call('retry', 'PUT', { action: 'retry_migration' }, 'Trying again.');

  const deleteOld = async (c) => {
    const sure = window.confirm(
      `Move the ${c.files} old file${c.files === 1 ? '' : 's'} in ${c.label} to its trash?\n\n`
      + 'Your records keep opening from your new drive. You can restore these from the trash for a while, '
      + `and the space is freed when the trash in ${c.label} is emptied.`,
    );
    if (!sure) return;
    await call(`del:${c.id}`, 'PUT', { action: 'delete_old_data', cleanupId: c.id }, 'Deleting the old data in the background.');
  };
  const skipOld = (c) => call(`skip:${c.id}`, 'PUT', { action: 'skip_old_data', cleanupId: c.id });
  const dismissOld = (c) => call(`dismiss:${c.id}`, 'PUT', { action: 'dismiss_old_data', cleanupId: c.id });

  const pause = (d, enabled) => call(
    `pause:${d.provider}`, 'PATCH', { provider: d.provider, enabled },
    enabled ? `${d.label} resumed.` : `${d.label} paused.`,
  );

  const disconnect = async (d) => {
    if (moving) { toast.info('Your files are being moved. Disconnect once that finishes.'); return; }
    if (!window.confirm(`Disconnect ${d.label}? DocsNX will lose access to the account.`)) return;
    let res = await call(`disc:${d.provider}`, 'DELETE', { provider: d.provider }, `${d.label} disconnected.`);
    if (res?.status === 'HAS_FILES') {
      const sure = window.confirm(
        `${res.message} The files themselves stay in your ${d.label}. Disconnect anyway?`,
      );
      if (sure) res = await call(`disc:${d.provider}`, 'DELETE', { provider: d.provider, confirm: true }, `${d.label} disconnected.`);
    }
  };

  const chooseFollow = async () => {
    setWantsOwn(false);
    if (status.source === 'personal') return;
    await call('mode', 'PUT', { action: 'same_as_personal' }, 'This company now uses the same storage as Personal.');
  };

  const chooseOwn = async () => {
    const connected = status.drives.find((d) => d.connected && d.scopeOk && d.enabled)
      || status.drives.find((d) => d.connected && d.scopeOk);
    if (connected) {
      await switchDrive(connected.provider);
    } else {
      setWantsOwn(true);
    }
  };

  const personal = status.personal;
  const showDrives = !isCompany || !follows;

  return (
    <>
    <IntegrationSection
      id="drive-connection"
      icon={<HardDrive size={20} />}
      title="Drive connection"
      badge={<Badge variant="outline" className="normal-case">{where}</Badge>}
      description={(
        <span className="flex items-start gap-1.5">
          <ShieldCheck size={12} className="mt-0.5 shrink-0 text-emerald-400" />
          <span>
            Keep your records in your own Google Drive or OneDrive, encrypted so only you can read
            them. A connected drive also lifts your plan&apos;s storage limit.
          </span>
        </span>
      )}
    >
      <div className="flex flex-col gap-4 text-xs">
        {isCompany && (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Storage for this company">
            <label className={`flex items-start gap-3 rounded-xl border p-3 ${follows ? 'border-primary/60 bg-primary/5' : 'border-border'} ${!personal?.connected ? 'opacity-60' : 'cursor-pointer'}`}>
              <input
                type="radio"
                name="storage-source"
                className="mt-1"
                checked={follows}
                disabled={!personal?.connected || busy === 'mode'}
                onChange={chooseFollow}
              />
              <span className="flex flex-col gap-0.5">
                <span className="text-sm font-bold text-foreground">Same as Personal</span>
                <span className="text-muted-foreground">
                  {personal?.connected
                    ? `Uses ${LABEL[personal.provider]}${personal.accountEmail ? ` (${personal.accountEmail})` : ''}, in a separate folder for this company.`
                    : 'Connect a drive in Personal first to use this.'}
                </span>
              </span>
            </label>
            <label className={`flex items-start gap-3 rounded-xl border p-3 cursor-pointer ${!follows ? 'border-primary/60 bg-primary/5' : 'border-border'}`}>
              <input
                type="radio"
                name="storage-source"
                className="mt-1"
                checked={!follows}
                disabled={busy === 'mode' || (busy && busy.startsWith('use:'))}
                onChange={chooseOwn}
              />
              <span className="flex flex-col gap-0.5">
                <span className="text-sm font-bold text-foreground">Connect a different drive</span>
                <span className="text-muted-foreground">Google Drive or OneDrive, used only by this company.</span>
              </span>
            </label>
          </div>
        )}

        {/* Banners: a move in progress, a failed move, the limit notice and old data waiting for a decision. */}
        {refused && (
          <Alert variant="warning">
            <AlertTriangle size={14} />
            <AlertDescription className="flex flex-col gap-2 text-xs">
              <span>OneDrive and Outlook were not connected. You can connect OneDrive by itself, and Outlook later.</span>
              <span>
                <Button size="sm" variant="outline" onClick={connectOneDriveOnly} className="font-bold text-xs">
                  Connect OneDrive only
                </Button>
              </span>
            </AlertDescription>
          </Alert>
        )}

        {migration && (moving || migration.status === 'partial' || migration.status === 'failed') && (
          moving ? (
            <div className="flex flex-col gap-2 rounded-xl border border-primary/40 bg-primary/5 p-4" role="status" aria-live="polite">
              <p className="flex items-center gap-2 font-bold text-foreground">
                <Loader2 className="size-4 animate-spin" />
                {(() => {
                  const from = status.drives.filter((d) => d.connected && !d.active).map((d) => d.label).join(' and ')
                    || (activeDrive?.previousAccounts || []).map((p) => p.accountEmail || 'the previous account').join(' and ');
                  return `Moving your files${from ? ` from ${from}` : ''}${activeDrive ? ` to ${activeDrive.label}` : ''}`;
                })()}
              </p>
              {(() => {
                const total = migration.totalFiles || 0;
                const done = Math.min(migration.doneFiles || 0, total);
                const scanning = total === 0 && migration.processedStores === 0;
                const finishing = total > 0 && done >= total;
                const pct = total > 0 ? Math.round((done / total) * 100) : 0;
                return (
                  <>
                    <Progress value={scanning ? 5 : total > 0 ? pct : Math.round((migration.processedStores / Math.max(migration.totalStores, 1)) * 100)} />
                    <p className="flex flex-wrap items-baseline justify-between gap-x-3 font-bold text-foreground">
                      <span>
                        {scanning && 'Checking which files need to move…'}
                        {!scanning && total > 0 && !finishing && `Copying files: ${done} of ${total}`}
                        {!scanning && finishing && `All ${total} file${total === 1 ? '' : 's'} copied. Finishing up…`}
                        {!scanning && total === 0 && 'Updating your records…'}
                      </span>
                      {total > 0 && <span className="tabular-nums text-muted-foreground">{pct}%</span>}
                    </p>
                    {migration.failedStores > 0 && (
                      <p className="text-warning-text">
                        {migration.failedStores} folder{migration.failedStores === 1 ? '' : 's'} could not be moved so far. You can retry when this finishes.
                      </p>
                    )}
                  </>
                );
              })()}
              <p className="text-muted-foreground">
                You can keep working. Files keep opening while they move, and nothing is deleted from the previous
                drive. When this finishes you can choose to delete the old copy.
              </p>
            </div>
          ) : (
            <Alert variant={migration.status === 'failed' ? 'destructive' : 'warning'}>
              <AlertTriangle size={14} />
              <AlertDescription className="flex flex-col gap-2 text-xs">
                <span>
                  {migration.status === 'failed' ? 'Your files could not be moved.' : 'Some files could not be moved yet.'}{' '}
                  {migration.error || ''} Nothing was deleted: the files are still in your previous drive. Fix the problem above, then press Try again.
                </span>
                <span>
                  <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={retryMove} className="font-bold text-xs">
                    {busy === 'retry' ? <Loader2 className="size-4 animate-spin" /> : 'Try again'}
                  </Button>
                </span>
              </AlertDescription>
            </Alert>
          )
        )}

        {!moving && leftBehind && (
          <MigrationLimitNotice
            key={leftBehind.jobId}
            leftBehind={leftBehind}
            busy={busy}
            onSkip={() => call('skip', 'PUT', { action: 'dismiss_remaining' })}
            onMove={retryMove}
          />
        )}

        {!moving && oldData.map((c) => {
          const done = c.status === 'deleted';
          const running = c.status === 'deleting';
          const ready = c.status === 'ready';
          return (
            <div key={c.id} className="flex flex-col gap-2 rounded-xl border border-border bg-background/20 p-4" role="group" aria-label={`Old data in ${c.label}`}>
              <div className="flex items-start justify-between gap-2">
                <p className="flex items-center gap-2 text-sm font-bold text-foreground">
                  <Trash2 size={14} /> Old data in {c.label}
                </p>
                {(done || c.status === 'unavailable') && (
                  <button
                    type="button"
                    disabled={Boolean(busy)}
                    onClick={() => dismissOld(c)}
                    aria-label={`Close old data in ${c.label}`}
                    title="Close"
                    className="-m-1 rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                  >
                    {busy === `dismiss:${c.id}` ? <Loader2 className="size-4 animate-spin" /> : <X size={16} />}
                  </button>
                )}
              </div>
              <p className="text-muted-foreground leading-relaxed">
                {ready && `${c.files} file${c.files === 1 ? '' : 's'} were copied to your new drive and the originals are still in ${c.label}${c.accountEmail ? ` (${c.accountEmail})` : ''}. Delete them to free space; they go to that drive's trash.`}
                {running && `Moving the old files in ${c.label} to its trash…`}
                {done && `The old data in ${c.label} was moved to its trash${c.deletedAt ? ` on ${new Date(c.deletedAt).toLocaleDateString()}` : ''}.`}
                {c.status === 'unavailable' && (c.error || `DocsNX can no longer delete from ${c.label}.`)}
              </p>
              {ready && c.error && (
                <Alert variant="warning">
                  <AlertTriangle size={14} />
                  <AlertDescription className="text-xs">{c.error}</AlertDescription>
                </Alert>
              )}
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant={ready ? 'default' : 'outline'}
                  disabled={!ready || Boolean(busy)}
                  onClick={() => deleteOld(c)}
                  className={`font-bold text-xs ${ready ? '' : 'bg-muted text-muted-foreground'}`}
                >
                  {running || busy === `del:${c.id}` ? <Loader2 className="size-4 animate-spin" /> : 'Delete old data'}
                </Button>
                {ready && !c.skipped && (
                  <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => skipOld(c)} className="font-bold text-xs">
                    {busy === `skip:${c.id}` ? <Loader2 className="size-4 animate-spin" /> : 'Skip for now'}
                  </Button>
                )}
              </div>
            </div>
          );
        })}

        {showDrives && activeDrive && (
          <p className="flex flex-wrap items-center gap-x-1.5 text-muted-foreground">
            <span aria-hidden className="inline-block size-2 rounded-full bg-emerald-500" />
            <span>
              Using <span className="font-bold text-foreground">{activeDrive.label}</span> for new files.
              {status.drives.some((d) => d.connected && !d.active)
                ? ` ${status.drives.filter((d) => d.connected && !d.active).map((d) => d.label).join(' and ')} ${moving ? 'is being emptied.' : 'is on standby and still opens files saved there.'}`
                : ''}
            </span>
          </p>
        )}

        {showDrives && (
          <ProviderGrid>
            {[...status.drives].sort((a, b) => Number(b.active) - Number(a.active)).map((d) => {
              // Personal's Google grant keeps its quota on the tenant, not on a connection row.
              const quota = d.quota
                || (!isCompany && d.provider === 'google_drive' && googleQuota
                  ? { usageBytes: googleQuota.currentBytes, limitBytes: googleQuota.limitBytes }
                  : null);
              const pressure = d.connected && d.enabled && quota
                ? storagePressure({ currentBytes: quota.usageBytes, limitBytes: quota.limitBytes })
                : 'ok';
              const held = holdsText(d.holds);
              const standby = d.connected && !d.active;
              const usedPct = quota && Number.isFinite(quota.limitBytes) && quota.limitBytes > 0
                ? Math.min(100, Math.round((quota.usageBytes / quota.limitBytes) * 100))
                : 0;
              const previous = d.previousAccounts || [];
              const showAdminLink = d.provider === 'onedrive' && d.configured && !d.connected && adminUrl;
              // Open the Details when something in them needs attention.
              const needsAttention = (d.connected && !d.scopeOk) || previous.length > 0 || Boolean(held && !d.active) || Boolean(showAdminLink);
              const hasDetails = d.configured || previous.length > 0 || Boolean(held);

              return (
                <ProviderCard
                  key={d.provider}
                  icon={<Cloud size={16} />}
                  name={d.label}
                  status={statusBadge(d)}
                  dimmed={standby}
                  account={d.connected ? (d.accountEmail || 'unknown') : null}
                  accountHint={d.connected ? <>Records go to a <span className="font-mono">/DocsNX_Data</span> folder in that drive.</> : null}
                  footer={(
                    <>
                      {d.connected && d.scopeOk && !d.active && (
                        <Button
                          size="sm"
                          disabled={busy === `use:${d.provider}` || moving}
                          onClick={() => switchDrive(d.provider)}
                          className="font-bold text-xs"
                        >
                          {busy === `use:${d.provider}` ? <Loader2 className="size-4 animate-spin" /> : `Switch to ${d.label}`}
                        </Button>
                      )}
                      {d.connected && d.scopeOk && d.active && d.configured && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={Boolean(busy) || moving}
                          onClick={() => switchAccount(d)}
                          className="font-bold text-xs"
                        >
                          <ArrowRightLeft size={14} className="mr-1" />Switch {d.label} account
                        </Button>
                      )}
                      {(!d.connected || !d.scopeOk) && (
                        <Button
                          size="sm"
                          variant={d.connected ? 'outline' : 'default'}
                          disabled={!d.configured || Boolean(busy)}
                          onClick={() => connect(d.provider)}
                          className="font-bold text-xs"
                        >
                          {d.connected ? `Reconnect ${d.label}` : `Connect ${d.label}`}
                        </Button>
                      )}
                      {d.connected && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={Boolean(busy) || moving}
                          onClick={() => disconnect(d)}
                          className="ml-auto font-bold text-xs text-danger-action hover:bg-destructive/10"
                        >
                          {busy === `disc:${d.provider}` ? <Loader2 className="size-4 animate-spin" /> : <><Unplug size={14} className="mr-1" />Disconnect</>}
                        </Button>
                      )}
                    </>
                  )}
                >
                  <div className="flex flex-col gap-3 text-xs">
                    {!d.configured && (
                      <p className="text-muted-foreground">
                        {d.label} is not set up on this server yet. Ask your administrator to configure it.
                      </p>
                    )}

                    {!d.connected && d.configured && (
                      <p className="leading-relaxed text-muted-foreground">
                        Keep your records in your own {d.label}.
                        {d.provider === 'google_drive' && (
                          <> On Google&rsquo;s consent screen, tick{' '}
                            <span className="font-semibold text-foreground">&ldquo;{DRIVE_CHECKBOX_LABEL}&rdquo;</span>.
                            It is optional there, and without it nothing can be saved.</>
                        )}
                        {d.provider === 'onedrive' && (
                          <> Microsoft will ask to let DocsNX read and write your files. DocsNX only uses its own{' '}
                            <span className="font-mono">DocsNX_Data</span> folder.</>
                        )}
                      </p>
                    )}

                    {d.connected && !d.scopeOk && (
                      <Alert variant="destructive">
                        <AlertTriangle size={14} />
                        <AlertDescription className="text-xs">
                          {d.label} is linked without permission to store files, so records cannot be saved.
                          Reconnect it{d.provider === 'google_drive' ? <> and tick <span className="font-semibold">&ldquo;{DRIVE_CHECKBOX_LABEL}&rdquo;</span> on Google&rsquo;s consent screen</> : ' and accept the file access line'}.
                        </AlertDescription>
                      </Alert>
                    )}

                    {d.connected && d.enabled && quota && (
                      pressure === 'ok' ? (
                        <div className="flex flex-col gap-1.5">
                          <Progress value={usedPct} />
                          <p className="text-muted-foreground">
                            In use: {formatGB(quota.usageBytes)} of {formatGB(quota.limitBytes)}.
                          </p>
                        </div>
                      ) : (
                        <div className="flex flex-col gap-2">
                          <Progress value={usedPct} />
                          <Alert variant={pressure === 'full' ? 'destructive' : 'warning'}>
                            <AlertTriangle size={14} />
                            <AlertDescription className="text-xs">
                              Your {d.label} is {pressure === 'full' ? 'full' : 'almost full'}: {formatGB(quota.usageBytes)} of{' '}
                              {formatGB(quota.limitBytes)} used. Uploads are refused once it is full.
                            </AlertDescription>
                          </Alert>
                        </div>
                      )
                    )}

                    {held && d.active && (
                      <p className="text-muted-foreground">Holds {held}.</p>
                    )}

                    {hasDetails && (
                      <CardDetails summary="Details" defaultOpen={needsAttention}>
                        {previous.map((p) => {
                          const heldThere = holdsText(p.holds);
                          return (
                            <p key={p.accountEmail || 'previous'} className="leading-relaxed text-muted-foreground">
                              Previous account <span className="font-mono text-foreground">{p.accountEmail || 'unknown'}</span>:{' '}
                              {moving
                                ? 'your files are being moved from it.'
                                : heldThere
                                  ? `${heldThere} could not be moved yet and still open from there.`
                                  : 'stays connected until you delete its old data under Old data.'}
                            </p>
                          );
                        })}
                        {held && !d.active && (
                          <p className="text-muted-foreground">
                            {moving
                              ? `Moving ${held} to ${activeDrive?.label || 'the new drive'}.`
                              : `${held} saved here ${d.connected ? 'could not be moved yet and still open from here.' : 'cannot be opened until you reconnect it.'}`}
                          </p>
                        )}

                        {d.connected && d.active && (
                          <label className="flex items-center justify-between gap-4 rounded-lg border border-border p-3">
                            <span className="flex flex-col gap-0.5">
                              <span className="text-sm font-bold text-foreground">Use for new files</span>
                              <span className="text-muted-foreground">
                                Pause without disconnecting. New uploads then go to platform storage and your plan limit applies.
                              </span>
                            </span>
                            <Switch
                              checked={d.enabled}
                              disabled={busy === `pause:${d.provider}`}
                              onCheckedChange={(v) => pause(d, v)}
                            />
                          </label>
                        )}

                        {d.connected && d.provider === 'google_drive' && !standby && (
                          <p className="leading-relaxed text-muted-foreground">
                            On Google&rsquo;s consent screen, tick{' '}
                            <span className="font-semibold text-foreground">&ldquo;{DRIVE_CHECKBOX_LABEL}&rdquo;</span>.
                            It is optional there, and without it nothing can be saved.
                          </p>
                        )}
                        {d.connected && d.provider === 'onedrive' && !standby && (
                          <p className="leading-relaxed text-muted-foreground">
                            Microsoft will ask to let DocsNX read and write your files. DocsNX only uses its own{' '}
                            <span className="font-mono">DocsNX_Data</span> folder.
                          </p>
                        )}

                        {showAdminLink && (
                          <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
                            <p className="font-bold text-foreground">Work or school account?</p>
                            <p className="leading-relaxed text-muted-foreground">
                              If Microsoft says <span className="font-semibold text-foreground">&ldquo;Need admin approval&rdquo;</span>,
                              your organization only lets an admin approve new apps. Send your IT admin this link. They
                              approve DocsNX once, and everyone in the organization can then connect. Personal Microsoft
                              accounts (outlook.com, hotmail.com) need no approval.
                            </p>
                            <div className="flex flex-wrap items-center gap-2">
                              <input
                                readOnly
                                value={adminUrl}
                                onFocus={(e) => e.target.select()}
                                className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                                aria-label="Admin approval link"
                              />
                              <Button
                                size="sm"
                                variant="outline"
                                className="font-bold text-xs"
                                onClick={async () => {
                                  try { await navigator.clipboard.writeText(adminUrl); toast.success('Approval link copied.'); }
                                  catch { toast.error('Could not copy. Select the link and copy it.'); }
                                }}
                              >
                                Copy link
                              </Button>
                            </div>
                          </div>
                        )}

                        {d.connected && d.scopeOk && d.configured && (
                          <p className="text-xs text-muted-foreground">
                            Having trouble with this drive?{' '}
                            <button
                              type="button"
                              disabled={Boolean(busy)}
                              onClick={() => connect(d.provider)}
                              className="underline underline-offset-2 hover:text-foreground disabled:opacity-50"
                            >
                              Sign in again
                            </button>
                            {d.active ? '.' : ' (it stays on standby).'}
                          </p>
                        )}
                      </CardDetails>
                    )}
                  </div>
                </ProviderCard>
              );
            })}
          </ProviderGrid>
        )}

        {!isCompany && (
          <p className="text-muted-foreground leading-relaxed">
            Changing drive moves your saved files to the new one, within your data migration limit.
            Anything not moved keeps opening while the old drive stays connected, and the old drive
            stays connected after a move so you can choose to delete the old copy.
            {allowance ? ` Each switch can move ${formatGB(allowance.freeBytes)} free.` : ''}
            {allowance?.extraLeftBytes > 0 ? ` Extra migration left: ${formatGB(allowance.extraLeftBytes)}.` : ''}
          </p>
        )}
      </div>
    </IntegrationSection>
    {dialog && <ConnectDialog {...dialog} companyId={workspaceId} onClose={() => setDialog(null)} />}
    </>
  );
}
