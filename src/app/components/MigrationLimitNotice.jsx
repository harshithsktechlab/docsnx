'use client';

import React, { useEffect, useState } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import UnifiedCheckoutModal from '@/app/billing/UnifiedCheckoutModal';
import { apiCall } from '@/lib/net/apiRequest';
import { MAX_ADDON_QUANTITY } from '@/lib/addonQuantity';
import { GB } from '@/lib/storageDrives/limits';

const size = (bytes) => (bytes >= GB
  ? `${(bytes / GB).toFixed(2)} GB`
  : `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`);

/**
 * What the data migration allowance did not cover: buy more, or skip.
 *
 * A popup until the user skips, then a one-line note that can still move the
 * rest. Mount it keyed by the run, so a new run asks again.
 */
export default function MigrationLimitNotice({ leftBehind, busy, onSkip, onMove }) {
  const [open, setOpen] = useState(!leftBehind.dismissed);
  const [offer, setOffer] = useState(undefined); // undefined = loading, null = none on sale
  const [user, setUser] = useState(null);
  const [checkout, setCheckout] = useState(null);

  useEffect(() => {
    let live = true;
    (async () => {
      const [addons, me] = await Promise.all([apiCall('/api/addons'), apiCall('/api/auth/me')]);
      if (!live) return;
      // The smallest pack on sale; the quantity makes up the rest.
      const packs = (addons.json?.addons || [])
        .filter((a) => a.migrationGb > 0 && a.priceOneTime !== null)
        .sort((a, b) => a.migrationGb - b.migrationGb);
      setUser(me.json?.user || null);
      setOffer(packs[0] || null);
    })().catch(() => { if (live) setOffer(null); });
    return () => { live = false; };
  }, []);

  const left = size(leftBehind.bytes);
  const have = leftBehind.availableBytes ?? 0;
  const enough = have >= leftBehind.bytes;

  const buy = () => {
    const short = Math.max(1, leftBehind.bytes - have);
    const quantity = Math.min(MAX_ADDON_QUANTITY, Math.ceil(short / (offer.migrationGb * GB)));
    setOpen(false);
    setCheckout({ [offer.id]: { duration: 'ONE_TIME', quantity } });
  };

  const skip = () => { setOpen(false); if (!leftBehind.dismissed) onSkip(); };

  const action = enough ? (
    <Button size="sm" disabled={Boolean(busy)} onClick={() => { setOpen(false); onMove(); }} className="font-bold text-xs">
      {busy === 'retry' ? <Loader2 className="size-4 animate-spin" /> : 'Move now'}
    </Button>
  ) : offer ? (
    <Button size="sm" disabled={!user} onClick={buy} className="font-bold text-xs">Buy extra migration</Button>
  ) : null;

  const unavailable = !enough && offer === null ? ' Extra migration is not available to buy yet.' : '';

  return (
    <>
      <Alert variant="warning">
        <AlertTriangle size={14} />
        <AlertDescription className="flex flex-col gap-2 text-xs">
          <span>
            About {left} ({leftBehind.files} file{leftBehind.files === 1 ? '' : 's'}) is still on your previous drive,
            over the data migration limit for that switch. It still opens while that drive stays connected.{unavailable}
          </span>
          {action && <span>{action}</span>}
        </AlertDescription>
      </Alert>

      <Dialog open={open} onOpenChange={(next) => { if (!next) skip(); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Data migration limit reached</DialogTitle>
            <DialogDescription>
              {leftBehind.movedBytes > 0 ? `${size(leftBehind.movedBytes)} was moved. ` : ''}
              About {left} is still on your previous drive. {enough
                ? 'You now have enough migration to move it.'
                : 'Buy extra migration to move it, or skip it and keep those files where they are.'}
              {unavailable}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button size="sm" variant="outline" onClick={skip} className="font-bold text-xs">Skip</Button>
            {action}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {checkout && (
        <UnifiedCheckoutModal
          isOpen
          onClose={() => setCheckout(null)}
          currentUser={user}
          initialAddons={checkout}
          onSuccess={() => { setCheckout(null); onMove(); }}
        />
      )}
    </>
  );
}
