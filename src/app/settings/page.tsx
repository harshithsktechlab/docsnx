'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  Loader2,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  AlertTriangle,
} from 'lucide-react';
import { toast } from 'sonner';
import { clientGetMe } from '@/lib/clientAuth';
import { setFlash } from '@/lib/flashToast';
import { erasureConfirmMatches, erasureConfirmSpec } from '@/lib/account/erasureConfirm';
// Toast the outcome of the OAuth round-trip, which comes back as ?google=<status>.
// Shared with the onboarding wizard, which starts the same flow.
import { connectResult } from '@/lib/googleConnectResults';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import PageContainer from '@/app/components/PageContainer';
import AccountSettings from '@/app/components/AccountSettings';
import WorkspaceNamesSettings from '@/app/components/WorkspaceNamesSettings';
import EmailSyncCard from '@/app/components/EmailSyncCard';
import StorageCard from '@/app/components/StorageCard';
import { activeCompanyFrom } from '@/lib/workspaceNav';
import { apiCall } from '@/lib/net/apiRequest';


interface GoogleIntegration {
  provider: string;
  configured: boolean;
  connected: boolean;
  enabled: boolean;
  /** False when the grant was given without the Drive checkbox ticked. */
  scopeOk: boolean;
  accountEmail: string | null;
  folderName: string;
  driveQuota: { currentBytes: number; limitBytes: number } | null;
  planStorage: { currentBytes: number; limitBytes: number };
}

const GB = 1024 * 1024 * 1024;

function formatGB(bytes: number): string {
  if (!Number.isFinite(bytes)) return 'unlimited';
  return `${(bytes / GB).toFixed(2)} GB`;
}

