'use client';

/**
 * Add a company, then say where its documents go.
 *
 * Shown by the shell in place of the page when a business-only account has no
 * company (see src/lib/companySetup.ts), and by Billing in a dialog after a
 * combined purchase (`onDismiss` gives that one its "Not now").
 *
 * The drive step can be skipped, as in the setup wizard: the first save asks
 * again. A new company already follows Personal's drive, so "use my current
 * drive" needs no request.
 *
 * `docsnx:companies-changed` is raised only on finishing. Raised on creation,
 * the shell would see a company and remove this screen before the drive step.
 */
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Building2, HardDrive, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { apiCall } from '@/lib/net/apiRequest';
import { invalidatePermittedCategories } from '@/lib/usePermittedCategories';
import { companySlots } from '@/lib/companySlots';
import { companyHome } from '@/lib/workspaceNav';

const CONNECT = [
  { provider: 'google_drive', path: '/api/auth/google', label: 'Google Drive' },
  { provider: 'onedrive', path: '/api/auth/microsoft', label: 'OneDrive' },
];

export default function CompanySetup({ onDone, onDismiss }) {
  const router = useRouter();
  const [quota, setQuota] = useState(null);
  const [quotaLoading, setQuotaLoading] = useState(true);
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const [company, setCompany] = useState(null);
  // null while it is being read; {} when it could not be.
  const [storage, setStorage] = useState(null);

  useEffect(() => {
    let cancelled = false;
    apiCall('/api/companies')
      .then(({ json }) => { if (!cancelled && json?.quota) setQuota(json.quota); })
      .catch((err) => console.error('[company-setup] quota read threw', err))
      .finally(() => { if (!cancelled) setQuotaLoading(false); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!company) return undefined;
    let cancelled = false;
    apiCall(`/api/storage/connections?companyId=${encodeURIComponent(company.id)}`)
      .then(({ json }) => { if (!cancelled) setStorage(json?.storage || {}); })
      .catch((err) => {
        console.error('[company-setup] storage read threw', err);
        if (!cancelled) setStorage({});
      });
    return () => { cancelled = true; };
  }, [company]);

  const slots = companySlots(quota?.used, quota?.limit);
  const noRoom = !quotaLoading && !slots.canAdd;

  const create = async (e) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    setSaving(true);
    try {
      const { json } = await apiCall('/api/companies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed }),
      });
      if (json?.success && json.company?.id) {
        toast.success(`${trimmed} added.`, { id: 'company-setup' });
        setCompany({ id: json.company.id, name: trimmed });
      } else {
        toast.error(json?.error || 'Could not add that company.', { id: 'company-setup' });
      }
    } catch (err) {
      console.error('[company-setup] create threw', err);
      toast.error('Something went wrong while adding the company. Please try again.', { id: 'company-setup' });
    } finally {
      setSaving(false);
    }
  };

  const finish = () => {
    invalidatePermittedCategories();
    router.push(companyHome(company.id));
    window.dispatchEvent(new Event('docsnx:companies-changed'));
    onDone?.();
  };

  // A full navigation, so the company is picked up on the way back.
  const connect = (path) => {
    const params = new URLSearchParams({ companyId: company.id, returnTo: companyHome(company.id) });
    window.location.href = `${path}?${params.toString()}`;
  };

  if (!company) {
    return (
      <div className="mx-auto flex w-full max-w-md flex-col gap-4 py-4">
        <Building2 size={28} className="text-primary" />
        <div className="flex flex-col gap-1">
          <h2 className="text-xl font-extrabold text-foreground">Add your company to continue</h2>
          <p className="text-sm text-muted-foreground">
            Your business documents are filed under a company. Add yours, then choose where to store them.
          </p>
        </div>
        {noRoom ? (
          <>
            <p className="text-sm text-muted-foreground">
              {slots.noAllowance
                ? 'Your plan does not include a company yet. Choose a business plan to add one.'
                : 'All company slots on your plan are in use. Buy the “Additional company” add-on.'}
            </p>
            <Button asChild><Link href="/billing" onClick={onDismiss}>Go to Billing</Link></Button>
          </>
        ) : (
          <form onSubmit={create} className="flex flex-col gap-3">
            <label htmlFor="company-setup-name" className="text-xs font-bold text-muted-foreground">
              Company name
            </label>
            <Input
              id="company-setup-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={255}
              disabled={saving}
              placeholder="e.g. Acme Traders"
            />
            <Button type="submit" disabled={quotaLoading || saving || !name.trim()}>
              {saving ? 'Adding…' : 'Add company'}
            </Button>
          </form>
        )}
        {onDismiss && <Button type="button" variant="ghost" onClick={onDismiss}>Not now</Button>}
      </div>
    );
  }

  const personal = storage?.personal;
  const configured = (provider) => storage?.drives?.find((d) => d.provider === provider)?.configured !== false;
  const current = CONNECT.find((c) => c.provider === personal?.provider);

  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-4 py-4">
      <HardDrive size={28} className="text-primary" />
      <div className="flex flex-col gap-1">
        <h2 className="text-xl font-extrabold text-foreground">
          Where should {company.name}&rsquo;s documents be stored?
        </h2>
        <p className="text-sm text-muted-foreground">
          DocsNX keeps your files, encrypted, on your own Google Drive or OneDrive.
        </p>
      </div>

      {!storage ? (
        <Loader2 className="size-5 animate-spin self-center text-muted-foreground" />
      ) : (
        <div className="flex flex-col gap-2">
          {personal?.connected && (
            <>
              <Button type="button" onClick={finish} className="h-auto flex-col gap-0.5 whitespace-normal py-2">
                <span>Use my current drive</span>
                <span className="text-xs font-normal opacity-80">
                  {current?.label}{personal.accountEmail ? ` (${personal.accountEmail})` : ''}
                </span>
              </Button>
              <p className="pt-2 text-xs font-bold text-muted-foreground">Or connect a different drive</p>
            </>
          )}
          {CONNECT.filter((c) => configured(c.provider)).map((c) => (
            <Button key={c.provider} type="button" variant="outline" onClick={() => connect(c.path)}>
              Connect {c.label}
            </Button>
          ))}
        </div>
      )}

      <Button type="button" variant="ghost" onClick={finish}>I&rsquo;ll do this later</Button>
    </div>
  );
}
