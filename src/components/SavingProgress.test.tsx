import React from 'react';
import { render, screen, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('next/navigation', () => ({ usePathname: () => '/documents' }));

import SavingProgress, { SaveProgressHost, describeJob } from './SavingProgress';
import { startSaveJob, getSaveJobs, __resetSaveJobs } from '@/lib/saveProgress';
import { SAVING_MESSAGES, ROTATE_EVERY_MS } from '@/lib/savingMessages';

beforeEach(() => { vi.useFakeTimers(); __resetSaveJobs(); });
afterEach(() => { __resetSaveJobs(); vi.useRealTimers(); });

describe('describeJob', () => {
  it('is determinate for upload bytes and says the percentage', () => {
    const job = startSaveJob({ kind: 'single', title: 'x' });
    job.setPercent(40);
    expect(describeJob(getSaveJobs()[0])).toMatchObject({ value: 40, indeterminate: false, caption: 'Uploading — 40%' });
  });

  it('turns indeterminate once the bytes are out, so it never looks stuck at 100%', () => {
    const job = startSaveJob({ kind: 'single', title: 'x' });
    job.setWaiting();
    expect(describeJob(getSaveJobs()[0])).toMatchObject({ indeterminate: true, caption: 'Filing it away securely…' });
  });

  it('is a true fraction for a chunked bulk save', () => {
    const job = startSaveJob({ kind: 'bulk', title: 'x' });
    job.setStep(3, 8, 'Saving records… 3 of 8');
    expect(describeJob(getSaveJobs()[0])).toMatchObject({ value: 38, indeterminate: false, caption: 'Saving records… 3 of 8' });
  });
});

describe('<SavingProgress>', () => {
  it('opens with the keep-calm line and rotates through the rest', () => {
    const job = startSaveJob({ kind: 'single', title: 'PAN card' });
    job.setPercent(10);
    render(<SavingProgress job={getSaveJobs()[0]} />);
    expect(screen.getByText(SAVING_MESSAGES[0])).toBeTruthy();
    act(() => { vi.advanceTimersByTime(ROTATE_EVERY_MS); });
    expect(screen.getByText(SAVING_MESSAGES[1])).toBeTruthy();
  });
});

describe('<SaveProgressHost>', () => {
  it('shows a save that is still running after its page was left, then its outcome', () => {
    render(<SaveProgressHost />);
    expect(screen.queryByText('PAN card')).toBeNull();

    let job!: ReturnType<typeof startSaveJob>;
    act(() => { job = startSaveJob({ kind: 'single', title: 'PAN card' }); job.setPercent(55); });
    expect(screen.getByText('PAN card')).toBeTruthy();
    expect(screen.getByText('Uploading — 55%')).toBeTruthy();

    act(() => { job.succeed({ summary: 'Your document is in the vault.' }); });
    expect(screen.getByText('Saved — PAN card')).toBeTruthy();
  });
});
