/**
 * What Bulk Scan should do when it opens (or when the save it is following
 * ends), given the save store's view of the world. Pure, so the rules are
 * testable without rendering a 2,600-line page.
 *
 *   follow   a save is still running → open on the saving screen, live.
 *   complete it ended while the page was away, cleanly → the completed screen.
 *   toast    it ended away with an error, or with nothing to restore → say so.
 *   none     nothing to pick up.
 */
import type { SaveJob } from '@/lib/saveProgress';

export type BulkResume =
  | { action: 'follow'; job: SaveJob }
  | { action: 'complete'; job: SaveJob; results: any[] }
  | { action: 'toast'; job: SaveJob; tone: 'error' | 'success'; message: string }
  | { action: 'none' };

export function decideBulkResume(running: SaveJob | null, finished: SaveJob | null): BulkResume {
  if (running) return { action: 'follow', job: running };
  if (!finished) return { action: 'none' };
  if (finished.state === 'done' && finished.results) {
    return { action: 'complete', job: finished, results: finished.results };
  }
  if (finished.state === 'failed') {
    return { action: 'toast', job: finished, tone: 'error', message: finished.summary };
  }
  if (finished.summary) {
    return { action: 'toast', job: finished, tone: 'success', message: finished.summary };
  }
  return { action: 'none' };
}
