/**
 * ╔══════════════════════════════════════════════════════════════════════════╗
 * ║   SAVE PROGRESS — outlives the page that started the save                ║
 * ╚══════════════════════════════════════════════════════════════════════════╝
 *
 * Saving a document is an XHR (`postUpload`) that is NOT aborted when the user
 * navigates inside the app — the save carries on. The progress for it used to
 * live in the page's `useState`, so leaving and coming back showed nothing for
 * a save that was still running.
 *
 * This is module-level state with subscribers, like `useMembers`: a page
 * starts a job, feeds it progress, and finishes it; the floating
 * <SaveProgressHost /> in the root layout and any page that mounts later read
 * the same job.
 */
import { useSyncExternalStore } from 'react';

export type SaveJobKind = 'single' | 'bulk' | 'record';
export type SaveJobState = 'running' | 'done' | 'failed';

export interface SaveJob {
  id: string;
  kind: SaveJobKind;
  title: string;
  /** 0–100 of the upload, or -1 when not known / not applicable. */
  percent: number;
  /** The body is fully sent and the server is still working. */
  waiting: boolean;
  /** Step counter (bulk saves); `total` 0 means "no steps". */
  done: number;
  total: number;
  /** A specific sentence for the current step ("Checking every record…"). */
  text: string;
  state: SaveJobState;
  summary: string;
  /** Whatever the starter wants a later page to be able to restore from. */
  results: any[] | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface SaveJobHandle {
  readonly id: string;
  setPercent(percent: number): void;
  /** The upload finished; the server is filing it. */
  setWaiting(): void;
  setStep(done: number, total: number, text?: string): void;
  succeed(opts?: { summary?: string; results?: any[] }): void;
  fail(message: string): void;
  /** Drop the job without a trace — e.g. the save was answered elsewhere. */
  discard(): void;
}

/** A finished job stays long enough to be seen by someone who was elsewhere. */
export const DONE_LINGER_MS = 6000;

let jobs: SaveJob[] = [];
/**
 * The last job of each kind that ended with nobody looking — its page had been
 * left. A page opened afterwards `take`s it to show how the save went, long
 * after the floating card has faded.
 */
const unattended = new Map<SaveJobKind, SaveJob>();
const UNATTENDED_KEEP_MS = 30 * 60 * 1000;
const listeners = new Set<() => void>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
let seq = 0;

function emit() {
  // A fresh array each time: `useSyncExternalStore` compares by identity.
  jobs = [...jobs];
  listeners.forEach((l) => l());
  syncUnloadGuard();
}

function patch(id: string, change: Partial<SaveJob>) {
  let hit = false;
  jobs = jobs.map((j) => {
    if (j.id !== id) return j;
    hit = true;
    return { ...j, ...change };
  });
  if (hit) emit();
}

function remove(id: string) {
  const t = timers.get(id);
  if (t) clearTimeout(t);
  timers.delete(id);
  const before = jobs.length;
  jobs = jobs.filter((j) => j.id !== id);
  if (jobs.length !== before) emit();
}

// ── Leaving the app (refresh, close tab) kills the XHR. Say so. ────────────
let guarded = false;
const onBeforeUnload = (e: BeforeUnloadEvent) => {
  e.preventDefault();
  // Required by older browsers to trigger the prompt.
  e.returnValue = '';
};
function syncUnloadGuard() {
  if (typeof window === 'undefined') return;
  const running = jobs.some((j) => j.state === 'running');
  if (running && !guarded) {
    window.addEventListener('beforeunload', onBeforeUnload);
    guarded = true;
  } else if (!running && guarded) {
    window.removeEventListener('beforeunload', onBeforeUnload);
    guarded = false;
  }
}

export function startSaveJob(opts: { kind: SaveJobKind; title: string; total?: number }): SaveJobHandle {
  seq += 1;
  const id = `save-${Date.now()}-${seq}`;
  jobs = [
    ...jobs,
    {
      id,
      kind: opts.kind,
      title: opts.title,
      percent: -1,
      waiting: false,
      done: 0,
      total: opts.total ?? 0,
      text: '',
      state: 'running',
      summary: '',
      results: null,
      startedAt: Date.now(),
      finishedAt: null,
    },
  ];
  emit();

  const finish = (state: SaveJobState, summary: string, results: any[] | null) => {
    patch(id, {
      state, summary, results,
      percent: state === 'done' ? 100 : -1,
      waiting: false,
      finishedAt: Date.now(),
    });
    const ended = jobs.find((j) => j.id === id);
    if (ended) unattended.set(ended.kind, ended);
    // A failure stays until dismissed: the person may not have been looking.
    if (state === 'done') timers.set(id, setTimeout(() => remove(id), DONE_LINGER_MS));
  };

  return {
    id,
    setPercent: (percent) => patch(id, { percent, waiting: false }),
    setWaiting: () => patch(id, { percent: 100, waiting: true }),
    setStep: (done, total, text) => patch(id, { done, total, ...(text !== undefined ? { text } : {}) }),
    succeed: (o) => finish('done', o?.summary ?? '', o?.results ?? null),
    fail: (message) => finish('failed', message, null),
    discard: () => remove(id),
  };
}

/** The unattended outcome of a kind, once; `null` if none or older than 30 min. */
export function takeFinishedJob(kind: SaveJobKind): SaveJob | null {
  const job = unattended.get(kind) ?? null;
  unattended.delete(kind);
  if (!job || job.finishedAt == null || Date.now() - job.finishedAt > UNATTENDED_KEEP_MS) return null;
  return job;
}

export function dismissSaveJob(id: string) {
  remove(id);
}

export function getSaveJobs(): SaveJob[] {
  return jobs;
}

/** The newest job of a kind that is still running, if any. */
export function getActiveJob(kind: SaveJobKind): SaveJob | null {
  for (let i = jobs.length - 1; i >= 0; i -= 1) {
    if (jobs[i].kind === kind && jobs[i].state === 'running') return jobs[i];
  }
  return null;
}

/** The newest job of a kind, running or finished and still lingering. */
export function getLatestJob(kind: SaveJobKind): SaveJob | null {
  for (let i = jobs.length - 1; i >= 0; i -= 1) {
    if (jobs[i].kind === kind) return jobs[i];
  }
  return null;
}

export function subscribeSaveJobs(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const EMPTY: SaveJob[] = [];

export function useSaveJobs(): SaveJob[] {
  return useSyncExternalStore(subscribeSaveJobs, getSaveJobs, () => EMPTY);
}

/** One job by id, live. `null` once it is gone. */
export function useSaveJob(id: string | null | undefined): SaveJob | null {
  const all = useSaveJobs();
  return id ? all.find((j) => j.id === id) ?? null : null;
}

/** Test hook: forget everything. */
export function __resetSaveJobs() {
  timers.forEach((t) => clearTimeout(t));
  timers.clear();
  unattended.clear();
  jobs = [];
  listeners.forEach((l) => l());
  syncUnloadGuard();
}
