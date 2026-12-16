import { describe, it, expect } from 'vitest';
import { decideBulkResume } from '@/lib/records/bulkSaveResume';
import type { SaveJob } from '@/lib/saveProgress';

const job = (over: Partial<SaveJob>): SaveJob => ({
  id: 'j', kind: 'bulk', title: 't', percent: -1, waiting: false, done: 0, total: 0, text: '',
  state: 'running', summary: '', results: null, startedAt: 0, finishedAt: null, ...over,
});

describe('decideBulkResume', () => {
  it('follows a save that is still running', () => {
    const running = job({});
    expect(decideBulkResume(running, null)).toEqual({ action: 'follow', job: running });
  });

  it('prefers the running save over an older finished one', () => {
    const running = job({ id: 'new' });
    expect(decideBulkResume(running, job({ id: 'old', state: 'done', results: [] })).action).toBe('follow');
  });

  it('restores the completed screen for a clean save that ended unseen', () => {
    const results = [{ success: true }];
    const d = decideBulkResume(null, job({ state: 'done', results }));
    expect(d).toMatchObject({ action: 'complete', results });
  });

  it('reports a failure that ended unseen', () => {
    expect(decideBulkResume(null, job({ state: 'failed', summary: 'boom' })))
      .toMatchObject({ action: 'toast', tone: 'error', message: 'boom' });
  });

  it('only toasts a finished duplicate-answer save, which has no rows to restore', () => {
    expect(decideBulkResume(null, job({ state: 'done', summary: '2 records saved.' })))
      .toMatchObject({ action: 'toast', tone: 'success' });
  });

  it('does nothing when there is nothing to pick up', () => {
    expect(decideBulkResume(null, null)).toEqual({ action: 'none' });
  });
});
