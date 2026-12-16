'use client';

import React, { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import MailConsentNotes from '@/app/components/MailConsentNotes';
import { apiCall } from '@/lib/net/apiRequest';
import { VENDORS } from '@/lib/connect/vendors';
import { DRIVE_CHECKBOX_LABEL } from '@/lib/googleConnectResults';

/** What a Connect button may offer here. Null when it cannot be told. */
export async function fetchConnectOptions(companyId) {
  const q = companyId ? `?companyId=${encodeURIComponent(companyId)}` : '';
  const { res, json } = await apiCall(`/api/connect/options${q}`, { cache: 'no-store' });
  return res.ok ? json : null;
}

/** Where to go for what is ticked. */
function connectUrl(vendor, { storage, mail }, companyId, returnTo) {
  const v = VENDORS[vendor];
  const params = new URLSearchParams();
  if (companyId) params.set('companyId', companyId);
  if (storage && mail) {
    params.set('returnTo', returnTo);
    return `/api/connect/${vendor}?${params}`;
  }
  if (storage) {
    params.set('returnTo', returnTo);
    return `${v.drivePath}?${params}`;
  }
  // The mail flow comes back to Settings unless told otherwise.
  if (!returnTo.startsWith('/settings')) params.set('returnTo', returnTo);
  const q = params.toString();
  return `/api/email-sync/connect/${v.mail}${q ? `?${q}` : ''}`;
}

/**
 * One screen, one approval: drive and mail of the same company, both ticked.
 * Mounted only while open, so the ticks start fresh each time.
 */
export default function ConnectDialog({ vendor, companyId = null, returnTo, adminConsentUrl = null, onClose }) {
  const v = VENDORS[vendor];
  const [storage, setStorage] = useState(true);
  const [mail, setMail] = useState(true);

  const copyAdminLink = async () => {
    try {
      await navigator.clipboard.writeText(adminConsentUrl);
      toast.success('Approval link copied.');
    } catch {
      toast.error('Could not copy the link.');
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Connect {v.name}</DialogTitle>
          <DialogDescription>
            Sign in once and approve once, with the same {v.name} account for both. Untick one to use
            different accounts.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 text-sm">
          <label className="flex cursor-pointer items-start gap-3">
            <Checkbox className="mt-0.5" checked={storage} onCheckedChange={(on) => setStorage(on === true)} />
            <span className="font-medium">Save my files in {v.driveLabel}</span>
          </label>
          <label className="flex cursor-pointer items-start gap-3">
            <Checkbox className="mt-0.5" checked={mail} onCheckedChange={(on) => setMail(on === true)} />
            <span className="font-medium">Find documents in my {v.mailLabel}</span>
          </label>

          {mail && (
            <div className="space-y-2 rounded-md border border-primary/40 bg-primary/5 p-3 text-xs">
              <p className="font-medium text-foreground">Before you connect</p>
              <MailConsentNotes provider={v.mail} />
            </div>
          )}

          {vendor === 'google' && storage && (
            <p className="text-xs text-muted-foreground">
              On Google&rsquo;s screen, keep every box ticked, including
              {' '}<span className="font-semibold">&ldquo;{DRIVE_CHECKBOX_LABEL}&rdquo;</span>.
            </p>
          )}

          {vendor === 'microsoft' && adminConsentUrl && (
            <p className="text-xs text-muted-foreground">
              Work or school account asking for admin approval? Send your IT admin this{' '}
              <button type="button" className="font-semibold underline" onClick={copyAdminLink}>approval link</button>,
              or untick Outlook to connect OneDrive alone.
            </p>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            type="button"
            disabled={!storage && !mail}
            onClick={() => { window.location.href = connectUrl(vendor, { storage, mail }, companyId, returnTo); }}
          >
            I agree &mdash; continue
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
