/**
 * Email attachment sync — the scheduled half.
 *
 *   tsx scripts/email-sync-cron.ts            hourly: read every active mailbox
 *   tsx scripts/email-sync-cron.ts --digest   daily: nudge people with unreviewed finds
 *   add --dry-run to either: reads/decides, writes and sends nothing
 *
 * Run by docsnx-emailsync.timer (hourly) and docsnx-emailsync-digest.timer
 * (evening). One-shot and systemd-driven, like plan-expiry-cron.ts. The login
 * catch-up in the app uses the same syncConnection(); the per-mailbox cursor
 * makes the two interchangeable.
 *
 * CROSS-TENANT BY DESIGN at the top level; each mailbox's writes go through
 * withTenant inside syncConnection.
 */
import './loadEnv';
import { eq } from 'drizzle-orm';
import { db } from '../src/lib/db';
import { emailConnections } from '../src/db/schema';
import { pruneCandidates, syncConnection } from '../src/lib/emailSync/sync';
import { runEmailDigest } from '../src/lib/emailSync/digest';

const dryRun = process.argv.includes('--dry-run');
const digest = process.argv.includes('--digest');

async function runSync() {
  const conns = await db.select().from(emailConnections).where(eq(emailConnections.status, 'active'));
  let inserted = 0, reauth = 0, failed = 0, skipped = 0;
  for (const conn of conns) {
    try {
      const r = await syncConnection(conn, { dryRun });
      inserted += r.inserted;
      if (r.skipped === 'needs_reauth') reauth++;
      else if (r.skipped) skipped++;
      if (r.error) { failed++; console.error(`[email-sync] ${conn.provider} ${conn.id}: ${r.error}`); }
      if (dryRun && r.inserted) console.log(`[email-sync] would add ${r.inserted} attachment(s) for connection ${conn.id}`);
    } catch (err) {
      // One mailbox must not cost the rest theirs.
      failed++;
      console.error(`[email-sync] connection ${conn.id} failed:`, err);
    }
  }
  console.log(
    `[email-sync] ${conns.length} mailbox(es): ${inserted} attachment(s) ${dryRun ? 'would be ' : ''}listed, ` +
    `${reauth} need reconnecting, ${skipped} skipped, ${failed} failed${dryRun ? ' (dry run)' : ''}`,
  );
  if (!dryRun) await pruneCandidates();
}

async function main() {
  if (digest) {
    const r = await runEmailDigest({ dryRun });
    console.log(`[email-digest] ${r.considered} person(s) considered, ${r.notified} notified, ${r.documents} document(s)${dryRun ? ' (dry run)' : ''}`);
  } else {
    await runSync();
  }
}

main().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
