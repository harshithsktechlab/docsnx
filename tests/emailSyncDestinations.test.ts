import { describe, it, expect } from 'vitest';
import { addDestination, destinationsOf, removeDestination } from '../src/lib/emailSync/destinations';

describe('the workspaces a mailbox saves into', () => {
  it('adds a business to a Personal mailbox without taking Personal away', () => {
    const next = addDestination({ home: null, shares: [] }, 'acme');
    expect(destinationsOf(next)).toEqual([null, 'acme']);
  });

  it('keeps the business when Personal is connected afterwards', () => {
    expect(addDestination({ home: 'acme', shares: [] }, null)).toEqual({ home: null, shares: ['acme'] });
  });

  it('adds nothing twice', () => {
    const current = { home: null, shares: ['acme'] };
    expect(addDestination(current, 'acme')).toBe(current);
    expect(addDestination(current, null)).toBe(current);
  });

  it('stops using one business and leaves Personal', () => {
    expect(removeDestination({ home: null, shares: ['acme'] }, 'acme')).toEqual({ home: null, shares: [] });
  });

  it('moves the main workspace on when it is removed', () => {
    expect(removeDestination({ home: 'acme', shares: ['beta'] }, 'acme')).toEqual({ home: 'beta', shares: [] });
  });

  it('never turns a business-only mailbox into a Personal one', () => {
    expect(removeDestination({ home: 'acme', shares: [] }, 'acme')).toBeNull();
  });
});
