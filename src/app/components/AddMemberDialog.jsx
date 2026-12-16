'use client';

/**
 * The Add User dialog — ONE copy, used by the Users screen and by the
 * "Belongs to" picker's "+" ({@link HolderSelect}).
 *
 * The picker used to open the Users screen in a new browser tab to reach this
 * dialog. It now opens it right over the record form: the form stays mounted
 * underneath, so the attached file and scan results are untouched, and there is
 * still only one add form to keep correct (invite, permission matrix, seats).
 *
 * `closeOnDone` is only for the old `/users?add=1&close=1` deep link, where this
 * dialog lives in a tab that a script opened and should close itself.
 */
import React, { useEffect, useState } from 'react';
import { Building2, CheckCircle2, Loader2, Lock, User, UserPlus } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { DateField, isIsoDate, todayIso } from '@/components/ui/date-field';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { defaultPermissionsFor } from '@/lib/moduleRegistry';
import PermissionMatrix from '@/app/users/PermissionMatrix';
import { isBlankPhone } from '@/lib/phone';
import { PhoneInput } from '@/components/ui/PhoneInput';
import { apiCall } from '@/lib/net/apiRequest';
import { withCompany } from '@/lib/net/useWorkspaceApi';

/** "Invite sent to Asha on WhatsApp and email." — or what went wrong. */
export function inviteSentence(name, invite) {
  if (!invite) return '';
  const sent = [invite.whatsapp === 'sent' && 'WhatsApp', invite.email === 'sent' && 'email'].filter(Boolean);
  const failedWa = invite.whatsapp === 'failed';
  if (sent.length === 0) {
    return `${name} has access, but the invite could not be delivered${failedWa ? ' (WhatsApp refused it)' : ''}. Check their contact details and use Resend Invite.`;
  }
  return `Invite sent to ${name} on ${sent.join(' and ')}.`
    + (failedWa ? ' WhatsApp did not deliver it — the WhatsApp invite template may still be awaiting approval.' : '');
}

