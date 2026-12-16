/**
 * Which of the two tick boxes a Connect button should show. Pure, client-safe.
 */
export interface VendorFacts {
  /** The person may connect storage here and the server has this vendor set up. */
  storageAllowed: boolean;
  /** This workspace already has a drive, its own or the one it follows. */
  hasDrive: boolean;
  /** The person may connect a mailbox here and the server has this vendor set up. */
  mailAllowed: boolean;
  /** A mailbox of this vendor already saves into this workspace. */
  mailHere: boolean;
}

export type ConnectEntry = 'storage' | 'mail';

/**
 * What the person clicked is always offered. The other half is added only when
 * it is missing: coming from Email Sync must never switch a drive that is
 * already in use, because switching moves the files.
 */
export function offerFor(entry: ConnectEntry, facts: VendorFacts | null | undefined) {
  if (entry === 'storage') {
    return { storage: true, mail: Boolean(facts?.mailAllowed && !facts.mailHere) };
  }
  return { mail: true, storage: Boolean(facts?.storageAllowed && !facts.hasDrive) };
}
