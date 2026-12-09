/**
 * ── WHICH WORKSPACES A MAILBOX SAVES INTO ───────────────────────────────────
 *
 * `home` is `email_connections.company_id`, `shares` are the company ids in
 * `email_connection_shares`. A workspace is a company id, or null for Personal.
 * Personal is only ever `home`: a share always names a company.
 *
 * Pure, and safe to import from the browser.
 */
export type WorkspaceRef = string | null;

export interface MailboxWorkspaces {
  home: WorkspaceRef;
  shares: string[];
}

export function destinationsOf({ home, shares }: MailboxWorkspaces): WorkspaceRef[] {
  return [home, ...shares.filter((id) => id !== home)];
}

/** Adding a workspace never takes one away. */
export function addDestination(current: MailboxWorkspaces, target: WorkspaceRef): MailboxWorkspaces {
  if (destinationsOf(current).includes(target)) return current;
  // Personal has to be `home`, so the company that was there becomes a share.
  if (target === null) return { home: null, shares: [...current.shares, current.home as string] };
  return { home: current.home, shares: [...current.shares, target] };
}

/** null means that was the only workspace: the mailbox is then of no further use. */
export function removeDestination(current: MailboxWorkspaces, target: WorkspaceRef): MailboxWorkspaces | null {
  const shares = current.shares.filter((id) => id !== target);
  if (target !== current.home) return { home: current.home, shares };
  if (shares.length === 0) return null;
  return { home: shares[0], shares: shares.slice(1) };
}