export default function SettingsPage() {
  const router = useRouter();

  const [loading, setLoading] = useState(true);
  const [member, setMember] = useState<any | null>(null);
  // The signed-in person, for the editable Account section (admins and members).
  const [meUser, setMeUser] = useState<any | null>(null);
  const [integration, setIntegration] = useState<GoogleIntegration | null>(null);

  // Account erasure. `workspaceName` (and the admin's mobile number, from
  // `meUser`) is what the admin has to type back, so it has to come from the
  // server rather than anything the form remembers.
  const [workspaceName, setWorkspaceName] = useState('');
  const [deleteInput, setDeleteInput] = useState('');
  const [deleting, setDeleting] = useState(false);

  /**
   * ── FOUR ERASURES, ONE DIALOG ────────────────────────────────────────────
   *
   * `target` is which one is being confirmed, or null for none:
   *
   *   { kind: 'all' }                       the whole tenant — DELETE /api/account/delete
   *   { kind: 'personal' }                  the household   — POST /api/account/erase
   *   { kind: 'business' }                  every company   — POST /api/account/erase
   *   { kind: 'company', id, name }         one company     — DELETE /api/companies/<id>
   *
   * One dialog rather than four, because the GUARD is the same shape in all
   * four — type a given string back — and four copies of an irreversible confirmation
   * is four places for one of them to lose its guard. What differs is the copy
   * and the endpoint, and both are derived from `target`.
   */
  const [target, setTarget] = useState<
    | null
    | { kind: 'all' | 'personal' | 'business' }
    | { kind: 'company'; id: string; name: string }
  >(null);

  const [accountType, setAccountType] = useState<string>('personal');
  const [companies, setCompanies] = useState<Array<{ id: string; name: string }>>([]);
  // The workspace Settings was opened from (`?company=`), null for Personal.
  // Documents approved from a synced mailbox are filed there.
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);

  const loadIntegration = useCallback(async () => {
    try {
      const { json: data } = await apiCall('/api/tenants/integrations/google');
      if (data.success) setIntegration(data.integration);
      else toast.error(data.error || 'Could not load integration status.');
    } catch (err) {
      // Transport failures are values now, not throws — `apiCall` and
      // `postUpload` return them. So reaching this catch means a bug in the
      // block above, and calling that a network error sent people to check
      // a connection that was working.
      console.error('[settings] handler threw', err);
      toast.error('Something went wrong while loading integration status. Please try again.');
    }
  }, []);

  /**
   * Two settings pages behind one route.
   *
   * The workspace half — the Drive grant and the erase-everything button — is a
   * tenant admin's, and always was. A member used to be bounced to /dashboard
   * outright, which is fine until the plan lapses: /dashboard is locked then, so
   * bouncing them here would have left the one page they are told they can still
   * open sending them somewhere they cannot go.
   *
   * So a member is let in and shown their own account instead: no integration
   * calls, no danger zone. The API is still the real gate — /api/tenants/
   * integrations/google and /api/account/delete both answer 403 to a member
   * regardless of what this renders.
   */
  useEffect(() => {
    (async () => {
      const me = await clientGetMe();
      if (!me.success) {
        router.push('/login');
        return;
      }
      // The platform role has its own console at /admin/settings.
      if (me.user?.role === 'SUPER_ADMIN') {
        router.push('/admin/settings');
        return;
      }
      setMeUser(me.user);
      setWorkspaceName(me.user?.tenant?.name || '');
      setAccountType(me.user?.tenant?.accountType || 'personal');
      setCompanies(Array.isArray(me.companies) ? me.companies : []);
      setWorkspaceId(activeCompanyFrom('/settings', window.location.search, me.companies));
      if (me.user?.role !== 'TENANT_ADMIN') {
        setMember({ ...me.user, planStatus: me.planStatus || null });
        setLoading(false);
        return;
      }
      await loadIntegration();
      setLoading(false);
    })();
  }, [router, loadIntegration]);

  // The OAuth callback redirects back here with ?google=<status>; report it once
  // and clean the URL. Read from the location directly so the page does not need
  // a Suspense boundary for useSearchParams().
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const status = params.get('google');
    const result = connectResult(status);
    if (!result) return;
    if (result.ok) toast.success(result.message);
    else toast.error(result.message);
    // Only `google` is cleaned off. `?company=` is the workspace this page was
    // opened from — the shell reads it to keep the chip and the rail on that
    // company — and a bare `/settings` here would drop the user back into
    // Personal on the way home from Google's consent screen.
    params.delete('google');
    const rest = params.toString();
    router.replace(rest ? `/settings?${rest}` : '/settings');
  }, [router]);

  // After a save in the Account section: pull the fresh name / photo so this
  // page and the header (which refetches on focus and navigation) agree.
  const refreshMe = useCallback(async () => {
    const me = await clientGetMe();
    if (!me.success) return;
    setMeUser(me.user);
    setMember((prev: any) => (prev ? { ...me.user, planStatus: prev.planStatus } : prev));
    window.dispatchEvent(new Event('docsnx:me-changed'));
  }, []);


  /**
   * What the admin must type, per target.
   *
   * The workspace-level erasures (all / personal / business) confirm on the
   * admin's own MOBILE NUMBER — short and numeric, unlike a long workspace name
   * with a curly apostrophe on a phone keyboard. An admin with no number on file
   * falls back to the workspace name (see erasureConfirm.ts).
   *
   * The company erasure confirms on the COMPANY's name: typing the workspace
   * name or your own number to delete one company inside it is the kind of
   * muscle memory that erases the wrong thing.
   */
  const confirmSpec = target?.kind === 'company'
    ? { by: 'name' as const, display: target.name }
    : erasureConfirmSpec(meUser, workspaceName);
  const targetConfirmName = confirmSpec.display;
  const confirmMatches = target?.kind === 'company'
    ? deleteInput.trim() === target.name.trim()
    : erasureConfirmMatches(deleteInput, meUser, workspaceName);

  const handleErase = async () => {
    if (!target) return;
    setDeleting(true);
    try {
      const request = target.kind === 'all'
        ? { url: '/api/account/delete', method: 'DELETE', body: { confirm: deleteInput } }
        : target.kind === 'company'
          ? { url: `/api/companies/${target.id}`, method: 'DELETE', body: { confirm: deleteInput } }
          : { url: '/api/account/erase', method: 'POST', body: { target: target.kind, confirm: deleteInput } };

      const { res, json: data } = await apiCall(request.url, {
        method: request.method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request.body),
      });
      if (!res.ok || !data.success) {
        toast.error(typeof data.error === 'string' ? data.error : 'Could not complete the deletion.');
        return;
      }

      // Reported rather than swallowed: a Drive failure never blocks the
      // erasure, but the admin is the only person who can remove what we could
      // not, and they will not go looking unless told.
      const driveNote = Array.isArray(data.driveFailures) && data.driveFailures.length > 0
        ? ' Some files could not be removed from your Google Drive: '
          + `${data.driveFailures.join(', ')}. Please delete them yourself.`
        : '';

      // ── SAID TO THE NEXT PAGE, NOT THIS ONE ───────────────────────────────
      // Both branches end in a HARD navigation, which unmounts this page and
      // the root <Toaster/> with it before a toast raised here has painted a
      // single frame. The erasure confirmation was therefore never seen: the
      // admin landed on /login with no word that it had worked. A flash is
      // written to sessionStorage, which survives a same-origin reload, and
      // Shell's useFlashToast raises it on arrival (src/lib/flashToast.ts).
      // One slot, so the Drive warning rides in the same sentence and colours
      // the whole message — "deleted, but…" is one fact, not two.
      if (target.kind === 'all') {
        // The server has already cleared the session cookie; a hard navigation
        // drops every bit of workspace state this tab still holds in memory.
        setFlash({
          message: `Your account and all its data have been permanently erased.${driveNote}`,
          type: driveNote ? 'warning' : 'success',
          pin: '/login',
          tag: 'account-erased',
          duration: driveNote ? 12000 : 8000,
        });
        window.location.href = '/login';
        return;
      }

      // The session survives a PARTIAL erasure, but the workspace switcher, the
      // nav and every cached list still describe the half that is now gone. A
      // hard reload is the honest way back to a consistent screen.
      setFlash({
        message: `${typeof data.message === 'string' ? data.message : 'Deleted permanently.'}${driveNote}`,
        type: driveNote ? 'warning' : 'success',
        pin: '/settings',
        tag: 'partial-erased',
        duration: driveNote ? 12000 : undefined,
      });
      window.location.href = '/settings';
    } catch (err) {
      // Transport failures are values now, not throws — `apiCall` and
      // `postUpload` return them. So reaching this catch means a bug in the
      // block above, and calling that a network error sent people to check
      // a connection that was working.
      console.error('[settings] handler threw', err);
      toast.error('Something went wrong while deleting. Please try again.');
    } finally {
      setDeleting(false);
    }
  };


  if (loading) {
    return (
      <div className="flex items-center justify-center py-24">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (member) {
    return (
      <PageContainer width="form" className="pb-12">
        <div className="flex flex-col gap-1.5 animate-fade-in">
          <h1 className="text-3xl font-extrabold tracking-tight text-foreground flex items-center gap-2">
            <SlidersHorizontal className="text-primary w-8 h-8" />
            <span>Settings</span>
          </h1>
          <p className="text-muted-foreground text-sm">
            Your account in {workspaceName || 'this workspace'}
          </p>
        </div>

        {/* Keyed on the user so a refetch after a save resets the form's
            baseline to what the server now holds. */}
        <AccountSettings
          key={`${meUser?.id}:${meUser?.name}:${meUser?.email}:${meUser?.phoneNumber}`}
          user={meUser || member}
          workspaceName={workspaceName}
          onChanged={refreshMe}
        />

        {/* Each person connects their own mailbox, so members get it too. */}
        <EmailSyncCard workspaceId={workspaceId} />

        <section className="rounded-2xl border border-border/50 bg-card backdrop-blur shadow-glass p-6 flex flex-col gap-1 animate-fade-in">
          <h2 className="text-lg font-bold text-foreground">Workspace settings</h2>
          <p className="text-xs text-muted-foreground">
            Storage (Google Drive or OneDrive) and workspace deletion are managed by your workspace admin.
            {member.planStatus?.admin?.name ? ` Ask ${member.planStatus.admin.name} if you need a change.` : ''}
          </p>
        </section>
      </PageContainer>
    );
  }


  return (
    <PageContainer width="form" className="pb-12">
      <div className="flex flex-col gap-1.5 animate-fade-in">
        <h1 className="text-3xl font-extrabold tracking-tight text-foreground flex items-center gap-2">
          <SlidersHorizontal className="text-primary w-8 h-8" />
          <span>Settings</span>
        </h1>
        <p className="text-muted-foreground text-sm">
          Manage integrations and preferences for your workspace
        </p>
      </div>

      <Tabs defaultValue="integrations" className="w-full space-y-6">
        <TabsList className="grid w-full max-w-xs grid-cols-2">
          <TabsTrigger value="integrations">Integrations</TabsTrigger>
          <TabsTrigger value="account">Account</TabsTrigger>
        </TabsList>

        <TabsContent value="integrations" className="space-y-10">
          {/* Personal picks Google Drive or OneDrive; a company follows Personal or has its own. */}
          <StorageCard
            key={workspaceId || 'personal'}
            workspaceId={workspaceId}
            workspaceName={companies.find((c) => c.id === workspaceId)?.name || ''}
            googleQuota={integration?.driveQuota ?? null}
            onChanged={loadIntegration}
          />

          <EmailSyncCard workspaceId={workspaceId} />
        </TabsContent>

        {/* The whole page already redirects anyone who is not a TENANT_ADMIN,
            so this tab is admin-only by construction. The API check is still
            the real gate. */}
        <TabsContent value="account" className="space-y-6">
          {meUser && (
            <WorkspaceNamesSettings
              accountType={accountType}
              tenant={meUser.tenant}
              companies={companies}
              onChanged={refreshMe}
            />
          )}
          {meUser && (
            <AccountSettings
              key={`${meUser.id}:${meUser.name}:${meUser.email}:${meUser.phoneNumber}`}
              user={meUser}
              workspaceName={workspaceName}
              onChanged={refreshMe}
            />
          )}
          <Card className="border-destructive/40 bg-destructive/5 backdrop-blur shadow-glass animate-fade-in">
            <CardHeader>
              <CardTitle className="text-lg font-bold text-danger-text flex items-center gap-2">
                <AlertTriangle size={18} />
                <span>Danger zone</span>
              </CardTitle>
              <CardDescription className="text-xs">
                Deleting your account is permanent. There is no undo and no backup.
              </CardDescription>
            </CardHeader>

            <CardContent className="flex flex-col gap-4 text-xs">
              <div className="rounded-xl border border-border bg-background/20 p-4 flex flex-col gap-2">
                <p className="text-sm font-bold text-foreground">What gets erased</p>
                <p className="text-muted-foreground leading-relaxed">
                  Every document, record, password, user and audit entry in this
                  workspace &mdash; from our database <span className="font-bold">and</span> from
                  the <span className="font-mono">/{integration?.folderName || 'DocsNX_Data'}</span>{' '}
                  folder in your connected drives (Google Drive or OneDrive). Drive files are deleted outright, not sent
                  to its bin, and we remove our access to your drive accounts.{' '}
                  <span className="font-bold text-foreground">
                    We keep no backup, so we cannot restore any of it later.
                  </span>
                </p>
              </div>

              <div className="rounded-xl border border-border bg-background/20 p-4 flex flex-col gap-2">
                <p className="text-sm font-bold text-foreground">What we keep</p>
                <p className="text-muted-foreground leading-relaxed">
                  A minimal record of each user of this workspace &mdash; name, phone number and
                  email address &mdash; and nothing else. It is kept as the record that the
                  erasure happened, and it does not stop you signing up again.
                </p>
              </div>
            </CardContent>

            <CardFooter className="pt-2">
              <Button
                variant="destructive"
                onClick={() => {
                  setDeleteInput('');
                  setTarget({ kind: 'all' });
                }}
                disabled={deleting}
                className="font-bold h-10 px-5 text-xs flex items-center gap-2"
              >
                <Trash2 size={14} />
                <span>Delete the entire account</span>
              </Button>
            </CardFooter>
          </Card>

          {/*
            ── DELETING HALF AN ACCOUNT ────────────────────────────────────────
            Only offered to an account that HAS both halves. On a personal-only
            tenant "delete the business account" would delete nothing and report
            success, which an admin would reasonably read as their companies
            being gone; and erasing the personal half of a personal-only tenant
            is the whole-account deletion above, which someone who means it
            should reach deliberately rather than sideways. The API refuses both
            with a 409 regardless — this is what stops them being offered.
          */}
          {accountType === 'both' && (
            <Card className="border-destructive/40 bg-destructive/5 backdrop-blur shadow-glass animate-fade-in">
              <CardHeader>
                <CardTitle className="text-lg font-bold text-danger-text flex items-center gap-2">
                  <AlertTriangle size={18} />
                  <span>Delete one account</span>
                </CardTitle>
                <CardDescription className="text-xs">
                  Keep one half of {workspaceName} and erase the other. Permanent, with no backup.
                </CardDescription>
              </CardHeader>

              <CardContent className="flex flex-col gap-3 text-xs">
                <div className="rounded-xl border border-border bg-background/20 p-4 flex flex-col gap-2">
                  <p className="text-sm font-bold text-foreground">Personal account</p>
                  <p className="text-muted-foreground leading-relaxed">
                    Erases every personal record, password, to-do and contact, and removes every
                    user added to the personal account. Your companies, their records and their
                    people are untouched. You keep your own login.
                  </p>
                  <Button
                    variant="destructive"
                    onClick={() => { setDeleteInput(''); setTarget({ kind: 'personal' }); }}
                    disabled={deleting}
                    className="font-bold h-9 px-4 text-xs flex items-center gap-2 self-start"
                  >
                    <Trash2 size={13} />
                    <span>Delete the personal account</span>
                  </Button>
                </div>

                <div className="rounded-xl border border-border bg-background/20 p-4 flex flex-col gap-2">
                  <p className="text-sm font-bold text-foreground">Business account</p>
                  <p className="text-muted-foreground leading-relaxed">
                    Erases <span className="font-bold text-foreground">every</span> company
                    {companies.length > 0 && <> ({companies.map((c) => c.name).join(', ')})</>}, all
                    of their records, and the employees who worked only on them. Your personal account is
                    untouched.
                  </p>
                  <Button
                    variant="destructive"
                    onClick={() => { setDeleteInput(''); setTarget({ kind: 'business' }); }}
                    disabled={deleting}
                    className="font-bold h-9 px-4 text-xs flex items-center gap-2 self-start"
                  >
                    <Trash2 size={13} />
                    <span>Delete the business account</span>
                  </Button>
                </div>

                {companies.length > 0 && (
                  <div className="rounded-xl border border-border bg-background/20 p-4 flex flex-col gap-2">
                    <p className="text-sm font-bold text-foreground">A single company</p>
                    <p className="text-muted-foreground leading-relaxed">
                      Erases that company&rsquo;s records and its folder on your Google Drive or OneDrive, and
                      removes the users who worked on no other company. The rest of the business
                      account carries on.
                    </p>
                    <div className="flex flex-col gap-2">
                      {companies.map((company) => (
                        <div
                          key={company.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/30 px-3 py-2"
                        >
                          <span className="truncate text-sm font-bold text-foreground">
                            {company.name}
                          </span>
                          <Button
                            variant="destructive"
                            onClick={() => {
                              setDeleteInput('');
                              setTarget({ kind: 'company', id: company.id, name: company.name });
                            }}
                            disabled={deleting}
                            className="h-8 px-3 text-2xs font-bold flex items-center gap-1.5"
                          >
                            <Trash2 size={12} />
                            <span>Delete</span>
                          </Button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          )}
        </TabsContent>
      </Tabs>

      {/*
        ── ONE CONFIRMATION, FOUR SCOPES ──────────────────────────────────────
        The button stays disabled until the admin's mobile number (workspace name if
        none on file; the company's name for a company) is typed back — the same
        check every one of the four APIs enforces independently. Load-bearing
        rather than ceremonial: each of these is irreversible, none has a backup
        to restore from, and each destroys data in a third party's storage.

        The company scope confirms on the COMPANY's name, not the workspace's, so
        the muscle memory of typing the workspace name cannot erase the wrong
        thing.
      */}
      <Dialog
        open={target !== null}
        onOpenChange={(open) => {
          if (deleting) return;
          if (!open) { setTarget(null); setDeleteInput(''); }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {target?.kind === 'company'
                ? `Delete ${target.name} permanently?`
                : target?.kind === 'personal'
                  ? 'Delete the personal account permanently?'
                  : target?.kind === 'business'
                    ? 'Delete the business account permanently?'
                    : 'Delete this account permanently?'}
            </DialogTitle>
            <DialogDescription className="text-xs">
              This cannot be undone, and we keep no backup to restore from.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-4 py-4 text-xs text-muted-foreground">
            <Alert variant="destructive">
              <AlertTriangle size={14} />
              <AlertDescription className="text-xs">
                {target?.kind === 'company' ? (
                  <>
                    Every record, password, to-do and contact filed under{' '}
                    <span className="font-bold text-foreground">{target.name}</span> is erased from
                    our database and permanently deleted from your connected Google Drive or OneDrive. Users who worked
                    on no other company lose their access.{' '}
                    <span className="font-bold text-foreground">
                      Your personal account and your other companies are not touched.
                    </span>
                  </>
                ) : target?.kind === 'personal' ? (
                  <>
                    Every personal record, password, to-do and contact in{' '}
                    <span className="font-bold text-foreground">{workspaceName}</span> is erased,
                    and every user added to the personal account loses their login.{' '}
                    <span className="font-bold text-foreground">
                      Your companies and their records are not touched.
                    </span>
                  </>
                ) : target?.kind === 'business' ? (
                  <>
                    <span className="font-bold text-foreground">Every</span> company in{' '}
                    <span className="font-bold text-foreground">{workspaceName}</span> is erased,
                    along with all of their records and the employees who worked only on them.{' '}
                    <span className="font-bold text-foreground">
                      Your personal account is not touched.
                    </span>
                  </>
                ) : (
                  <>
                    Every document, record and password in{' '}
                    <span className="font-bold text-foreground">{workspaceName}</span> is erased from
                    our database and permanently deleted from your connected Google Drive or OneDrive. Every user
                    loses access immediately.
                  </>
                )}
              </AlertDescription>
            </Alert>
            <p className="leading-relaxed">
              {target?.kind === 'company' || target?.kind === 'business' || target?.kind === 'personal'
                ? 'For each user removed we retain only their name, phone number and email '
                  + 'address, as the record that the deletion happened. Everything else is gone '
                  + 'for good.'
                : 'We retain only your name, phone number and email address as the record that '
                  + 'this account was deleted. Everything else is gone for good.'}
            </p>
            <div className="flex flex-col gap-2">
              <Label htmlFor="delete-confirm" className="text-xs font-bold text-foreground">
                Type{confirmSpec.by === 'phone' ? ' your mobile number ' : ' '}
                <span className="font-mono text-danger-text">{targetConfirmName}</span> to confirm
              </Label>
              <Input
                id="delete-confirm"
                value={deleteInput}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDeleteInput(e.target.value)}
                placeholder={targetConfirmName}
                inputMode={confirmSpec.by === 'phone' ? 'tel' : undefined}
                autoComplete="off"
                disabled={deleting}
              />
            </div>
          </DialogBody>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => { setTarget(null); setDeleteInput(''); }}
              disabled={deleting}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={handleErase}
              disabled={
                deleting
                || !targetConfirmName
                || !confirmMatches
              }
              className="flex items-center gap-2"
            >
              {deleting ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
              <span>
                {target?.kind === 'company' ? 'Delete company' : 'Delete permanently'}
              </span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

    </PageContainer>
  );
}
