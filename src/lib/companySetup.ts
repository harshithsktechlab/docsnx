/**
 * Must this viewer add a company before the app can open for them?
 *
 * A business-only account with no company has nowhere to go: every record is
 * filed under a company, and the Personal pages the shell would fall back to
 * answer "Forbidden" once the personal half has ended. Reached by buying
 * Business after setting up a Personal account (the wizard asked for no company).
 *
 * Only the account owner, because only they can add one. A combined account is
 * not blocked: its Personal half works without a company.
 */
export interface CompanySetupFacts {
  role: string | null | undefined;
  accountType: string | null | undefined;
  hasCompletedOnboarding: boolean | null | undefined;
  companyCount: number;
  /** The plan lock already sends them to Billing; it keeps priority. */
  planLocked: boolean;
}

export function needsCompanySetup(f: CompanySetupFacts): boolean {
  return f.role === 'TENANT_ADMIN'
    && f.accountType === 'business'
    && f.hasCompletedOnboarding !== false
    && !f.planLocked
    && f.companyCount === 0;
}

/** Pages that stay open meanwhile: paying, and managing or closing the account. */
export function isCompanySetupExempt(pathname: string | null | undefined): boolean {
  return ['/billing', '/settings'].some((p) => pathname === p || !!pathname?.startsWith(`${p}/`));
}
