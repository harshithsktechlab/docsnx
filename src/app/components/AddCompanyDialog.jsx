'use client';

/**
 * ╔══════════════════════════════════════════════════════════════════════════╗
 * ║   ADD COMPANY — from the workspace switcher, no wizard required          ║
 * ╚══════════════════════════════════════════════════════════════════════════╝
 *
 * The only form that could create a company lived on the Companies step of the
 * setup wizard, which nothing links to once an account is set up. A customer who
 * bought the "Additional company" add-on had paid for a slot with no visible way
 * to fill it.
 *
 * ── THE SLOT COUNT IS ASKED OF THE SERVER ──────────────────────────────────
 * On open it reads GET /api/companies for `{ used, limit }` — the same numbers
 * POST enforces (plan allowance + live add-ons, deactivated companies still
 * holding a slot) — and draws the form or the "buy an add-on" pointer from
 * `companySlots`, exactly as the wizard does. An unreadable quota shows the form:
 * the server still enforces the limit and answers a 403 that says why.
 *
 * ── AFTER IT IS CREATED ────────────────────────────────────────────────────
 * The company list is re-read (`docsnx:companies-changed`, which Shell listens
 * for), the permitted-modules cache is dropped (a new company's modules would
 * otherwise stay invisible until a hard reload) and the admin is taken straight
 * into the new company — which is what they opened this to do.
 */
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { apiCall } from '@/lib/net/apiRequest';
import { invalidatePermittedCategories } from '@/lib/usePermittedCategories';
import { companySlots } from '@/lib/companySlots';
import { companyHome } from '@/lib/workspaceNav';

export default function AddCompanyDialog({ open, onOpenChange }) {
  const router = useRouter();
  const [quota, setQuota] = useState(null);
  const [loading, setLoading] = useState(false);
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setName('');
    setQuota(null);
    setLoading(true);
    apiCall('/api/companies')
      .then(({ json }) => { if (!cancelled && json?.quota) setQuota(json.quota); })
      .catch((err) => console.error('[add-company] quota read threw', err))
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open]);

  const slots = companySlots(quota?.used, quota?.limit);
  const noRoom = !loading && !slots.canAdd;

  const submit = async (e) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      toast.error('Enter a company name.', { id: 'add-company' });
      return;
    }
    setSaving(true);
    try {
      const { json } = await apiCall('/api/companies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed }),
      });
      if (json?.success && json.company?.id) {
        toast.success(`${trimmed} added.`, { id: 'add-company' });
        invalidatePermittedCategories();
        window.dispatchEvent(new Event('docsnx:companies-changed'));
        onOpenChange(false);
        router.push(companyHome(json.company.id));
      } else {
        toast.error(json?.error || 'Could not add that company.', { id: 'add-company' });
      }
    } catch (err) {
      console.error('[add-company] create threw', err);
      toast.error('Something went wrong while adding the company. Please try again.', { id: 'add-company' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Add a company</DialogTitle>
          <DialogDescription>
            {noRoom
              ? slots.noAllowance
                ? 'Your plan does not include a business account yet.'
                : `All ${slots.limit} company slot${slots.limit === 1 ? '' : 's'} on your plan are in use.`
              : slots.remaining !== null
                ? `${slots.remaining} slot${slots.remaining === 1 ? '' : 's'} left on your plan.`
                : 'Name the company. You can switch between companies from the header.'}
          </DialogDescription>
        </DialogHeader>

        {noRoom ? (
          <>
            <p className="py-3 text-sm text-muted-foreground">
              {slots.noAllowance
                ? 'Choose a business plan to add companies.'
                : 'Buy the “Additional company” add-on to add another.'}
            </p>
            <DialogFooter className="flex gap-2 sm:justify-start pt-4 mt-2 border-t border-border/30">
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button asChild>
                <Link href="/billing" onClick={() => onOpenChange(false)}>
                  {slots.noAllowance ? 'View plans' : 'Buy add-on'}
                </Link>
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form onSubmit={submit}>
            <div className="py-3">
              <label htmlFor="add-company-name" className="mb-1.5 block text-xs font-bold text-muted-foreground">
                Company name
              </label>
              <Input
                id="add-company-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={255}
                autoFocus
                disabled={loading || saving}
                placeholder="e.g. Acme Traders"
              />
            </div>
            <DialogFooter className="flex gap-2 sm:justify-start pt-4 mt-2 border-t border-border/30">
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
                Cancel
              </Button>
              <Button type="submit" disabled={loading || saving || !name.trim()}>
                {saving ? 'Adding…' : 'Add company'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
