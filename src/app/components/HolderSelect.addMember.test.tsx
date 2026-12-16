/**
 * The "Belongs to" "+" adds a user in a dialog over the page — not in a second
 * browser tab — and creating them neither submits the record form the picker
 * sits in nor leaves the picker empty.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({
  useParams: () => ({}),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

const refresh = vi.fn(async () => undefined);
vi.mock('@/hooks/useMembers', () => ({
  useMembers: () => ({ members: [{ id: 'm1', name: 'Priya' }], canAddMembers: true, refresh }),
}));

const apiCall = vi.fn();
vi.mock('@/lib/net/apiRequest', () => ({
  apiCall: (...a: any[]) => apiCall(...a),
}));

// The permission grid is irrelevant here and heavy.
vi.mock('@/app/users/PermissionMatrix', () => ({ default: () => <div>matrix</div> }));

import HolderSelect from './HolderSelect';

beforeEach(() => {
  vi.clearAllMocks();
  apiCall.mockImplementation(async (url: string, init?: any) => {
    if (init?.method === 'POST') {
      return { json: { success: true, user: { id: 'new-1', name: 'Rahul Sharma' }, invite: null } };
    }
    return { json: { success: true, companies: [] } };
  });
});

describe('HolderSelect "+" (add a user)', () => {
  it('opens the Add User dialog on the same page and does not open a tab', () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    render(<HolderSelect value="" onChange={() => {}} suggestedName="Rahul Sharma" />);

    fireEvent.click(screen.getByLabelText('Add a user'));

    expect(open).not.toHaveBeenCalled();
    expect(screen.getByText('Add User')).toBeTruthy();
    // The scan-read name is pre-filled.
    expect((screen.getByLabelText(/Full Name/i) as HTMLInputElement).value).toBe('Rahul Sharma');
  });

  it('creates the user without submitting the surrounding form, then selects them', async () => {
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    const onChange = vi.fn();
    render(
      <form onSubmit={onSubmit}>
        <HolderSelect value="" onChange={onChange} suggestedName="Rahul Sharma" />
      </form>,
    );

    fireEvent.click(screen.getByLabelText('Add a user'));
    fireEvent.click(screen.getByText('Next: Access'));
    fireEvent.click(screen.getByText('Create User'));

    await waitFor(() => expect(onChange).toHaveBeenCalledWith('new-1'));
    expect(refresh).toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    const post = apiCall.mock.calls.find((c) => c[1]?.method === 'POST');
    expect(post?.[0]).toContain('/api/users');
  });
});
