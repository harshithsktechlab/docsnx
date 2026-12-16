import { and, eq, inArray } from 'drizzle-orm';
import { withTenant } from '@/lib/db';
import { emailConnections, emailConnectionShares } from '@/db/schema';
import { addDestination, destinationsOf, removeDestination, type MailboxWorkspaces, type WorkspaceRef } from './destinations';

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];
type Connection = typeof emailConnections.$inferSelect;

/** Shared company ids per connection. Call inside `withTenant`. */
export async function loadShares(tx: Tx, tenantId: string, connectionIds: string[]): Promise<Map<string, string[]>> {
  const byConnection = new Map<string, string[]>();
  if (connectionIds.length === 0) return byConnection;
  const rows = await tx
    .select({ connectionId: emailConnectionShares.connectionId, companyId: emailConnectionShares.companyId })
    .from(emailConnectionShares)
    .where(and(
      eq(emailConnectionShares.tenantId, tenantId),
      inArray(emailConnectionShares.connectionId, connectionIds),
    ));
  for (const r of rows) byConnection.set(r.connectionId, [...(byConnection.get(r.connectionId) || []), r.companyId]);
  return byConnection;
}

/** Writes `next` over a connection's current workspaces. */
export async function saveWorkspaces(
  tx: Tx,
  conn: { id: string; tenantId: string },
  current: MailboxWorkspaces,
  next: MailboxWorkspaces,
): Promise<void> {
  if (next.home !== current.home) {
    await tx.update(emailConnections).set({ companyId: next.home, updatedAt: new Date() })
      .where(and(eq(emailConnections.id, conn.id), eq(emailConnections.tenantId, conn.tenantId)));
  }
  const dropped = current.shares.filter((id) => !next.shares.includes(id));
  if (dropped.length) {
    await tx.delete(emailConnectionShares).where(and(
      eq(emailConnectionShares.tenantId, conn.tenantId),
      eq(emailConnectionShares.connectionId, conn.id),
      inArray(emailConnectionShares.companyId, dropped),
    ));
  }
  const added = next.shares.filter((id) => !current.shares.includes(id));
  if (added.length) {
    await tx.insert(emailConnectionShares)
      .values(added.map((companyId) => ({ tenantId: conn.tenantId, connectionId: conn.id, companyId })))
      .onConflictDoNothing();
  }
}

/**
 * Stores a mailbox that has just been consented to, for `target`.
 *
 * If the person already has this mailbox, it is revived and `target` is ADDED to
 * where it saves — never swapped in, or connecting from a business would quietly
 * take the mailbox away from Personal. `addedHere` says that happened.
 */
export async function saveConnectedMailbox(
  tx: Tx,
  mailbox: {
    tenantId: string;
    userId: string;
    provider: string;
    accountEmail: string;
    refreshToken: string;
    cursorAt: Date;
  },
  target: WorkspaceRef,
): Promise<{ row: Connection; addedHere: boolean }> {
  const [existing] = await tx.select().from(emailConnections).where(and(
    eq(emailConnections.tenantId, mailbox.tenantId),
    eq(emailConnections.userId, mailbox.userId),
    eq(emailConnections.provider, mailbox.provider),
    eq(emailConnections.accountEmail, mailbox.accountEmail),
  )).limit(1);

  const revive = { refreshToken: mailbox.refreshToken, status: 'active', lastError: null, updatedAt: new Date() };
  const [row] = await tx
    .insert(emailConnections)
    .values({ ...mailbox, companyId: target, status: 'active' })
    // Reconnecting the same mailbox revives the row (and its candidates).
    .onConflictDoUpdate({
      target: [emailConnections.userId, emailConnections.provider, emailConnections.accountEmail],
      set: revive,
    })
    .returning();

  if (!existing) return { row, addedHere: false };

  const shares = (await loadShares(tx, mailbox.tenantId, [row.id])).get(row.id) || [];
  const current = { home: row.companyId, shares };
  const addedHere = !destinationsOf(current).includes(target);
  await saveWorkspaces(tx, row, current, addDestination(current, target));
  return { row, addedHere };
}

/**
 * Called before a company is erased. A mailbox that only saved there is removed
 * (with what it listed); one used elsewhere keeps its other workspaces. Left to
 * the foreign key alone, `company_id` would go NULL and a business mailbox would
 * silently start saving into Personal.
 */
export async function releaseCompanyMailboxes(tenantId: string, companyId: string): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const rows = await tx.select().from(emailConnections).where(and(
      eq(emailConnections.tenantId, tenantId),
      eq(emailConnections.companyId, companyId),
    ));
    const shares = await loadShares(tx, tenantId, rows.map((r) => r.id));
    for (const row of rows) {
      const current = { home: row.companyId, shares: shares.get(row.id) || [] };
      const next = removeDestination(current, companyId);
      if (next) await saveWorkspaces(tx, row, current, next);
      else {
        await tx.delete(emailConnections)
          .where(and(eq(emailConnections.id, row.id), eq(emailConnections.tenantId, tenantId)));
      }
    }
  });
}