export default function AddMemberDialog({
  open,
  onOpenChange,
  companyId = null,
  workspaceName = null,
  /** A name to start the form with — the one a scan read off a document. */
  initialName = '',
  closeOnDone = false,
  /** Called with the created user once the API has accepted them. */
  onCreated,
}) {
  /**
   * Which account a newly added member belongs to, and therefore which half of
   * the taxonomy they are seeded with.
   *
   * DERIVED from the workspace, not asked. This was a radio button and a
   * company checklist inside the Add-member dialog — two controls answering a
   * question the admin had already answered by being where they are, and the
   * one way to add somebody to the wrong account.
   *
   * The server resolves it independently and does not trust this value: the
   * company on the request wins, and a `personal` tenant has no business side
   * to add anyone to whatever a payload says.
   */
  const addAccountScope = companyId ? 'business' : 'personal';
  const defaultAddPerms = defaultPermissionsFor(addAccountScope);

  const [addName, setAddName] = useState(initialName);
  const [addEmail, setAddEmail] = useState('');
  const [addPhone, setAddPhone] = useState('');
  const [addDob, setAddDob] = useState('');
  const [addAnniversary, setAddAnniversary] = useState('');
  const [addStep, setAddStep] = useState(1); // 1 = details, 2 = access
  const [addPermissions, setAddPermissions] = useState(defaultAddPerms);
  const [adding, setAdding] = useState(false);
  /** What the dialog says once the member exists; null while the form shows. */
  const [addResult, setAddResult] = useState(null);

  // Each opening starts clean — from the scanned name if there is one, and with
  // the default access for THIS workspace (the two accounts seed different
  // halves of the taxonomy).
  useEffect(() => {
    if (!open) return;
    setAddName(initialName);
    setAddEmail('');
    setAddPhone('');
    setAddDob('');
    setAddAnniversary('');
    setAddStep(1);
    setAddResult(null);
    setAddPermissions(defaultPermissionsFor(companyId ? 'business' : 'personal'));
    // Re-seeded on open only: `initialName` changing under a half-typed form
    // must not wipe it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, companyId]);

  const close = () => {
    setAddResult(null);
    setAddStep(1);
    onOpenChange(false);
  };

  const handleCreateUser = async (e) => {
    e.preventDefault();
    // The dialog is portalled, but React events bubble through the React tree,
    // not the DOM: mounted inside a record form (the "Belongs to" picker's +),
    // this submit would otherwise reach THAT form's onSubmit and save the
    // half-filled record along with the new user.
    e.stopPropagation();
    // Mobile and email are both optional. A member given access is invited on
    // whichever they have and sets their own password (0071); one with neither
    // is added as a record only. See POST /api/users.
    if (!addName) {
      toast.error('Please fill in the name.');
      return;
    }
    // The date fields pass unfinished text up as typed; only a real date (or
    // nothing) may be saved, never a half-typed one.
    if ((addDob && !isIsoDate(addDob)) || (addAnniversary && !isIsoDate(addAnniversary))) {
      toast.error('Enter dates as DD/MM/YYYY, or leave them blank.');
      return;
    }
    // Only step 2 creates. A submit from step 1 (Enter in a field, or any
    // stray submit) means "next", never "create with default access".
    if (addStep !== 2) {
      setAddStep(2);
      return;
    }
    setAdding(true);
    try {
      const { json } = await apiCall(withCompany('/api/users', companyId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
        name: addName,
        // null, not '': the column is nullable and its unique index treats
        // NULLs as non-colliding, but two empty strings would be duplicates.
        email: addEmail || null,
        // An untouched PhoneInput still holds its country code ('+91').
        phoneNumber: isBlankPhone(addPhone) ? null : addPhone,
        // Always STANDARD: the role picker is gone, because a member
        // is never anything else. See the Add dialog for the reasoning.
        role: 'STANDARD',
        permissions: addPermissions,
        // Which account this member belongs to. Derived from the workspace,
        // and the workspace also rides on the URL as `?companyId=` — the server
        // resolves it from there and this field is only the older, weaker way
        // of saying the same thing. Sending it is the request, not the grant.
        accountScope: addAccountScope,
        dob: addDob || null,
        anniversaryDate: addAnniversary || null
        })
      });
      if (json.success) {
        toast.success(`Added ${addName}`);
        // Held, not read back off the form state the reset below clears.
        setAddResult({
          name: addName,
          signInOn: !json.user?.signInDisabledAt,
          invite: json.invite || null,
          inviteBlocked: Boolean(json.inviteBlocked),
        });

        // Reset
        setAddName('');
        setAddEmail('');
        setAddPhone('');
        setAddDob('');
        setAddAnniversary('');
        setAddStep(1);
        setAddPermissions(defaultAddPerms);

        await onCreated?.(json.user);
      } else {
        toast.error(json.error || 'Failed to create user');
      }
    } catch (err) {
      // Transport failures are values now, not throws — `apiCall` and
      // `postUpload` return them. So reaching this catch means a bug in the
      // block above, and calling that a network error sent people to check
      // a connection that was working.
      console.error('[users] handler threw', err);
      toast.error('Something went wrong adding user. Please try again.');
    } finally {
      setAdding(false);
    }
  };

  return (
          <Dialog open={open} onOpenChange={(next) => { if (!next) close(); }}>
      <DialogContent aria-describedby={undefined} className="max-w-[700px] border-border/50 bg-popover/95 backdrop-blur shadow-glass h-[85vh] flex flex-col">
        <DialogHeader className="shrink-0">
          <DialogTitle className="text-lg font-bold flex items-center gap-2 text-foreground">
            <UserPlus className="text-primary" size={20} />
            <span>Add User</span>
          </DialogTitle>
        </DialogHeader>

        {addResult ? (
          <div className="flex flex-col flex-1 items-center justify-center gap-4 text-center py-10">
            <CheckCircle2 size={48} className="text-emerald-500" />
            <h3 className="text-xl font-bold">{addResult.name} added!</h3>
            <p className="text-muted-foreground text-sm max-w-sm">
              {addResult.invite
                ? inviteSentence(addResult.name, addResult.invite)
                : addResult.inviteBlocked
                  ? `${addResult.name} has access but no email, and no mobile number WhatsApp can reach — so they cannot sign in yet. Use Edit Details to add one, then Give Access.`
                  : `Added as a user without sign-in — nothing was sent. Records can still be filed under ${addResult.name}. Give them access any time to invite them.`}
            </p>
            {addResult.invite && (
              <p className="text-xs text-muted-foreground max-w-sm">
                They open the link, enter their mobile number or email, get a code on WhatsApp and email,
                and set their own password. You can resend the invite from their profile.
              </p>
            )}
            {closeOnDone && (
              <p className="text-xs text-muted-foreground max-w-sm">
                This tab will close. Back on the record you were filling in, this user is now
                selectable under “Belongs to”.
              </p>
            )}
            <Button
              onClick={() => {
                close();
                // Opened by a holder picker in another tab: hand focus back to
                // the record that sent us here. A browser that refuses the
                // close just leaves the admin on this page, which is where the
                // Done button has always left them.
                if (closeOnDone) window.close();
              }}
              className="mt-4"
            >
              Done
            </Button>
          </div>
        ) : (
          <div className="flex flex-col flex-1 overflow-y-auto pr-2 px-6">


            <form id="addForm" onSubmit={handleCreateUser} className="flex flex-col gap-6 py-2">
              {/* Basic Details — step 1 of 2.
                  Conditionally RENDERED, not `hidden`: Tailwind's preflight
                  ships `[hidden]:where(...)`, and `:where()` contributes zero
                  specificity, so that rule ties with `.flex{display:flex}` on
                  this very element and loses on source order — the attribute
                  does nothing and both steps show at once. Unmounting costs
                  nothing here because every field below is controlled by
                  page-level state, so stepping back keeps what was typed. */}
              {addStep === 1 && (
              <div className="flex flex-col gap-4">
                <h4 className="text-xs font-bold text-muted-foreground uppercase tracking-wider border-b border-border/50 pb-2">Basic Details</h4>
                
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="addName">Full Name *</Label>
                    <Input
                      id="addName"
                      placeholder="e.g. Priyan Sharma"
                      value={addName}
                      onChange={(e) => setAddName(e.target.value)}
                      disabled={adding}
                    />
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="addEmail">Email Address <span className="text-muted-foreground font-normal">(optional)</span></Label>
                    <Input
                      id="addEmail"
                      type="email"
                      placeholder="priyan@sharma.com"
                      value={addEmail}
                      onChange={(e) => setAddEmail(e.target.value)}
                      disabled={adding}
                    />
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <PhoneInput
                      id="addPhone"
                      label="Mobile Number (optional)"
                      value={addPhone}
                      onChange={setAddPhone}
                      disabled={adding}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-2">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="addDob">Date of Birth <span className="text-xs font-normal text-muted-foreground">(optional)</span></Label>
                    <DateField id="addDob" value={addDob} onChange={setAddDob} max={todayIso()} disabled={adding} />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="addAnniversary">Anniversary Date <span className="text-xs font-normal text-muted-foreground">(optional)</span></Label>
                    <DateField id="addAnniversary" value={addAnniversary} onChange={setAddAnniversary} max={todayIso()} disabled={adding} />
                  </div>
                </div>

                {/* No role picker: a member is always a standard user.
                    Promotion to admin is a separate, deliberate act on the
                    member's own screen, not a dropdown beside their phone
                    number — an admin bypasses every permission check, so it
                    must never be something you pick by accident while typing
                    in a date of birth. */}
                <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Lock size={12} />
                  Added as a <strong className="text-foreground">standard user</strong>. Their
                  access is whatever you grant on the next step.
                </p>
              </div>
              )}

              {/* Initial Permissions — the SAME matrix as the edit screen, so a
                  member can be given sub-category access at the moment of
                  creation instead of only afterwards on another screen. */}
              {addStep === 2 && (
              <div className="flex flex-col gap-4 mt-2">
                {/* One sentence of framing, then the matrix owns the structure:
                    it carries its own section headings, and each row says in
                    plain words what it grants. */}
                <div className="flex flex-col gap-1">
                  <h4 className="text-sm font-bold text-foreground">Access</h4>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    What this user can see and do. Everything here can be changed later from
                    their profile.
                  </p>
                </div>

                {/*
                    ── WHICH ACCOUNT: THE WORKSPACE ALREADY SAID ────────────
                    This was a two-button picker plus a company checklist.
                    Both are gone: adding a member from inside Acme adds them
                    to Acme, and from the household adds them to the
                    household. The workspace is on the URL, the URL is on the
                    request, and the server resolves the account from that
                    rather than from anything this dialog sends.

                    What is left is a line saying which account, because the
                    dialog is a modal and a modal hides the heading behind it —
                    "add a member" with no account named is the one thing here
                    that must not be ambiguous.
                */}
                <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-3 py-2.5">
                  {companyId ? <Building2 size={15} className="shrink-0 text-primary" />
                             : <User size={15} className="shrink-0 text-primary" />}
                  <span className="text-xs text-muted-foreground">
                    Joining{' '}
                    <span className="font-bold text-foreground">
                      {companyId ? (workspaceName || 'this company') : 'the personal account'}
                    </span>
                    {companyId
                      ? ' — they will see this company\u2019s records and no personal ones.'
                      : ' — they will see personal records and no company ones.'}
                  </span>
                </div>

                <PermissionMatrix value={addPermissions} onChange={setAddPermissions} showPresets />
              </div>
              )}
            </form>
          </div>
        )}

        {!addResult && (
          <DialogFooter className="mt-4 gap-2 pt-4 border-t border-border/50 shrink-0 sm:justify-between">
            <span className="hidden text-xs font-semibold text-muted-foreground sm:inline">
              Step {addStep} of 2 · {addStep === 1 ? 'Details' : 'Access'}
            </span>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  if (addStep === 2) { setAddStep(1); return; }
                  close();
                }}
                disabled={adding}
              >
                {addStep === 2 ? 'Back' : 'Cancel'}
              </Button>
              {/* Distinct keys, so React mounts a NEW element for each step.
                  Without them it reuses one <button> and patches it to
                  type="submit" inside its own click — the Next click's
                  setAddStep(2) flushes before the browser's default action,
                  which then submits #addForm and creates the member with
                  default access, skipping this step entirely. */}
              {addStep === 1 ? (
                <Button
                  key="add-next"
                  type="button"
                  onClick={() => {
                    if (!addName) {
                      toast.error('Please fill in the name.');
                      return;
                    }
                    setAddStep(2);
                  }}
                  disabled={adding}
                >
                  Next: Access
                </Button>
              ) : (
                <Button key="add-create" form="addForm" type="submit" disabled={adding}>
                  {adding ? <Loader2 size={16} className="animate-spin" /> : 'Create User'}
                </Button>
              )}
            </div>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
