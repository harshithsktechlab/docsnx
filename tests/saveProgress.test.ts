import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  startSaveJob, getSaveJobs, getActiveJob, takeFinishedJob, dismissSaveJob,
  subscribeSaveJobs, __resetSaveJobs, DONE_LINGER_MS,
} from '@/lib/saveProgress';

beforeEach(() => { vi.useFakeTimers(); __resetSaveJobs(); });
afterEach(() => { __resetSaveJobs(); vi.useRealTimers(); });

describe('save progress store', () => {
  it('tracks a job from start to success and lets it fade', () => {
    const job = startSaveJob({ kind: 'single', title: 'PAN card' });
    expect(getSaveJobs()).toHaveLength(1);
    expect(getActiveJob('single')?.id).toBe(job.id);

    job.setPercent(40);
    expect(getSaveJobs()[0].percent).toBe(40);
    job.setWaiting();
    expect(getSaveJobs()[0]).toMatchObject({ percent: 100, waiting: true });

    job.succeed({ summary: 'in the vault' });
    expect(getSaveJobs()[0]).toMatchObject({ state: 'done', summary: 'in the vault' });
    expect(getActiveJob('single')).toBeNull();

    vi.advanceTimersByTime(DONE_LINGER_MS + 1);
    expect(getSaveJobs()).toHaveLength(0);
  });

  it('keeps a failure until it is dismissed', () => {
    const job = startSaveJob({ kind: 'bulk', title: 'x' });
    job.fail('network down');
    vi.advanceTimersByTime(DONE_LINGER_MS * 10);
    expect(getSaveJobs()[0]).toMatchObject({ state: 'failed', summary: 'network down' });
    dismissSaveJob(job.id);
    expect(getSaveJobs()).toHaveLength(0);
  });

  it('notifies subscribers and hands a later page the unattended outcome once', () => {
    const listener = vi.fn();
    const off = subscribeSaveJobs(listener);
    const job = startSaveJob({ kind: 'bulk', title: 'x' });
    job.setStep(2, 5, 'Saving 2 of 5');
    expect(listener).toHaveBeenCalled();
    expect(getSaveJobs()[0]).toMatchObject({ done: 2, total: 5, text: 'Saving 2 of 5' });

    job.succeed({ summary: 'Saved all 5', results: [{ success: true }] });
    vi.advanceTimersByTime(DONE_LINGER_MS + 1);   // the card has faded…
    const taken = takeFinishedJob('bulk');          // …the outcome has not been lost
    expect(taken?.results).toEqual([{ success: true }]);
    expect(takeFinishedJob('bulk')).toBeNull();
    off();
  });

  it('discard leaves nothing behind, not even an unattended outcome', () => {
    const job = startSaveJob({ kind: 'single', title: 'x' });
    job.discard();
    expect(getSaveJobs()).toHaveLength(0);
    expect(takeFinishedJob('single')).toBeNull();
  });

  it('warns before the tab is closed only while something is running', () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const job = startSaveJob({ kind: 'single', title: 'x' });
    expect(add).toHaveBeenCalledWith('beforeunload', expect.any(Function));
    job.succeed();
    expect(remove).toHaveBeenCalledWith('beforeunload', expect.any(Function));
  });
});
