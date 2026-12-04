/**
 * "Is this attachment worth showing the user?" — plain rules, no AI.
 *
 * An inbox is full of attachments that are not documents: the logo in a
 * signature, a tracking pixel, a calendar invite. Listing them would bury the
 * five real ones. The rules below are deliberately conservative about HIDING —
 * a document wrongly hidden is lost to the user, a stray image wrongly shown is
 * one click to untick.
 */

/** Extensions DocsNX can store and scan (see ACCEPTED_UPLOAD_TYPES). */
const DOCUMENT_EXTENSIONS = new Set([
  'pdf', 'jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'tif', 'tiff', 'bmp', 'gif',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'txt', 'rtf', 'odt', 'ods',
]);

/** Image extensions below this size are signature logos and tracking pixels. */
const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif', 'heic', 'heif', 'tif', 'tiff']);
export const MIN_IMAGE_BYTES = 15 * 1024;

/** Nothing bigger than this is offered: it could not be uploaded anyway. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export interface AttachmentFacts {
  filename: string;
  mime?: string | null;
  sizeBytes?: number | null;
  /** Referenced from the mail body (cid:) or marked inline by the provider. */
  inline?: boolean;
}

export function extensionOf(filename: string): string {
  const i = filename.lastIndexOf('.');
  return i < 0 ? '' : filename.slice(i + 1).trim().toLowerCase();
}

export function isCandidateAttachment(a: AttachmentFacts): boolean {
  const name = (a.filename || '').trim();
  if (!name) return false;
  const ext = extensionOf(name);
  if (!DOCUMENT_EXTENSIONS.has(ext)) return false;

  const size = typeof a.sizeBytes === 'number' ? a.sizeBytes : null;
  if (size !== null && size <= 0) return false;
  if (size !== null && size > MAX_ATTACHMENT_BYTES) return false;

  // Inline images are the body's furniture. An inline PDF is not a thing.
  if (a.inline && IMAGE_EXTENSIONS.has(ext)) return false;
  if (size !== null && IMAGE_EXTENSIONS.has(ext) && size < MIN_IMAGE_BYTES) return false;

  return true;
}

/** `Name <a@b.com>` / `"Name" <a@b.com>` / `a@b.com` → `a@b.com`, lowercased. */
export function parseSenderEmail(from: string | null | undefined): string | null {
  if (!from) return null;
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(from);
  const raw = angle ? angle[1] : /([^\s<>",;]+@[^\s<>",;]+)/.exec(from)?.[1];
  return raw ? raw.trim().toLowerCase().slice(0, 320) : null;
}

/** Subject headers can be long and carry control characters. */
export function cleanSubject(subject: string | null | undefined): string | null {
  if (!subject) return null;
  const s = subject.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, 500) : null;
}

/** A filename safe to store and display: no path parts, bounded. */
export function cleanFilename(name: string): string {
  const base = name.replace(/[\u0000-\u001f\u007f]+/g, '').split(/[\\/]/).pop() || '';
  return base.trim().slice(0, 500);
}
