/**
 * Who is held on the "add your company" step. The bug behind it: a business-only
 * account with no company was shown Personal pages that answered "Forbidden".
 */
import { describe, it, expect } from 'vitest';
import { needsCompanySetup, isCompanySetupExempt, type CompanySetupFacts } from '@/lib/companySetup';

const stuck: CompanySetupFacts = {
  role: 'TENANT_ADMIN',
  accountType: 'business',
  hasCompletedOnboarding: true,
  companyCount: 0,
  planLocked: false,
};

describe('needsCompanySetup', () => {
  it('holds a business-only owner with no company', () => {
    expect(needsCompanySetup(stuck)).toBe(true);
  });

  it.each([
    ['a company exists', { companyCount: 1 }],
    ['the account is combined', { accountType: 'both' }],
    ['the account is personal', { accountType: 'personal' }],
    ['the viewer is a member', { role: 'USER' }],
    ['setup is unfinished (the wizard asks)', { hasCompletedOnboarding: false }],
    ['the plan is locked (Billing first)', { planLocked: true }],
  ])('leaves them alone when %s', (_name, change) => {
    expect(needsCompanySetup({ ...stuck, ...change })).toBe(false);
  });
});

describe('isCompanySetupExempt', () => {
  it('keeps Billing and Settings open', () => {
    expect(['/billing', '/billing/credits', '/settings'].every(isCompanySetupExempt)).toBe(true);
  });

  it('covers the record pages', () => {
    expect(['/documents', '/dashboard', '/billing-x'].some(isCompanySetupExempt)).toBe(false);
  });
});
