/**
 * /api/auth/me must list companies by the BUSINESS plan. It once passed the
 * personal plan's expiry, so a Personal trial followed by Business hid every
 * company and the app kept asking to add one that already existed.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';

describe('the company list on /api/auth/me', () => {
  const source = readFileSync('src/app/api/auth/me/route.ts', 'utf8');

  it('passes the session user, which carries each plan expiry', () => {
    expect(source).toContain('await accessibleCompanies(user)');
    expect(source.match(/accessibleCompanies\(/g)).toHaveLength(1);
  });
});
