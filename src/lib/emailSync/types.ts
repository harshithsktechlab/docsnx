/**
 * Shared shapes for the email attachment sync.
 *
 * EVERYTHING here is metadata. There is deliberately no field for a message
 * body, a snippet or attachment bytes: the sync is promised to read only the
 * subject, the sender and the attachment's name, and a type with nowhere to put
 * more is the cheapest way to keep that promise honest.
 */

export type EmailProvider = 'gmail' | 'outlook';

export const EMAIL_PROVIDERS: readonly EmailProvider[] = ['gmail', 'outlook'];

export function isEmailProvider(v: unknown): v is EmailProvider {
  return v === 'gmail' || v === 'outlook';
}

/** One attachment found in a mailbox, before it is stored as a candidate. */
export interface FoundAttachment {
  providerMessageId: string;
  /** Gmail: the stable MIME `partId`. Outlook: the attachment id. */
  providerAttachmentId: string;
  senderEmail: string | null;
  subject: string | null;
  filename: string;
  mime: string | null;
  sizeBytes: number | null;
  receivedAt: Date;
}

/** What an adapter needs from a stored connection to talk to the provider. */
export interface ConnectionAuth {
  provider: EmailProvider;
  /** Decrypted refresh token. Never log it. */
  refreshToken: string;
}

/** Result of listing: what was found and how far the mailbox was read. */
export interface ListResult {
  found: FoundAttachment[];
  /** Newest `receivedAt` among the messages that were examined (or null). */
  newestSeen: Date | null;
  /** A rotated refresh token to persist, when the provider issued one. */
  rotatedRefreshToken?: string;
  /** More mail was waiting past the per-run cap; the next run continues. */
  truncated: boolean;
}

/** The provider says the grant is gone (revoked, expired, password changed). */
export class ReauthRequiredError extends Error {
  constructor(message = 'The mailbox connection needs to be re-authorised.') {
    super(message);
    this.name = 'ReauthRequiredError';
  }
}

/** The attachment is gone or cannot be fetched — "add it manually". */
export class AttachmentUnavailableError extends Error {
  constructor(message = 'Unable to download this document — add it manually.') {
    super(message);
    this.name = 'AttachmentUnavailableError';
  }
}

export const UNAVAILABLE_NOTE = 'Unable to download this document — add it manually.';

/** Every locked-PDF note starts with this, whichever wording the row was saved with. */
const LOCKED_PREFIX = 'Password-protected PDF';

export const LOCKED_NOTE = `${LOCKED_PREFIX} — you will be asked for its password.`;

/** Is this "add manually" row a locked PDF, which the person can still save? */
export function isLockedNote(note: string | null | undefined): boolean {
  return Boolean(note?.startsWith(LOCKED_PREFIX));
}
