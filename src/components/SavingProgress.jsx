'use client';

/**
 * The progress bar for a save, with something to read while it runs.
 *
 *   · `<SavingProgress job variant="overlay|card|compact" />` — one job's bar.
 *   · `<SaveProgressHost />` — mounted ONCE in the root layout: a floating card
 *     on every page for saves still running (or just finished) after the page
 *     that started them was left. See src/lib/saveProgress.ts for why.
 *
 * The bar is real where the work is measurable — the upload's bytes, a bulk
 * save's chunks — and indeterminate where it is not (the server filing the
 * document after the last byte went out), so it never sits at 100% looking
 * stuck.
 */
import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { AlertCircle, CheckCircle2, Loader2, Sparkles, X } from 'lucide-react';
import { Progress } from '@/components/ui/progress';
import { cn } from '@/lib/utils';
import { SAVING_MESSAGES, ROTATE_EVERY_MS } from '@/lib/savingMessages';
import { dismissSaveJob, useSaveJobs } from '@/lib/saveProgress';

/** The line to show now: the first, then each in turn every `everyMs`. */
export function useRotatingMessage(messages = SAVING_MESSAGES, everyMs = ROTATE_EVERY_MS, active = true) {
  const [i, setI] = useState(0);
  useEffect(() => {
    if (!active || messages.length < 2) return undefined;
    const t = setInterval(() => setI((n) => (n + 1) % messages.length), everyMs);
    return () => clearInterval(t);
  }, [messages, everyMs, active]);
  return messages[i % messages.length];
}

/** What the bar and its caption should say for a job right now. */
export function describeJob(job) {
  if (!job) return { value: 0, indeterminate: true, caption: '' };
  if (job.total > 0) {
    // Chunked save: a true fraction. The step sentence, if any, is the caption.
    const value = Math.round((Math.min(job.done, job.total) / job.total) * 100);
    return {
      value,
      indeterminate: false,
      caption: job.text || `${job.done} of ${job.total}`,
    };
  }
  if (job.waiting) return { value: 100, indeterminate: true, caption: 'Filing it away securely…' };
  if (job.percent >= 0) return { value: job.percent, indeterminate: false, caption: `Uploading — ${job.percent}%` };
  return { value: 0, indeterminate: true, caption: job.text || 'Getting started…' };
}

function Bar({ job, className }) {
  const { value, indeterminate } = describeJob(job);
  return (
    <Progress
      value={indeterminate ? 100 : value}
      className={cn('h-2', indeterminate && 'animate-pulse', className)}
      aria-label="Saving progress"
      aria-valuenow={indeterminate ? undefined : value}
    />
  );
}

export default function SavingProgress({ job, variant = 'card', title }) {
  const message = useRotatingMessage(SAVING_MESSAGES, ROTATE_EVERY_MS, job?.state === 'running');
  const { caption } = describeJob(job);
  const heading = title || job?.title || 'Saving';

  if (variant === 'compact') {
    return (
      <div className="flex w-full flex-col gap-1.5" role="status" aria-live="polite">
        <Bar job={job} />
        <p className="text-xs text-muted-foreground">{caption} · {message}</p>
      </div>
    );
  }

  return (
    <div
      className={cn(
        'flex flex-col items-center text-center gap-2',
        variant === 'overlay' ? 'w-full max-w-xs' : 'w-full max-w-md',
      )}
      role="status"
      aria-live="polite"
    >
      <div className="relative mb-2">
        <Loader2 size={variant === 'overlay' ? 40 : 50} className="animate-spin text-primary" />
        <Sparkles size={16} className="text-accent absolute top-0 right-0 animate-pulse" />
      </div>
      <h3 className="text-base font-bold text-foreground">{heading}</h3>
      <div className="w-full mt-1"><Bar job={job} /></div>
      <p className="text-xs font-semibold text-foreground/80">{caption}</p>
      <p className="text-sm text-muted-foreground min-h-[2.5rem]">{message}</p>
    </div>
  );
}

function FloatingJob({ job }) {
  const message = useRotatingMessage(SAVING_MESSAGES, ROTATE_EVERY_MS, job.state === 'running');
  const { caption } = describeJob(job);
  return (
    <div className="pointer-events-auto w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-border/60 bg-popover/95 p-3 shadow-glass backdrop-blur">
      <div className="flex items-start gap-2">
        {job.state === 'running' && <Loader2 size={16} className="mt-0.5 shrink-0 animate-spin text-primary" />}
        {job.state === 'done' && <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-emerald-500" />}
        {job.state === 'failed' && <AlertCircle size={16} className="mt-0.5 shrink-0 text-destructive" />}
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-foreground">
            {job.state === 'done' ? `Saved — ${job.title}` : job.state === 'failed' ? `Not saved — ${job.title}` : job.title}
          </p>
          {job.state === 'running' && (
            <>
              <div className="my-1.5"><Bar job={job} /></div>
              <p className="text-xs font-medium text-foreground/80">{caption}</p>
              <p className="text-xs text-muted-foreground">{message}</p>
            </>
          )}
          {job.state === 'done' && job.summary && <p className="text-xs text-muted-foreground">{job.summary}</p>}
          {job.state === 'failed' && <p className="text-xs text-muted-foreground">{job.summary}</p>}
        </div>
        {job.state !== 'running' && (
          <button
            type="button"
            onClick={() => dismissSaveJob(job.id)}
            className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
            aria-label="Dismiss"
          >
            <X size={14} />
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Pages that already draw a job's own progress screen register it here, so the
 * floating card does not show a second bar for the same save.
 */
const inline = new Set();
const inlineListeners = new Set();
export function useInlineProgressFor(kind, active) {
  useEffect(() => {
    if (!active) return undefined;
    inline.add(kind);
    inlineListeners.forEach((l) => l());
    return () => {
      inline.delete(kind);
      inlineListeners.forEach((l) => l());
    };
  }, [kind, active]);
}

export function SaveProgressHost() {
  const jobs = useSaveJobs();
  const [, bump] = useState(0);
  const pathname = usePathname();
  useEffect(() => {
    const l = () => bump((n) => n + 1);
    inlineListeners.add(l);
    return () => { inlineListeners.delete(l); };
  }, []);
  // Re-evaluated on navigation as well: a page that shows its own bar is gone.
  void pathname;

  const shown = jobs.filter((j) => !inline.has(j.kind));
  if (shown.length === 0) return null;
  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-[60] flex flex-col gap-2" aria-live="polite">
      {shown.map((job) => <FloatingJob key={job.id} job={job} />)}
    </div>
  );
}
