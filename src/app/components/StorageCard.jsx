'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { AlertTriangle, Cloud, HardDrive, Loader2, ShieldCheck, Unplug } from 'lucide-react';
import {
  Card, CardContent, CardDescription, CardHeader, CardTitle,
} from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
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
  return <Badge variant="secondary">Connected</Badge>;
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
  const [busy, setBusy] = useState(null);
  // A company that picked "different drive" but has none connected yet.
  const [wantsOwn, setWantsOwn] = useState(false);

  const q = workspaceId ? `?companyId=${encodeURIComponent(workspaceId)}` : '';

  const load = useCallback(async () => {
    try {
      const { json } = await apiCall(`/api/storage/connections${q}`);
      if (json?.success) setStatus(json.storage);
      else toast.error(json?.error || 'Could not load storage status.');
    } catch (err) {
      console.error('[storage] load threw', err);
      toast.error('Something went wrong while loading storage status.');
    }
  }, [q]);

  useEffect(() => { setStatus(null); setWantsOwn(false); load(); }, [load]);

  // The Microsoft callback returns here with ?onedrive=<status>.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const result = onedriveResult(params.get('onedrive'));
    if (!result) return;
    if (result.ok) toast.success(result.message);
    else toast.error(result.message);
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

  /** What a switch leaves behind, said before it happens. */
  const switchWarning = (toProvider) => {
    const old = status.drives.find((d) => d.provider !== toProvider && d.connected && holdsText(d.holds));
    if (!old) return null;
    return `${holdsText(old.holds)} stay on ${LABEL[old.provider]} and keep opening while it stays connected. `
      + `Files you save from now on go to ${LABEL[toProvider]}. Continue?`;
  };

  const connect = (provider) => {
    const warning = !activeDrive || activeDrive.provider === provider ? null : switchWarning(provider);
    if (warning && !window.confirm(warning)) return;
    const params = new URLSearchParams({ returnTo: window.location.pathname + window.location.search });
    if (workspaceId) params.set('companyId', workspaceId);
    window.location.href = `${CONNECT_PATH[provider]}?${params.toString()}`;
  };

  const useDrive = async (provider) => {
    const warning = switchWarning(provider);
    if (warning && !window.confirm(warning)) return;
    await call(`use:${provider}`, 'PUT', { action: 'use', provider }, `New files will go to ${LABEL[provider]}.`);
  };

  const pause = (d, enabled) => call(
    `pause:${d.provider}`, 'PATCH', { provider: d.provider, enabled },
    enabled ? `${d.label} resumed.` : `${d.label} paused.`,
  );

  const disconnect = async (d) => {
    if (!window.confirm(`Disconnect ${d.label}? DocsNX will lose access to the account.`)) return;
    let res = await call(`disc:${d.provider}`, 'DELETE', { provider: d.provider }, `${d.label} disconnected.`);
    if (res?.status === 'HAS_FILES') {
      const sure = window.confirm(
        `${d.label} still holds ${holdsText(res.holds)} saved from this workspace. They cannot be opened `
        + `until you reconnect it. The files themselves stay in your ${d.label}. Disconnect anyway?`,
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
      await useDrive(connected.provider);
    } else {
      setWantsOwn(true);
    }
  };

  const personal = status.personal;
  const showDrives = !isCompany || !follows;

  return (
    <Card className="border-border/50 bg-card backdrop-blur shadow-glass animate-fade-in">
      <CardHeader>
        <div className="flex flex-col gap-1.5">
          <CardTitle className="text-lg font-bold text-primary flex items-center gap-2">
            <HardDrive size={18} />
            <span>Storage &mdash; {where}</span>
          </CardTitle>
          <CardDescription className="text-xs flex items-center gap-1.5">
            <ShieldCheck size={12} className="text-emerald-400 shrink-0" />
            <span>
              Keep your records in your own Google Drive or OneDrive, encrypted so only you can read
              them. A connected drive also lifts your plan&apos;s storage limit.
            </span>
          </CardDescription>
        </div>
      </CardHeader>

      <CardContent className="flex flex-col gap-4 text-xs">
        {isCompany && (
          <div className="flex flex-col gap-2" role="radiogroup" aria-label="Storage for this company">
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

        {showDrives && status.drives.map((d) => {
          // Personal's Google grant keeps its quota on the tenant, not on a connection row.
          const quota = d.quota
            || (!isCompany && d.provider === 'google_drive' && googleQuota
              ? { usageBytes: googleQuota.currentBytes, limitBytes: googleQuota.limitBytes }
              : null);
          const pressure = d.connected && d.enabled && quota
            ? storagePressure({ currentBytes: quota.usageBytes, limitBytes: quota.limitBytes })
            : 'ok';
          const held = holdsText(d.holds);
          return (
            <div key={d.provider} className="flex flex-col gap-3 rounded-xl border border-border bg-background/20 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-sm font-bold text-foreground">
                  <Cloud size={14} /> {d.label}
                </span>
                {statusBadge(d)}
              </div>

              {!d.configured && (
                <p className="text-muted-foreground">
                  {d.label} is not set up on this server yet. Ask your administrator to configure it.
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

              {d.connected && (
                <p className="text-muted-foreground leading-relaxed">
                  Linked account: <span className="font-mono text-foreground">{d.accountEmail || 'unknown'}</span>.
                  Records go to a <span className="font-mono">/DocsNX_Data</span> folder in that drive.
                </p>
              )}

              {d.connected && d.enabled && quota && (
                pressure === 'ok' ? (
                  <p className="text-muted-foreground">
                    In use: {formatGB(quota.usageBytes)} of {formatGB(quota.limitBytes)}.
                  </p>
                ) : (
                  <Alert variant={pressure === 'full' ? 'destructive' : 'warning'}>
                    <AlertTriangle size={14} />
                    <AlertDescription className="text-xs">
                      Your {d.label} is {pressure === 'full' ? 'full' : 'almost full'}: {formatGB(quota.usageBytes)} of{' '}
                      {formatGB(quota.limitBytes)} used. Uploads are refused once it is full.
                    </AlertDescription>
                  </Alert>
                )
              )}

              {held && !d.active && (
                <p className="text-muted-foreground">
                  Previous drive: {held} saved here stay here
                  {d.connected ? ' and keep opening while it stays connected.' : ', and cannot be opened until you reconnect it.'}
                </p>
              )}
              {held && d.active && (
                <p className="text-muted-foreground">Holds {held}.</p>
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

              {d.provider === 'google_drive' && (
                <p className="text-muted-foreground leading-relaxed">
                  On Google&rsquo;s consent screen, tick{' '}
                  <span className="font-semibold text-foreground">&ldquo;{DRIVE_CHECKBOX_LABEL}&rdquo;</span>.
                  It is optional there, and without it nothing can be saved.
                </p>
              )}
              {d.provider === 'onedrive' && (
                <p className="text-muted-foreground leading-relaxed">
                  Microsoft will ask to let DocsNX read and write your files. DocsNX only uses its own{' '}
                  <span className="font-mono">DocsNX_Data</span> folder.
                </p>
              )}

              <div className="flex flex-wrap gap-2">
                {d.connected && d.scopeOk && !d.active && (
                  <Button
                    size="sm"
                    disabled={busy === `use:${d.provider}`}
                    onClick={() => useDrive(d.provider)}
                    className="font-bold text-xs"
                  >
                    {busy === `use:${d.provider}` ? <Loader2 className="size-4 animate-spin" /> : `Use ${d.label} for new files`}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant={d.connected ? 'outline' : 'default'}
                  disabled={!d.configured || Boolean(busy)}
                  onClick={() => connect(d.provider)}
                  className="font-bold text-xs"
                >
                  {d.connected ? `Reconnect ${d.label}` : `Connect ${d.label}`}
                </Button>
                {d.connected && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={Boolean(busy)}
                    onClick={() => disconnect(d)}
                    className="font-bold text-xs text-danger-action hover:bg-destructive/10"
                  >
                    {busy === `disc:${d.provider}` ? <Loader2 className="size-4 animate-spin" /> : <><Unplug size={14} className="mr-1" />Disconnect</>}
                  </Button>
                )}
              </div>
            </div>
          );
        })}

        {!isCompany && (
          <p className="text-muted-foreground leading-relaxed">
            Changing drive never moves what is already saved. Existing files stay where they are and
            keep opening while that drive stays connected; new files go to the drive in use.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
